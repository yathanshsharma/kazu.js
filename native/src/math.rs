//! exp, log, erf, erfc and ncdf, four values at a time.
//!
//! Each function does the same floating-point operations in the same order as
//! src/wasm/math.js, which follows Math.exp, Math.log, src/special/erf.js and
//! src/special/ncdf.js. That is what makes results bit-identical, so don't
//! reorder or "simplify" the arithmetic here.
//!
//! Where the JavaScript version has an `if`, this one computes a formula when
//! at least one of the four values needs it, and `select` keeps it only in the
//! places that do. The explanations of the formulas are in the JavaScript files.

use crate::constants::*;
use crate::simd::*;
use core::f64::consts::E;

/// c[0] + z * (c[1] + z * (c[2] + ...)).
/// `<const N: usize>` lets it take an array of any length N.
#[inline(always)]
fn polynomial<const N: usize>(c: &[f64; N], z: Quad) -> Quad {
	let mut sum = all(c[N - 1]);
	for i in (0..N - 1).rev() {
		sum = all(c[i]) + z * sum;
	}
	sum
}

/// Replaces the places where `ok` is not set by `one(x)`, one value at a time.
/// This is for rare inputs, so it is kept out of the fast path (`#[cold]`).
#[cold]
#[inline(never)]
fn fix_rare(ok: Quad, x: Quad, result: Quad, one: fn(f64) -> f64) -> Quad {
	let ok = to_array(select(ok, all(1.0), all(0.0)));
	let x = to_array(x);
	let mut result = to_array(result);
	for i in 0..4 {
		if ok[i] == 0.0 {
			result[i] = one(x[i]);
		}
	}
	from_array(result)
}

// ---- exp (fdlibm's e_exp.c, as in V8) --------------------------------------

const INV_LN2: f64 = 1.44269504088896338700e+00;
const LN2_HI: f64 = 6.93147180369123816490e-01;
const LN2_LO: f64 = 1.90821492927058770002e-10;
const EXP_P: [f64; 5] = [
	1.66666666666666019037e-01,
	-2.77777777770155933842e-03,
	6.61375632143793436117e-05,
	-1.65339022054652515390e-06,
	4.13813679705723846039e-08,
];

// Adding 1.5 * 2^52 to a small whole number leaves that number in the low bits
// of the double. This converts between doubles and 64-bit whole numbers.
const SHIFT: f64 = 6755399441055744.0;
const SHIFT_BITS: i64 = 0x4338000000000000;

#[inline(always)]
pub fn exp(x: Quad) -> Quad {
	let size = x.abs();
	let sign = x & all(-0.0);
	// exp(x) = 2^k * exp(r), where k is the whole number nearest x / ln 2
	let mut k = (all(INV_LN2) * x + (sign | all(0.5))).trunc();
	k = select(size.lt(all_from_high_word(0x3ff0a2b2)), sign | all(1.0), k); // below 1.5 ln 2: 1 or -1
	k = k & size.ge(all_from_high_word(0x3fd62e43)); // up to 0.5 ln 2: 0
	let hi = x - k * all(LN2_HI);
	let lo = k * all(LN2_LO);
	let r = hi - lo;
	let t = r * r;
	let c = r - t * polynomial(&EXP_P, t);
	let mut y = all(1.0) - ((lo - (r * c) / (all(2.0) - c)) - hi);
	// times 2^k, made by writing k + 1023 into the exponent bits of a double
	let k_int = (k + all(SHIFT)).to_ints() - all_int(SHIFT_BITS);
	y = y * (k_int + all_int(1023)).shift_left::<52>().to_quad();
	y = select(size.lt(all_from_high_word(0x3e300000)), all(1.0) + x, y); // |x| < 2^-28
	y = select(x.eq(all(1.0)), all(E), y); // V8 returns Math.E for exp(1)

	let ok = size.lt(all(708.0)); // false for NaN too
	if ok.every() {
		y
	} else {
		fix_rare(ok, x, y, exp_one)
	}
}

