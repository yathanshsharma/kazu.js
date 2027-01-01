// exp(x) and log(x) with the same last digit on every computer.
//
// Math.exp and Math.log are fdlibm's in V8 (Node, Chrome), but their last digit
// depends on how the JavaScript engine was compiled. On Apple silicon
// and on Linux for ARM, the C compiler turns a * b + c into one instruction that rounds
// once instead of twice, so some results (up to 4% for log, 0.05% for exp)
// differ from Intel and AMD by one unit in the last place. Other browsers may use other algorithms.
// The WebAssembly and native engines round every operation, so the JavaScript
// engine must too: where Math.exp or Math.log differs, kazu uses fdlibm's
// algorithm written in JavaScript (fdlibmExp, fdlibmLog), which always rounds
// the same way. Elsewhere it keeps the built-in ones, which are faster.
//
// ====================================================
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================

const number = new Float64Array(1);
const words = new Uint32Array(number.buffer);
const HIGH = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1 ? 1 : 0; // the word with the sign and exponent

// POWERS[k + 1024] = 2^k, for k from -1024 to 1023.
const POWERS = Float64Array.from({ length: 2048 }, (_, i) => 2 ** (i - 1024));

const LN2_HI = 6.93147180369123816490e-01;
const LN2_LO = 1.90821492927058770002e-10;
const INV_LN2 = 1.44269504088896338700e+00;
const HALF_LN2 = 0.3465735912322998; // high word 0x3fd62e43, low word 0
const ONE_HALF_LN2 = 1.0397205352783203; // high word 0x3ff0a2b2, low word 0

// fdlibm's e_exp.c, with V8's one special case: exp(1) is Math.E.
export function fdlibmExp(x) {
	const size = Math.abs(x);
	if (!(size < 708)) {
		if (x !== x) return NaN;
		if (x > 7.09782712893383973096e+02) return Infinity;
		if (x < -7.45133219101941108420e+02) return 0;
	}
	if (size < 3.725290298461914e-9) return 1 + x; // |x| < 2**-28
	if (x === 1) return Math.E;
	// exp(x) = 2^k * exp(r), where k is the whole number nearest x / ln 2
	let k = 0;
	if (size >= ONE_HALF_LN2) k = (INV_LN2 * x + (x < 0 ? -0.5 : 0.5)) | 0;
	else if (size >= HALF_LN2) k = x < 0 ? -1 : 1;
	const hi = x - k * LN2_HI;
	const lo = k * LN2_LO;
	const r = hi - lo;
	const t = r * r;
	const c = r - t * (1.66666666666666019037e-01 + t * (-2.77777777770155933842e-03 + t * (6.61375632143793436117e-05 + t * (-1.65339022054652515390e-06 + t * 4.13813679705723846039e-08))));
	const y = 1 - ((lo - (r * c) / (2 - c)) - hi);
	if (k === 1024) return y * 2 * POWERS[2047];
	if (k >= -1021) return y * POWERS[k + 1024];
	return y * POWERS[k + 2024] * POWERS[24]; // 2^(k + 1000) * 2^-1000: the result is subnormal
}

// fdlibm's e_log.c.
export function fdlibmLog(x) {
	let scaled = 0;
	if (!(x >= 2.2250738585072014e-308 && x < Infinity)) {
		if (x === 0) return -Infinity;
		if (!(x > 0)) return NaN;
		if (x === Infinity) return x;
		x *= 18014398509481984; // 2^54: make a subnormal normal
		scaled = -54;
	}
	// x = 2^k * (1 + f), with 1 + f between about 0.71 and 1.41
	number[0] = x;
	let hx = words[HIGH];
	let k = (hx >>> 20) - 1023;
	hx &= 0xfffff;
	k += (hx + 0x95f64) >> 20;
	// fdlibm writes the new exponent into x's bits. Multiplying by a power of 2
	// gives the same number, and is much faster here.
	const f = x * POWERS[1024 - k] - 1;
	k += scaled;
	const hi = k * LN2_HI, lo = k * LN2_LO;
	if ((0xfffff & (2 + hx)) < 3) { // |f| < 2^-20
		if (f === 0) return hi + lo;
		return hi - ((f * f * (0.5 - 0.33333333333333333 * f) - lo) - f);
	}
	const s = f / (2 + f);
	const z = s * s;
	const w = z * z;
	const R = z * (6.666666666666735130e-01 + w * (2.857142874366239149e-01 + w * (1.818357216161805012e-01 + w * 1.479819860511658591e-01))) +
		w * (3.999999999940941908e-01 + w * (2.222219843214978396e-01 + w * 1.531383769920937332e-01));
	if (((hx - 0x6147a) | (0x6b851 - hx)) > 0) {
		const half = 0.5 * f * f;
		return hi - ((half - (s * (half + R) + lo)) - f);
	}
	return hi - ((s * (f - R) - lo) - f);
}

// Numbers whose last digit changes when a * b + c is rounded once. They are rare:
// about 1 in 2,500 for exp, and for log as rare as 1 in 65,000 (Linux on ARM), so
// trying ordinary numbers isn't enough.
const TELLING_EXP = [-19792, -19785, -18296, -17625, -12355, -9322, -5210, -5203, -4513, -2356, -1801, -1088, -331, 392,
	891, 2466, 4622, 5951, 6600, 6675, 6677, 7310, 10743, 11363, 12786, 15372, 18349].map((i) => i / 1000);
const TELLING_LOG = [1.3631037717396597, 0.7134949761258168, 1.3455052237166876, 1.4989198053326074, 1.5564525056054914,
	1.4068459833252944, 1.3734317531422544, 1.3555654111676447, 0.7176722014496332, 1.4344646040626008, 1.4936080503057816,
	1.454477569328063, 5.688662518943791, 2.650144002027089, 9.326803895029064, 4.758772931503528];

// Whether the built-in function gives the same results as kazu's own on the
// telling numbers and on 1,000 others. Runs once, when kazu is loaded.
function agrees(builtIn, ours, telling, from, to) {
	const same = (x) => Object.is(builtIn(x), ours(x));
	for (let i = 0; i < 1000; i++) {
		if (!same(from + (to - from) * ((i * 0.6180339887498949) % 1))) return false;
	}
	return same(1) && telling.every(same);
}
// Both or neither: if one of them rounds differently, so may the other, even if
// none of the numbers above shows it.
export const BUILT_IN = agrees(Math.exp, fdlibmExp, TELLING_EXP, -20, 20) && agrees(Math.log, fdlibmLog, TELLING_LOG, 0.7, 1.4);
export const exp = BUILT_IN ? Math.exp : fdlibmExp;
export const log = BUILT_IN ? Math.log : fdlibmLog;
