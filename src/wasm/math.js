// kazu's math functions as WebAssembly SIMD functions working on two values at
// once (f64x2). Each one performs the same floating-point operations in the
// same order as the JavaScript version, so results are bit-identical:
//   vexp, vlog    fdlibm's exp and log, which V8's Math.exp and Math.log use
//                 on Intel and AMD (src/special/explog.js elsewhere), plus V8's
//                 one special case: exp(1) is Math.E
//   verf, verfc   src/special/erf.js
//   vncdf         src/special/ncdf.js
// Branches become per-lane masks: a region's formula is computed only when at
// least one of the two lanes falls in it, and v128.bitselect picks each lane's
// result.
//
// Each function is a generator that writes its code straight into the kernel
// (inlined), with its own uniquely named locals, rather than a WebAssembly
// function the kernel calls: calls cost about 15% on the Black-Scholes price.
// A generator takes the argument's bytes and returns bytes that leave the
// result on the stack. Lanes outside a function's fast range (exp beyond +-708, log of
// subnormals, zero, negatives, infinities, NaN) are recomputed with the imported
// exp and log of src/special/explog.js.

import { V128, f64x2, i64x2, v128, ctl } from './emit.js';

const cat = (...parts) => parts.flat();
import { ERF_CONSTANTS as C } from '../special/erf.js';
import { NCDF_CONSTANTS as N } from '../special/ncdf.js';

const K = f64x2.const;
const { add, sub, mul, div, lt, gt, ge, le, ne, abs, neg } = f64x2;
const sel = v128.select; // sel(a, b, mask): a where mask, else b
const { and, or, not, anyTrue } = v128;
const I64 = (hex) => v128.i64x2(BigInt(hex), BigInt(hex));
const SIGN = I64('0x8000000000000000');
const SHIFT = 6755399441055744; // 1.5 * 2^52: adding it rounds to an integer in the low bits
const SHIFT_BITS = I64('0x4338000000000000');

const view = new DataView(new ArrayBuffer(8));
function fromHighWord(hi) {
	view.setUint32(0, hi);
	view.setUint32(4, 0);
	return view.getFloat64(0);
}

// Both lanes of x through an imported scalar function.
const perLane = (f, fname, x) => f64x2.replace(f64x2.splat(f.call(fname, f64x2.extract(x, 0))), 1, f.call(fname, f64x2.extract(x, 1)));
// c0 + z * (c1 + z * (... + z * cN)), as the JavaScript source writes it.
function horner(cs, z) {
	let e = K(cs[cs.length - 1]);
	for (let k = cs.length - 2; k >= 0; k--) e = add(K(cs[k]), mul(z, e));
	return e;
}
// Fresh locals for one inlined use of a generator: L.g(name) reads, L.s(name, e) writes.
function locals(f, prefix, ...lnames) {
	f.inlined = (f.inlined ?? 0) + 1;
	const pre = `${prefix}${f.inlined}_`;
	for (const n of lnames) f.local(pre + n, V128);
	return { g: (n) => f.get(pre + n), s: (n, e) => f.set(pre + n, e) };
}
const i32eqz = (a) => [...a, 0x45];