/// exp of one number of any size, for results near or past the limits of a double.
fn exp_one(x: f64) -> f64 {
	if x.is_nan() {
		return x;
	}
	if x > 7.09782712893383973096e+02 {
		return f64::INFINITY;
	}
	if x < -7.45133219101941108420e+02 {
		return 0.0;
	}
	let k = (INV_LN2 * x + if x < 0.0 { -0.5 } else { 0.5 }) as i64; // `as i64` drops the fraction
	let hi = x - k as f64 * LN2_HI;
	let lo = k as f64 * LN2_LO;
	let r = hi - lo;
	let t = r * r;
	let c = r - t * (EXP_P[0] + t * (EXP_P[1] + t * (EXP_P[2] + t * (EXP_P[3] + t * EXP_P[4]))));
	let y = 1.0 - ((lo - (r * c) / (2.0 - c)) - hi);
	let power_of_2 = |k: i64| f64::from_bits(((k + 1023) as u64) << 52); // a small local function
	if k == 1024 {
		y * 2.0 * power_of_2(1023)
	} else if k >= -1021 {
		y * power_of_2(k)
	} else {
		y * power_of_2(k + 1000) * power_of_2(-1000) // the result is subnormal
	}
}

// ---- log (fdlibm's e_log.c, as in V8) --------------------------------------

const LOG_G: [f64; 7] = [
	6.666666666666735130e-01,
	3.999999999940941908e-01,
	2.857142874366239149e-01,
	2.222219843214978396e-01,
	1.818357216161805012e-01,
	1.531383769920937332e-01,
	1.479819860511658591e-01,
];
const MIN_NORMAL: f64 = 2.2250738585072014e-308;

#[inline(always)]
pub fn log(x: Quad) -> Quad {
	let y = log_normal(x, 0);
	let ok = x.ge(all(MIN_NORMAL)) & x.lt(all(f64::INFINITY));
	if ok.every() {
		y
	} else {
		fix_rare(ok, x, y, log_one)
	}
}

/// log of one number of any kind.
fn log_one(x: f64) -> f64 {
	if x == 0.0 {
		return f64::NEG_INFINITY;
	}
	if x < 0.0 || x.is_nan() {
		return f64::NAN;
	}
	if x == f64::INFINITY {
		return x;
	}
	// Subnormal: scale up by 2^54 to a normal number, and take 54 off the power of 2.
	const TWO_54: f64 = 18014398509481984.0;
	to_array(log_normal(all(x * TWO_54), -54))[0]
}

/// log(x) + extra * ln 2, for normal positive finite x.
#[inline(always)]
fn log_normal(x: Quad, extra: i64) -> Quad {
	// x = 2^k * (1 + f), with 1 + f between sqrt(1/2) and sqrt(2), from x's bits
	let low_half = all_int(0xffffffff);
	let high = x.to_ints().shift_right::<32>();
	let fraction = high & all_int(0x000fffff);
	let i = (fraction + all_int(0x95f64)) & all_int(0x100000);
	let k_int = high.shift_right::<20>() + all_int(extra - 1023) + i.shift_right::<20>();
	let scaled_high = fraction | (i ^ all_int(0x3ff00000));
	let scaled = ((x.to_ints() & low_half) | scaled_high.shift_left::<32>()).to_quad();
	let f = scaled - all(1.0);
	let k = (k_int + all_int(SHIFT_BITS)).to_quad() - all(SHIFT);
	let k_hi = k * all(LN2_HI);
	let k_lo = k * all(LN2_LO);

	let s = f / (all(2.0) + f);
	let z = s * s;
	let w = z * z;
	let g = |i: usize| all(LOG_G[i]);
	let odd = z * (g(0) + w * (g(2) + w * (g(4) + w * g(6))));
	let even = w * (g(1) + w * (g(3) + w * g(5)));
	let r = odd + even;
	let half_square = all(0.5) * f * f;
	let with_square = k_hi - ((half_square - (s * (half_square + r) + k_lo)) - f);
	let without = k_hi - ((s * (f - r) - k_lo) - f);
	let choose = (fraction - all_int(0x6147a)) | (all_int(0x6b851) - fraction);
	let mut y = select(choose.gt(all_int(0)), with_square, without);

	// |f| < 2^-20, which is rare
	let small = all_int(3).gt((fraction + all_int(2)) & all_int(0x000fffff));
	if small.any() {
		let r = f * f * (all(0.5) - all(0.33333333333333333) * f);
		let near = k_hi - ((r - k_lo) - f);
		let near = select(f.eq(all(0.0)), k_hi + k_lo, near);
		y = select(small, near, y);
	}
	y
}

