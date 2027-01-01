// erf(x) and erfc(x), ported from fdlibm's s_erf.c (version 5.1, 93/09/24, as
// carried in FreeBSD msun and openlibm). The constants, approximations and
// branch points are fdlibm's. Two parts are rewritten for JavaScript speed;
// see "Changes from fdlibm" below.
//
// ====================================================
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
// Developed at SunPro, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================
//
// Method (from the original):
//  1. |x| in [0, 0.84375]:      erf(x) = x + x*R(x^2), R = P/Q rational fit
//  2. |x| in [0.84375, 1.25]:   erf(x) = sign(x) * (c + P1(s)/Q1(s)), s = |x| - 1
//  3. |x| in [1.25, 1/0.35]:    erfc(x) = (1/x) * exp(-x*x - 0.5625 + R1/S1)
//  4. |x| in [1/0.35, 28]:      erfc(x) = (1/x) * exp(-x*x - 0.5625 + R2/S2)
//  5. |x| >= 28 (erf: >= 6):    erf = sign(x) * (1 - tiny), erfc = tiny*tiny or 2 - tiny
//
// Changes from fdlibm (kazu.js, Dec 2026):
// - fdlibm picks a branch by reading the high 32 bits of x. Here each test is
//   the equivalent comparison of |x| against the double whose high word is the
//   same constant and whose low word is 0, which gives the same branch for
//   every x. Reading the bits through a typed array is slow in JavaScript.
// - fdlibm computes exp(-x*x - 0.5625 + R/S) as exp(-z*z - 0.5625) *
//   exp((z-x)*(z+x) + R/S), with z = x with its low 32 bits cleared, so the
//   large part of the exponent is exact. That costs two exp calls and a
//   typed-array round trip. Here (erfcTail) the exponent is summed with its
//   rounding errors tracked exactly (Dekker's product for x*x, Fast2Sum for
//   the additions), and one exp is corrected to first order:
//       exp(s + t) = exp(s) + exp(s) * t,  |t| < 1e-12, so the t^2 term is negligible.
//   Writing it as E + E*t rather than E * (1 + t) avoids rounding 1 + t.
// - The tail's polynomials R and S use Estrin's scheme rather than Horner's
//   (same coefficients), and the pieces of each approximation are small
//   functions (erfCore, erfcSmall, erfNearOne, erfcTail) that V8 can inline
//   into ncdf and into kazu's loops.
// Measured against exact values (mpmath), the results are as accurate as
// fdlibm's or slightly more: erfc within 1.33 eps, erf within 0.28 eps on
// 30,000 points each. On one core, erf and erfc run 1.3-1.8x faster.

import { exp } from './explog.js';

// Veltkamp splitting constant, 2**27 + 1.
const SPLIT = 134217729;

// The two 1/0.35 branch points: the doubles with high words 0x4006DB6E (erf)
// and 0x4006DB6D (erfc) and low word 0.
const view = new DataView(new ArrayBuffer(8));
function fromHighWord(hi) {
	view.setUint32(0, hi);
	view.setUint32(4, 0);
	return view.getFloat64(0);
}
const ERF_BREAK = fromHighWord(0x4006DB6E);
export const ERFC_BREAK = fromHighWord(0x4006DB6D);