// ---- exp: fdlibm e_exp.c -------------------------------------------------
const EXP = {
	invln2: 1.44269504088896338700e+00, ln2HI: 6.93147180369123816490e-01, ln2LO: 1.90821492927058770002e-10,
	P: [1.66666666666666019037e-01, -2.77777777770155933842e-03, 6.61375632143793436117e-05, -1.65339022054652515390e-06, 4.13813679705723846039e-08],
	HALF_LN2: fromHighWord(0x3fd62e43), // fdlibm: hx > 0x3fd62e42
	ONE_HALF_LN2: fromHighWord(0x3ff0a2b2), // fdlibm: hx < 0x3FF0A2B2
	TINY: fromHighWord(0x3e300000), // 2^-28
};
// exp of any x. Lanes with |x| >= 708 or NaN use the imported Math.exp.
function exp(f, x) {
	const { g, s } = locals(f, 'exp', 'x', 'ax', 'kd', 'hi', 'lo', 'r', 't', 'c', 'y');
	const copysign = (v) => or(and(g('x'), SIGN), K(v));
	return cat(
		s('x', x),
		s('ax', abs(g('x'))),
		// k = (int)(invln2 * x + copysign(0.5, x)); +-1 below 1.5 ln2; 0 up to 0.5 ln2
		s('kd', f64x2.trunc(add(mul(g('x'), K(EXP.invln2)), copysign(0.5)))),
		s('kd', sel(copysign(1), g('kd'), lt(g('ax'), K(EXP.ONE_HALF_LN2)))),
		s('kd', and(g('kd'), ge(g('ax'), K(EXP.HALF_LN2)))),
		s('hi', sub(g('x'), mul(g('kd'), K(EXP.ln2HI)))),
		s('lo', mul(g('kd'), K(EXP.ln2LO))),
		s('r', sub(g('hi'), g('lo'))),
		s('t', mul(g('r'), g('r'))),
		s('c', sub(g('r'), mul(g('t'), horner(EXP.P, g('t'))))),
		s('y', sub(K(1), sub(sub(g('lo'), div(mul(g('r'), g('c')), sub(K(2), g('c')))), g('hi')))),
		// times 2^k, built from k's bits: (k + 1023) << 52
		s('y', mul(g('y'), i64x2.shl(i64x2.add(i64x2.sub(add(g('kd'), K(SHIFT)), SHIFT_BITS), I64(1023)), [0x41, 52]))),
		s('y', sel(add(K(1), g('x')), g('y'), lt(g('ax'), K(EXP.TINY)))),
		// V8 returns Math.E for exp(1), where fdlibm gives 2.7182818284590455 (one ulp above)
		s('y', sel(K(Math.E), g('y'), f64x2.eq(g('x'), K(1)))),
		ctl.if(i32eqz(i64x2.allTrue(lt(g('ax'), K(708)))), s('y', perLane(f, 'exp', g('x')))),
		g('y'),
	);
}