// ---- pieces shared by erf, erfc and ncdf (src/special/erf.js) --------------

/// erfCore: erf(x) = x + erf_core(x) for |x| < 0.84375.
#[inline(always)]
fn erf_core(x: Quad) -> Quad {
	let z = x * x;
	x * (polynomial(&PP, z) / (all(1.0) + z * polynomial(&QQ, z)))
}

/// erfNearOne: erf(|x|) = ERX + erf_near_one(|x|) for 0.84375 <= |x| < 1.25.
#[inline(always)]
fn erf_near_one(size: Quad) -> Quad {
	let s = size - all(1.0);
	polynomial(&PA, s) / (all(1.0) + s * polynomial(&QA, s))
}

/// squareError: x * x = p + square_error(x, p) exactly, where p is x * x rounded.
#[inline(always)]
fn square_error(x: Quad, p: Quad) -> Quad {
	let c = all(SPLIT) * x;
	let high = c - (c - x);
	let low = x - high;
	((high * high - p) + all(2.0) * high * low) + low * low
}

/// erfcTail: erfc(z) for 1.25 <= z < 28, given z * z as p + p_low. `use_a` picks
/// the coefficients for smaller z. Only the places in `wanted` are meaningful.
#[inline(always)]
fn erfc_tail(z: Quad, p: Quad, p_low: Quad, use_a: Quad, wanted: Quad) -> Quad {
	// The B coefficients have one fewer, so the last one is 0.
	let r = |i: usize| select(use_a, all(RA[i]), all(if i < RB.len() { RB[i] } else { 0.0 }));
	let q = |i: usize| select(use_a, all(SA[i]), all(if i < SB.len() { SB[i] } else { 0.0 }));
	let s = all(1.0) / p;
	let s2 = s * s;
	let s4 = s2 * s2;
	let top = (r(0) + s * r(1)) + s2 * (r(2) + s * r(3)) + s4 * ((r(4) + s * r(5)) + s2 * (r(6) + s * r(7)));
	let bottom =
		(all(1.0) + s * q(0)) + s2 * (q(1) + s * q(2)) + s4 * ((q(3) + s * q(4)) + s2 * (q(5) + s * q(6)) + s4 * q(7));
	let ratio = top / bottom;
	let a = -p - all(0.5625);
	let e1 = (-p - a) - all(0.5625);
	let t = a + ratio;
	let e2 = (a - t) + ratio;
	let e = exp(t & wanted); // exp(0) elsewhere, so other places never take the slow path
	(e + e * ((e1 + e2) - p_low)) / z
}

// ---- erf, erfc, ncdf -------------------------------------------------------

#[inline(always)]
pub fn erf(x: Quad) -> Quad {
	let size = x.abs();
	let positive = x.gt(all(0.0));
	// |x| >= 6: 1 or -1 (JavaScript's `one - tiny` also rounds to 1)
	let mut result = select(positive, all(1.0), all(-1.0));

	let small = size.lt(all(0.84375));
	if small.any() {
		let mut y = x + erf_core(x);
		let tiny = size.lt(all(3.725290298461914e-9)); // 2^-28
		if tiny.any() {
			let near_zero = x + all(EFX) * x;
			let subnormal = all(0.125) * (all(8.0) * x + all(EFX8) * x);
			let y_tiny = select(size.lt(all(2.848094538889218e-306)), subnormal, near_zero);
			y = select(tiny, y_tiny, y);
		}
		result = select(small, y, result);
	}
	let middle = size.ge(all(0.84375)) & size.lt(all(1.25));
	if middle.any() {
		let y = erf_near_one(size);
		result = select(middle, select(positive, all(ERX) + y, all(-ERX) - y), result);
	}
	let tail = size.ge(all(1.25)) & size.lt(all(6.0));
	if tail.any() {
		let p = size * size;
		let y = erfc_tail(size, p, square_error(size, p), size.lt(all(ERF_BREAK)), tail);
		result = select(tail, select(positive, all(1.0) - y, y - all(1.0)), result);
	}
	select(x.ne(x), x, result) // NaN stays NaN
}