const tiny = 1e-300;
const half = 5.00000000000000000000e-01;
const one = 1.00000000000000000000e+00;
const two = 2.00000000000000000000e+00;
// c = (float)0.84506291151
const erx = 8.45062911510467529297e-01;
export const ERX = erx;
// Coefficients for approximation to erf on [0, 0.84375]
const efx = 1.28379167095512586316e-01;
const efx8 = 1.02703333676410069053e+00;
const pp0 = 1.28379167095512558561e-01;
const pp1 = -3.25042107247001499370e-01;
const pp2 = -2.84817495755985104766e-02;
const pp3 = -5.77027029648944159157e-03;
const pp4 = -2.37630166566501626084e-05;
const qq1 = 3.97917223959155352819e-01;
const qq2 = 6.50222499887672944485e-02;
const qq3 = 5.08130628187576562776e-03;
const qq4 = 1.32494738004321644526e-04;
const qq5 = -3.96022827877536812320e-06;
// Coefficients for approximation to erf in [0.84375, 1.25]
const pa0 = -2.36211856075265944077e-03;
const pa1 = 4.14856118683748331666e-01;
const pa2 = -3.72207876035701323847e-01;
const pa3 = 3.18346619901161753674e-01;
const pa4 = -1.10894694282396677476e-01;
const pa5 = 3.54783043256182359371e-02;
const pa6 = -2.16637559486879084300e-03;
const qa1 = 1.06420880400844228286e-01;
const qa2 = 5.40397917702171048937e-01;
const qa3 = 7.18286544141962662868e-02;
const qa4 = 1.26171219808761642112e-01;
const qa5 = 1.36370839120290507362e-02;
const qa6 = 1.19844998467991074170e-02;
// Coefficients for approximation to erfc in [1.25, 1/0.35]
const ra0 = -9.86494403484714822705e-03;
const ra1 = -6.93858572707181764372e-01;
const ra2 = -1.05586262253232909814e+01;
const ra3 = -6.23753324503260060396e+01;
const ra4 = -1.62396669462573470355e+02;
const ra5 = -1.84605092906711035994e+02;
const ra6 = -8.12874355063065934246e+01;
const ra7 = -9.81432934416914548592e+00;
const sa1 = 1.96512716674392571292e+01;
const sa2 = 1.37657754143519042600e+02;
const sa3 = 4.34565877475229228821e+02;
const sa4 = 6.45387271733267880336e+02;
const sa5 = 4.29008140027567833386e+02;
const sa6 = 1.08635005541779435134e+02;
const sa7 = 6.57024977031928170135e+00;
const sa8 = -6.04244152148580987438e-02;
// Coefficients for approximation to erfc in [1/0.35, 28]
const rb0 = -9.86494292470009928597e-03;
const rb1 = -7.99283237680523006574e-01;
const rb2 = -1.77579549177547519889e+01;
const rb3 = -1.60636384855821916062e+02;
const rb4 = -6.37566443368389627722e+02;
const rb5 = -1.02509513161107724954e+03;
const rb6 = -4.83519191608651397019e+02;
const sb1 = 3.03380607434824582924e+01;
const sb2 = 3.25792512996573918826e+02;
const sb3 = 1.53672958608443695994e+03;
const sb4 = 3.19985821950859553908e+03;
const sb5 = 2.55305040643316442583e+03;
const sb6 = 4.74528541206955367215e+02;
const sb7 = -2.24409524465858183362e+01;

// Small pieces of the approximations, kept small so V8 inlines them where
// they're called (it won't inline erf or erfc as a whole).

// x * R(x^2) for |x| < 0.84375: erf(x) = x + erfCore(x).
export function erfCore(x) {
	const z = x * x;
	const r = pp0 + z * (pp1 + z * (pp2 + z * (pp3 + z * pp4)));
	const s = one + z * (qq1 + z * (qq2 + z * (qq3 + z * (qq4 + z * qq5))));
	return x * (r / s);
}

// erfc(x) for 0.25 <= x < 0.84375.
export function erfcSmall(x) {
	let r = erfCore(x);
	r += x - half;
	return half - r;
}

// P/Q for 0.84375 <= |x| < 1.25: erf(|x|) = erx + erfNearOne(|x|).
export function erfNearOne(ax) {
	const s = ax - one;
	const P = pa0 + s * (pa1 + s * (pa2 + s * (pa3 + s * (pa4 + s * (pa5 + s * pa6)))));
	const Q = one + s * (qa1 + s * (qa2 + s * (qa3 + s * (qa4 + s * (qa5 + s * qa6)))));
	return P / Q;
}

// Exact rounding error of a square: x*x = p + squareError(x, p), p = fl(x*x).
// Dekker's product with Veltkamp's split; valid for |x| < 1e150.
export function squareError(x, p) {
	const c = SPLIT * x;
	const xh = c - (c - x);
	const xl = x - xh;
	return ((xh * xh - p) + 2 * xh * xl) + xl * xl;
}