// ---- log: fdlibm e_log.c -------------------------------------------------
const LOG = {
	ln2_hi: 6.93147180369123816490e-01, ln2_lo: 1.90821492927058770002e-10,
	Lg: [6.666666666666735130e-01, 3.999999999940941908e-01, 2.857142874366239149e-01, 2.222219843214978396e-01, 1.818357216161805012e-01, 1.531383769920937332e-01, 1.479819860511658591e-01],
	MIN_NORMAL: 2.2250738585072014e-308,
};
// log of any x. Lanes that aren't normal positive finite numbers use the imported Math.log.
function log(f, x) {
	const { g, s } = locals(f, 'log', 'x', 'hx', 'k', 'i', 'xn', 'fr', 'sq', 'dk', 'z', 'w', 'R', 'hfsq', 'b', 'small', 'Rs', 'a');
	const [Lg1, Lg2, Lg3, Lg4, Lg5, Lg6, Lg7] = LOG.Lg;
	const dkHi = () => mul(g('dk'), K(LOG.ln2_hi)), dkLo = () => mul(g('dk'), K(LOG.ln2_lo));
	return cat(
		s('x', x),
		// high words as 64-bit lanes
		s('hx', i64x2.shrU(g('x'), [0x41, 32])),
		s('k', i64x2.sub(i64x2.shrS(g('hx'), [0x41, 20]), I64(1023))),
		s('hx', and(g('hx'), I64('0x000fffff'))),
		s('i', and(i64x2.add(g('hx'), I64('0x95f64')), I64('0x100000'))),
		// normalize x or x/2: high word hx | (i ^ 0x3ff00000), low word kept
		s('xn', or(and(g('x'), I64('0x00000000ffffffff')), i64x2.shl(or(g('hx'), v128.xor(g('i'), I64('0x3ff00000'))), [0x41, 32]))),
		s('k', i64x2.add(g('k'), i64x2.shrS(g('i'), [0x41, 20]))),
		s('fr', sub(g('xn'), K(1))),
		s('dk', sub(i64x2.add(g('k'), SHIFT_BITS), K(SHIFT))),
		// general path
		s('sq', div(g('fr'), add(K(2), g('fr')))),
		s('z', mul(g('sq'), g('sq'))),
		s('w', mul(g('z'), g('z'))),
		s('R', add(
			mul(g('z'), add(K(Lg1), mul(g('w'), add(K(Lg3), mul(g('w'), add(K(Lg5), mul(g('w'), K(Lg7)))))))),
			mul(g('w'), add(K(Lg2), mul(g('w'), add(K(Lg4), mul(g('w'), K(Lg6)))))))),
		s('hfsq', mul(mul(K(0.5), g('fr')), g('fr'))),
		// i = (hx - 0x6147a) | (0x6b851 - hx); i > 0 picks the hfsq form
		s('b', sel(
			sub(dkHi(), sub(sub(g('hfsq'), add(mul(g('sq'), add(g('hfsq'), g('R'))), dkLo())), g('fr'))),
			sub(dkHi(), sub(sub(mul(g('sq'), sub(g('fr'), g('R'))), dkLo()), g('fr'))),
			i64x2.gtS(or(i64x2.sub(g('hx'), I64('0x6147a')), i64x2.sub(I64('0x6b851'), g('hx'))), I64(0)))),
		// small f, |f| < 2^-20: (0x000fffff & (2 + hx)) < 3 (rare, so only when a lane needs it)
		s('small', i64x2.ltS(and(i64x2.add(g('hx'), I64(2)), I64('0x000fffff')), I64(3))),
		ctl.if(anyTrue(g('small')), cat(
			s('Rs', mul(mul(g('fr'), g('fr')), sub(K(0.5), mul(K(0.33333333333333333), g('fr'))))),
			s('a', sub(dkHi(), sub(sub(g('Rs'), dkLo()), g('fr')))),
			s('a', sel(add(dkHi(), dkLo()), g('a'), f64x2.eq(g('fr'), K(0)))),
			s('b', sel(g('a'), g('b'), g('small'))),
		)),
		ctl.if(i32eqz(i64x2.allTrue(and(ge(g('x'), K(LOG.MIN_NORMAL)), lt(g('x'), K(Infinity))))), s('b', perLane(f, 'log', g('x')))),
		g('b'),
	);
}