#[inline(always)]
pub fn erfc(x: Quad) -> Quad {
	let size = x.abs();
	let positive = x.gt(all(0.0));
	// x >= 28: 0, and x <= -6: 2
	let mut result = select(positive, all(0.0), all(2.0));

	let small = size.lt(all(0.84375));
	if small.any() {
		let core = erf_core(x);
		let below = all(1.0) - (x + core); // x < 1/4
		let above = all(0.5) - (core + (x - all(0.5)));
		let mut y = select(x.lt(all(0.25)), below, above);
		y = select(size.lt(all(1.3877787807814457e-17)), all(1.0) - x, y); // |x| < 2^-56
		result = select(small, y, result);
	}
	let middle = size.ge(all(0.84375)) & size.lt(all(1.25));
	if middle.any() {
		let y = erf_near_one(size);
		let y = select(positive, all(1.0 - ERX) - y, all(1.0) + (all(ERX) + y));
		result = select(middle, y, result);
	}
	let tail = size.ge(all(1.25)) & size.lt(all(28.0)) & x.gt(all(-6.0));
	if tail.any() {
		let p = size * size;
		let y = erfc_tail(size, p, square_error(size, p), size.lt(all(ERFC_BREAK)), tail);
		result = select(tail, select(positive, y, all(2.0) - y), result);
	}
	select(x.ne(x), x, result)
}

#[inline(always)]
pub fn ncdf(x: Quad) -> Quad {
	let size = x.abs();
	let z = size * all(SQRT1_2_HI);
	// The four regions of z; NaN is in none of them.
	let center = z.lt(all(SQRT1_2_HI));
	let small = z.ge(all(SQRT1_2_HI)) & z.lt(all(0.84375));
	let middle = z.ge(all(0.84375)) & z.lt(all(1.25));
	let tail = z.ge(all(1.25)) & z.lt(all(28.0));

	let mut at_center = all(0.0);
	if center.any() {
		let u = x * all(SQRT1_2_HI);
		at_center = all(0.5) + all(0.5) * (u + erf_core(u));
		if center.every() {
			return at_center;
		}
	}
	let mut y = all(0.0);
	if (small | middle).any() {
		let mut half_erfc = all(0.0);
		if small.any() {
			half_erfc = all(0.5) - (erf_core(z) + (z - all(0.5)));
		}
		if middle.any() {
			half_erfc = select(small, half_erfc, all(1.0 - ERX) - erf_near_one(z));
		}
		half_erfc = all(0.5) * half_erfc;
		// d: the exact |x| / sqrt(2) minus the rounded z
		let c = all(SPLIT) * size;
		let high = c - (c - size);
		let low = size - high;
		let d = (((high * all(HI_H) - z) + high * all(HI_L)) + low * all(HI_H)) + low * all(HI_L);
		let d = d + size * all(SQRT1_2_LO);
		y = select(small | middle, half_erfc * (all(1.0) - all(2.0) * z * d), y);
	}
	if tail.any() {
		let q = size * size;
		let q_low = square_error(size, q);
		let t = erfc_tail(z, all(0.5) * q, all(0.5) * q_low, z.lt(all(ERFC_BREAK)), tail);
		y = select(tail, all(0.5) * t, y);
	}
	y = select(x.gt(all(0.0)), all(1.0) - y, y);
	y = select(center, at_center, y);
	select(x.ne(x), x, y)
}
