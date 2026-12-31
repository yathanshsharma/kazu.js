// Standard normal cumulative distribution function: P(Z <= x) for Z ~ N(0, 1).
//
// Same structure as SciPy's ndtr (scipy.stats.norm.cdf), from Cephes: near
// zero it uses erf; elsewhere it uses erfc on |x| / sqrt(2), so the left tail
// keeps relative precision (ncdf(-30) is about 4.9e-198, not 0).
//
// One improvement over Cephes: rounding |x| / sqrt(2) to a double moves the
// argument by up to half an ulp, and in the tail erfc magnifies that by about
// x^2 (around 1e-13 relative error near x = -35). Two fixes, by region:
// - For |x| / sqrt(2) >= 1.25 (|x| >= 1.77), the tail is computed from x itself:
//   z^2 = x^2 / 2 exactly (Dekker's product, then an exact halving), so the
//   large exponent in exp(-z^2) carries no rounding error from z.
// - Closer to zero, erfc(z) is corrected to first order with the exact
//   rounding error d of z:  erfc(z + d) ~= erfc(z) * (1 - 2 z d).

import { erfCore, erfcSmall, erfNearOne, erfcTail, squareError, ERX, ERFC_BREAK } from './erf.js';

const SQRT1_2_HI = 0.7071067811865476; // Math.SQRT1_2
const SQRT1_2_LO = -4.833646656726457e-17; // sqrt(1/2) - SQRT1_2_HI
const SPLIT = 134217729; // 2**27 + 1, Veltkamp splitting constant

// Exact error of the product a * SQRT1_2_HI, i.e. (a * HI exactly) - fl(a * HI).
// Valid for |a| well below 1e300; callers only use it for |a| < 40.
const HI_H = SPLIT * SQRT1_2_HI - (SPLIT * SQRT1_2_HI - SQRT1_2_HI);
const HI_L = SQRT1_2_HI - HI_H;
function productError(a, p) {
	const c = SPLIT * a;
	const ah = c - (c - a);
	const al = a - ah;
	return ((ah * HI_H - p) + ah * HI_L + al * HI_H) + al * HI_L;
}

export function ncdf(a) {
	if (Number.isNaN(a)) return NaN;
	const abs = Math.abs(a);
	const z = abs * SQRT1_2_HI;
	if (z < SQRT1_2_HI) { // erf(x) = x + erfCore(x); its tiny-|x| branches don't change 0.5 + 0.5 * erf
		const x = a * SQRT1_2_HI;
		return 0.5 + 0.5 * (x + erfCore(x));
	}
	let y;
	if (z < 1.25) { // erfc(z), as in erf.js
		y = 0.5 * (z < 0.84375 ? erfcSmall(z) : (1 - ERX) - erfNearOne(z));
		const d = productError(abs, z) + abs * SQRT1_2_LO; // exact |a|/sqrt(2) minus z
		y *= 1 - 2 * z * d;
	} else if (z < 28) {
		const q = abs * abs;
		y = 0.5 * erfcTail(z, 0.5 * q, 0.5 * squareError(abs, q), z < ERFC_BREAK);
	} else {
		y = 0;
	}
	return a > 0 ? 1 - y : y;
}

// For the WebAssembly engine (src/wasm/math.js).
export const NCDF_CONSTANTS = Object.freeze({ SQRT1_2_HI, SQRT1_2_LO, HI_H, HI_L });