// ---- pieces of erf, erfc and ncdf (src/special/erf.js, ncdf.js) ----------
// erfCore(x) = x * (P(z) / Q(z)), z = x * x
function core(f, x) {
	const { g, s } = locals(f, 'core', 'x', 'z');
	return cat(s('x', x), s('z', mul(g('x'), g('x'))),
		mul(g('x'), div(horner(C.pp, g('z')), add(K(C.one), mul(g('z'), horner(C.qq, g('z')))))));
}
// erfNearOne(ax) = P(s) / Q(s), s = ax - 1
function near(f, ax) {
	const { g, s } = locals(f, 'near', 's');
	return cat(s('s', sub(ax, K(C.one))),
		div(horner(C.pa, g('s')), add(K(C.one), mul(g('s'), horner(C.qa, g('s'))))));
}
// squareError(x, p): exact error of p = fl(x * x). x and p must be plain local reads.
function sqerr(f, x, p) {
	const { g, s } = locals(f, 'sqerr', 'c', 'h', 'l');
	return cat(s('c', mul(K(C.SPLIT), x)), s('h', sub(g('c'), sub(g('c'), x))), s('l', sub(x, g('h'))),
		add(add(sub(mul(g('h'), g('h')), p), mul(mul(K(2), g('h')), g('l'))), mul(g('l'), g('l'))));
}
// erfcTail(z, p, pl, useA) for the lanes in mask mT; other lanes get exp(0),
// so they never send exp to its fallback, and their results are discarded.
function tail(f, z, p, pl, mA, mT) {
	const { g, s } = locals(f, 'tail', 'z', 'p', 'pl', 'mA', 'mT', 's', 's2', 's4', 'R', 'S', 'RS', 'a', 'e1', 't', 'e2', 'E');
	const rb = [...C.rb, 0], sb = [...C.sb, 0]; // B padded with 0: exact no-ops in A's Estrin form
	const r = (i) => sel(K(C.ra[i]), K(rb[i]), g('mA')), q = (i) => sel(K(C.sa[i]), K(sb[i]), g('mA'));
	return cat(
		s('z', z), s('p', p), s('pl', pl), s('mA', mA), s('mT', mT),
		s('s', div(K(C.one), g('p'))),
		s('s2', mul(g('s'), g('s'))),
		s('s4', mul(g('s2'), g('s2'))),
		s('R', add(add(add(r(0), mul(g('s'), r(1))), mul(g('s2'), add(r(2), mul(g('s'), r(3))))),
			mul(g('s4'), add(add(r(4), mul(g('s'), r(5))), mul(g('s2'), add(r(6), mul(g('s'), r(7)))))))),
		s('S', add(add(add(K(C.one), mul(g('s'), q(0))), mul(g('s2'), add(q(1), mul(g('s'), q(2))))),
			mul(g('s4'), add(add(add(q(3), mul(g('s'), q(4))), mul(g('s2'), add(q(5), mul(g('s'), q(6))))), mul(g('s4'), q(7)))))),
		s('RS', div(g('R'), g('S'))),
		s('a', sub(neg(g('p')), K(0.5625))),
		s('e1', sub(sub(neg(g('p')), g('a')), K(0.5625))),
		s('t', add(g('a'), g('RS'))),
		s('e2', add(sub(g('a'), g('t')), g('RS'))),
		s('E', exp(f, sel(g('t'), K(0), g('mT')))),
		div(add(g('E'), mul(g('E'), sub(add(g('e1'), g('e2')), g('pl')))), g('z')),
	);
}

function erf(f, x) {
	const { g, s } = locals(f, 'erf', 'x', 'ax', 'pos', 'res', 'm', 'r', 'p');
	return cat(
		s('x', x),
		s('ax', abs(g('x'))),
		s('pos', gt(g('x'), K(0))),
		// |x| >= 6 and infinities: +-(1 - tiny) / +-1 ; NaN is handled at the end
		s('res', sel(sel(K(C.one - C.tiny), K(C.tiny - C.one), g('pos')), sel(K(C.one), K(-C.one), g('pos')), lt(g('ax'), K(Infinity)))),
		// |x| < 0.84375
		s('m', lt(g('ax'), K(0.84375))),
		ctl.if(anyTrue(g('m')), cat(
			s('r', add(g('x'), core(f, g('x')))),
			// |x| < 2^-28: x + efx * x, or below 2^-1015 0.125 * (8x + efx8 * x)
			ctl.if(anyTrue(lt(g('ax'), K(3.725290298461914e-9))),
				s('r', sel(
					sel(mul(K(0.125), add(mul(K(8), g('x')), mul(K(C.efx8), g('x')))), add(g('x'), mul(K(C.efx), g('x'))), lt(g('ax'), K(2.848094538889218e-306))),
					g('r'), lt(g('ax'), K(3.725290298461914e-9))))),
			s('res', sel(g('r'), g('res'), g('m'))),
		)),
		// 0.84375 <= |x| < 1.25
		s('m', and(ge(g('ax'), K(0.84375)), lt(g('ax'), K(1.25)))),
		ctl.if(anyTrue(g('m')), cat(
			s('r', near(f, g('ax'))),
			s('res', sel(sel(add(K(C.erx), g('r')), sub(K(-C.erx), g('r')), g('pos')), g('res'), g('m'))),
		)),
		// 1.25 <= |x| < 6: the tail
		s('m', and(ge(g('ax'), K(1.25)), lt(g('ax'), K(6)))),
		ctl.if(anyTrue(g('m')), cat(
			s('p', mul(g('ax'), g('ax'))),
			s('r', tail(f, g('ax'), g('p'), sqerr(f, g('ax'), g('p')), lt(g('ax'), K(C.ERF_BREAK)), g('m'))),
			s('res', sel(sel(sub(K(C.one), g('r')), sub(g('r'), K(C.one)), g('pos')), g('res'), g('m'))),
		)),
		sel(g('x'), g('res'), ne(g('x'), g('x'))),
	);
}