// erfc(z) for 1.25 <= z < 28, given z and its square split exactly as p + pl.
// useA picks fdlibm's approximation for z below 1/0.35. The exponent
// -(p + pl) - 0.5625 + R/S is summed with its rounding errors kept:
// -p - 0.5625 = a + e1 and a + R/S = t + e2 exactly (Fast2Sum).
export function erfcTail(z, p, pl, useA) {
	// Estrin's scheme: the same polynomials as fdlibm, evaluated as short
	// independent chains (s, s^2, s^4) instead of one long Horner chain, which
	// lets the CPU work on them in parallel. All coefficients in R share a sign,
	// as do all but the last of S, so this doesn't add cancellation.
	const s = one / p;
	const s2 = s * s;
	const s4 = s2 * s2;
	let R, S;
	if (useA) {
		R = (ra0 + s * ra1) + s2 * (ra2 + s * ra3) + s4 * ((ra4 + s * ra5) + s2 * (ra6 + s * ra7));
		S = (one + s * sa1) + s2 * (sa2 + s * sa3) + s4 * ((sa4 + s * sa5) + s2 * (sa6 + s * sa7) + s4 * sa8);
	} else {
		R = (rb0 + s * rb1) + s2 * (rb2 + s * rb3) + s4 * ((rb4 + s * rb5) + s2 * rb6);
		S = (one + s * sb1) + s2 * (sb2 + s * sb3) + s4 * ((sb4 + s * sb5) + s2 * (sb6 + s * sb7));
	}
	const RS = R / S;
	const a = -p - 0.5625;
	const e1 = (-p - a) - 0.5625;
	const t = a + RS;
	const e2 = (a - t) + RS;
	const E = exp(t);
	return (E + E * ((e1 + e2) - pl)) / z;
}

export function erf(x) {
	let r;
	const ax = Math.abs(x);
	if (!(ax < Infinity)) { // erf(nan) = nan, erf(+-inf) = +-1
		return x !== x ? x : (x > 0 ? one : -one);
	}

	if (ax < 0.84375) {
		if (ax < 3.725290298461914e-9) { // |x| < 2**-28
			if (ax < 2.848094538889218e-306) return 0.125 * (8.0 * x + efx8 * x); // |x| < 2**-1015, avoid underflow
			return x + efx * x;
		}
		return x + erfCore(x);
	}
	if (ax < 1.25) {
		if (x > 0) return erx + erfNearOne(ax);
		return -erx - erfNearOne(ax);
	}
	if (ax >= 6) {
		if (x > 0) return one - tiny;
		return tiny - one;
	}
	const p = ax * ax;
	r = erfcTail(ax, p, squareError(ax, p), ax < ERF_BREAK);
	if (x > 0) return one - r;
	return r - one;
}

export function erfc(x) {
	let r;
	const ax = Math.abs(x);
	if (!(ax < Infinity)) { // erfc(nan) = nan, erfc(+inf) = 0, erfc(-inf) = 2
		return x !== x ? x : (x > 0 ? 0 : two);
	}

	if (ax < 0.84375) {
		if (ax < 1.3877787807814457e-17) return one - x; // |x| < 2**-56
		if (x < 0.25) {
			return one - (x + erfCore(x));
		}
		return erfcSmall(x);
	}
	if (ax < 1.25) {
		if (x > 0) return (one - erx) - erfNearOne(ax);
		return one + (erx + erfNearOne(ax));
	}
	if (ax < 28) {
		if (x <= -6) return two - tiny;
		const p = ax * ax;
		r = erfcTail(ax, p, squareError(ax, p), ax < ERFC_BREAK);
		if (x > 0) return r;
		return two - r;
	}
	if (x > 0) return tiny * tiny;
	return two - tiny;
}

// Every constant above, for the WebAssembly engine (src/wasm/math.js), which
// must use exactly the same numbers to give bit-identical results.
export const ERF_CONSTANTS = Object.freeze({
	SPLIT, ERF_BREAK, ERFC_BREAK, tiny, half, one, two, erx, efx, efx8,
	pp: Object.freeze([pp0, pp1, pp2, pp3, pp4]),
	qq: Object.freeze([qq1, qq2, qq3, qq4, qq5]),
	pa: Object.freeze([pa0, pa1, pa2, pa3, pa4, pa5, pa6]),
	qa: Object.freeze([qa1, qa2, qa3, qa4, qa5, qa6]),
	ra: Object.freeze([ra0, ra1, ra2, ra3, ra4, ra5, ra6, ra7]),
	sa: Object.freeze([sa1, sa2, sa3, sa4, sa5, sa6, sa7, sa8]),
	rb: Object.freeze([rb0, rb1, rb2, rb3, rb4, rb5, rb6]),
	sb: Object.freeze([sb1, sb2, sb3, sb4, sb5, sb6, sb7]),
});