function erfc(f, x) {
	const { g, s } = locals(f, 'erfc', 'x', 'ax', 'pos', 'res', 'm', 'r', 'c', 'p');
	return cat(
		s('x', x),
		s('ax', abs(g('x'))),
		s('pos', gt(g('x'), K(0))),
		// |x| >= 28, infinities, and x <= -6: tiny * tiny (= 0) or two - tiny (= 2)
		s('res', sel(K(C.tiny * C.tiny), K(C.two - C.tiny), g('pos'))),
		// |x| < 0.84375
		s('m', lt(g('ax'), K(0.84375))),
		ctl.if(anyTrue(g('m')), cat(
			s('c', core(f, g('x'))),
			// x < 1/4: one - (x + erfCore(x)); otherwise erfcSmall(x) = half - (erfCore(x) + (x - half))
			s('r', sel(sub(K(C.one), add(g('x'), g('c'))), sub(K(C.half), add(g('c'), sub(g('x'), K(C.half)))), lt(g('x'), K(0.25)))),
			s('r', sel(sub(K(C.one), g('x')), g('r'), lt(g('ax'), K(1.3877787807814457e-17)))),
			s('res', sel(g('r'), g('res'), g('m'))),
		)),
		// 0.84375 <= |x| < 1.25
		s('m', and(ge(g('ax'), K(0.84375)), lt(g('ax'), K(1.25)))),
		ctl.if(anyTrue(g('m')), cat(
			s('r', near(f, g('ax'))),
			s('res', sel(sel(sub(K(C.one - C.erx), g('r')), add(K(C.one), add(K(C.erx), g('r'))), g('pos')), g('res'), g('m'))),
		)),
		// 1.25 <= |x| < 28, except x <= -6: the tail
		s('m', and(and(ge(g('ax'), K(1.25)), lt(g('ax'), K(28))), not(le(g('x'), K(-6))))),
		ctl.if(anyTrue(g('m')), cat(
			s('p', mul(g('ax'), g('ax'))),
			s('r', tail(f, g('ax'), g('p'), sqerr(f, g('ax'), g('p')), lt(g('ax'), K(C.ERFC_BREAK)), g('m'))),
			s('res', sel(sel(g('r'), sub(K(C.two), g('r')), g('pos')), g('res'), g('m'))),
		)),
		sel(g('x'), g('res'), ne(g('x'), g('x'))),
	);
}

function ncdf(f, a) {
	const { g, s } = locals(f, 'ncdf', 'a', 'abs', 'z', 'x', 'res', 'y', 'y1', 'mC', 'mS', 'mN', 'mT', 'd', 'q', 'pc', 'ph', 'pl');
	return cat(
		s('a', a),
		s('abs', abs(g('a'))),
		s('z', mul(g('abs'), K(N.SQRT1_2_HI))),
		s('mC', lt(g('z'), K(N.SQRT1_2_HI))),
		s('mS', and(not(g('mC')), lt(g('z'), K(0.84375)))),
		s('mN', and(ge(g('z'), K(0.84375)), lt(g('z'), K(1.25)))),
		s('mT', and(ge(g('z'), K(1.25)), lt(g('z'), K(28)))),
		s('y', K(0)),
		// near 0: 0.5 + 0.5 * (x + erfCore(x)), x = a * SQRT1_2_HI
		ctl.if(anyTrue(g('mC')), cat(
			s('x', mul(g('a'), K(N.SQRT1_2_HI))),
			s('res', add(K(0.5), mul(K(0.5), add(g('x'), core(f, g('x')))))),
		)),
		// 0.71 <= z < 1.25: erfc(z) from erfcSmall or erfNearOne, then the first-order correction
		ctl.if(anyTrue(or(g('mS'), g('mN'))), cat(
			s('y1', K(0)),
			ctl.if(anyTrue(g('mS')), s('y1', sub(K(C.half), add(core(f, g('z')), sub(g('z'), K(C.half)))))),
			ctl.if(anyTrue(g('mN')), s('y1', sel(g('y1'), sub(K(C.one - C.erx), near(f, g('z'))), g('mS')))),
			s('y1', mul(K(0.5), g('y1'))),
			// d = productError(abs, z) + abs * SQRT1_2_LO: the exact |a|/sqrt(2) minus z
			s('pc', mul(K(C.SPLIT), g('abs'))),
			s('ph', sub(g('pc'), sub(g('pc'), g('abs')))),
			s('pl', sub(g('abs'), g('ph'))),
			s('d', add(add(add(add(sub(mul(g('ph'), K(N.HI_H)), g('z')), mul(g('ph'), K(N.HI_L))), mul(g('pl'), K(N.HI_H))), mul(g('pl'), K(N.HI_L))), mul(g('abs'), K(N.SQRT1_2_LO)))),
			s('y1', mul(g('y1'), sub(K(1), mul(mul(K(2), g('z')), g('d'))))),
			s('y', sel(g('y1'), g('y'), or(g('mS'), g('mN')))),
		)),
		// 1.25 <= z < 28: the tail, from the exact square of a
		ctl.if(anyTrue(g('mT')), cat(
			s('q', mul(g('abs'), g('abs'))),
			s('y', sel(mul(K(0.5), tail(f, g('z'), mul(K(0.5), g('q')), mul(K(0.5), sqerr(f, g('abs'), g('q'))), lt(g('z'), K(C.ERFC_BREAK)), g('mT'))), g('y'), g('mT'))),
		)),
		s('y', sel(sub(K(1), g('y')), g('y'), gt(g('a'), K(0)))),
		s('y', sel(g('res'), g('y'), g('mC'))),
		sel(g('a'), g('y'), ne(g('a'), g('a'))),
	);
}

// pow(x, y) for each lane through the imported src/special/pow.js, so results
// match the JavaScript engine exactly. (x ** 2 with a literal 2 never gets here;
// kernel.js computes it as x * x, which equals pow(x, 2).)
function pow(f, x, y) {
	const { g, s } = locals(f, 'pow', 'x', 'y');
	const lane = (i) => f.call('pow', f64x2.extract(g('x'), i), f64x2.extract(g('y'), i));
	return cat(s('x', x), s('y', y), f64x2.replace(f64x2.splat(lane(0)), 1, lane(1)));
}

// Functions a formula can call: emit(f, args) writes the code into kernel f,
// where args are the arguments' bytes.
//   abs, min, max  single instructions with Math.abs / Math.min / Math.max's
//                  rules: NaN wins, and -0 is below +0
//   where          bitselect on (cond != 0): NaN counts as true, like NumPy
export const VECTOR_FUNCTIONS = Object.freeze({
	sqrt: { emit: (f, [x]) => f64x2.sqrt(x) },
	exp: { emit: (f, [x]) => exp(f, x) },
	log: { emit: (f, [x]) => log(f, x) },
	erf: { emit: (f, [x]) => erf(f, x) },
	erfc: { emit: (f, [x]) => erfc(f, x) },
	ncdf: { emit: (f, [x]) => ncdf(f, x) },
	abs: { emit: (f, [x]) => abs(x) },
	pow: { emit: (f, [x, y]) => pow(f, x, y) },
	min: { emit: (f, xs) => xs.reduce((a, b) => f64x2.min(a, b)) },
	max: { emit: (f, xs) => xs.reduce((a, b) => f64x2.max(a, b)) },
	where: { emit: (f, [c, a, b]) => sel(a, b, ne(c, K(0))) },
	// Reductions are computed in their own passes (kernel.js); in a formula they're plain numbers.
	sum: { reduce: true },
	mean: { reduce: true },
	amin: { reduce: true },
	amax: { reduce: true },
});
