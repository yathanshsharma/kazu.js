import { writeFileSync } from 'node:fs';
import { vexpFunc, vlogFunc, sp } from './vmath.mjs';
// tiny DSL so the nesting is generated, not hand-counted
const g = (n) => `(local.get $${n})`;
const S = (n, e) => `(local.set $${n} ${e})\n`;
const op = (o) => (a, b) => `(f64x2.${o} ${a} ${b})`;
const add = op('add'), sub = op('sub'), mul = op('mul'), div = op('div'), lt = op('lt'), ge = op('ge'), gt = op('gt');
const K = (v) => sp(v);
const sel = (a, b, m) => `(v128.bitselect ${a} ${b} ${m})`;
const and = (a, b) => `(v128.and ${a} ${b})`, not = (a) => `(v128.not ${a})`, or = (a, b) => `(v128.or ${a} ${b})`;
const any = (m) => `(v128.any_true ${m})`;
const C = {
	erx: 8.45062911510467529297e-01,
	pp: [1.28379167095512558561e-01, -3.25042107247001499370e-01, -2.84817495755985104766e-02, -5.77027029648944159157e-03, -2.37630166566501626084e-05],
	qq: [3.97917223959155352819e-01, 6.50222499887672944485e-02, 5.08130628187576562776e-03, 1.32494738004321644526e-04, -3.96022827877536812320e-06],
	pa: [-2.36211856075265944077e-03, 4.14856118683748331666e-01, -3.72207876035701323847e-01, 3.18346619901161753674e-01, -1.10894694282396677476e-01, 3.54783043256182359371e-02, -2.16637559486879084300e-03],
	qa: [1.06420880400844228286e-01, 5.40397917702171048937e-01, 7.18286544141962662868e-02, 1.26171219808761642112e-01, 1.36370839120290507362e-02, 1.19844998467991074170e-02],
	ra: [-9.86494403484714822705e-03, -6.93858572707181764372e-01, -1.05586262253232909814e+01, -6.23753324503260060396e+01, -1.62396669462573470355e+02, -1.84605092906711035994e+02, -8.12874355063065934246e+01, -9.81432934416914548592e+00],
	sa: [1.96512716674392571292e+01, 1.37657754143519042600e+02, 4.34565877475229228821e+02, 6.45387271733267880336e+02, 4.29008140027567833386e+02, 1.08635005541779435134e+02, 6.57024977031928170135e+00, -6.04244152148580987438e-02],
	rb: [-9.86494292470009928597e-03, -7.99283237680523006574e-01, -1.77579549177547519889e+01, -1.60636384855821916062e+02, -6.37566443368389627722e+02, -1.02509513161107724954e+03, -4.83519191608651397019e+02],
	sb: [3.03380607434824582924e+01, 3.25792512996573918826e+02, 1.53672958608443695994e+03, 3.19985821950859553908e+03, 2.55305040643316442583e+03, 4.74528541206955367215e+02, -2.24409524465858183362e+01],
};
// Horner exactly as the JS source writes it: c0 + z * (c1 + z * (...))
const horner = (cs, z, lead) => { let e = K(cs[cs.length - 1]); for (let k = cs.length - 2; k >= 0; k--) e = add(K(cs[k]), mul(z, e)); return lead === undefined ? e : add(K(lead), mul(z, e)); };
const SQ_HI = 0.7071067811865476, SQ_LO = -4.833646656726457e-17, SPLIT = 134217729;
const HI_H = SPLIT * SQ_HI - (SPLIT * SQ_HI - SQ_HI), HI_L = SQ_HI - HI_H;
const ONE_MINUS_ERX = 1 - C.erx;
const v = new DataView(new ArrayBuffer(8)); v.setUint32(0, 0x4006DB6D); v.setUint32(4, 0); const ERFC_BREAK = v.getFloat64(0);
// coefficient vectors for the tail: lane picks A or B; B padded with 0 (exact no-ops in Estrin form)
const rb = [...C.rb, 0], sb = [...C.sb, 0];
const pick = (i, mA) => sel(K(C.ra[i]), K(rb[i]), mA), pickS = (i, mA) => sel(K(C.sa[i]), K(sb[i]), mA);

const ncdf = `
  (func $vncdf (param $a v128) (result v128)
	(local $abs v128) (local $z v128) (local $x v128) (local $zz v128) (local $res v128) (local $y v128) (local $y1 v128)
	(local $mC v128) (local $mS v128) (local $mN v128) (local $mT v128) (local $mA v128)
	(local $c v128) (local $h v128) (local $l v128) (local $d v128) (local $s v128) (local $P v128) (local $Q v128)
	(local $q v128) (local $p v128) (local $pl v128) (local $s2 v128) (local $s4 v128) (local $R v128) (local $Sx v128)
	(local $RS v128) (local $aa v128) (local $e1 v128) (local $t v128) (local $e2 v128) (local $E v128) (local $yT v128)
	${S('abs', `(f64x2.abs ${g('a')})`)}
	${S('z', mul(g('abs'), K(SQ_HI)))}
	${S('mC', lt(g('z'), K(SQ_HI)))}
	${S('mS', and(not(g('mC')), lt(g('z'), K(0.84375))))}
	${S('mN', and(ge(g('z'), K(0.84375)), lt(g('z'), K(1.25))))}
	${S('mT', and(ge(g('z'), K(1.25)), lt(g('z'), K(28))))}
	${S('y', K(0))}
	;; central: 0.5 + 0.5 * (x + erfCore(x))
	(if ${any(g('mC'))} (then
	  ${S('x', mul(g('a'), K(SQ_HI)))}
	  ${S('zz', mul(g('x'), g('x')))}
	  ${S('res', add(K(0.5), mul(K(0.5), add(g('x'), mul(g('x'), div(horner(C.pp, g('zz')), horner(C.qq, g('zz'), 1)))))))}
	))
	;; 0.71 <= z < 1.25: erfcSmall or (1 - erx) - erfNearOne, then the first-order correction
	(if ${any(or(g('mS'), g('mN')))} (then
	  ${S('y1', K(0))}
	  (if ${any(g('mS'))} (then
		${S('zz', mul(g('z'), g('z')))}
		;; erfcSmall: r = z * (P/Q); r += z - 0.5; 0.5 - r
		${S('y1', sub(K(0.5), add(mul(g('z'), div(horner(C.pp, g('zz')), horner(C.qq, g('zz'), 1))), sub(g('z'), K(0.5)))))}
	  ))
	  (if ${any(g('mN'))} (then
		${S('s', sub(g('z'), K(1)))}
		${S('y1', sel(g('y1'), sub(K(ONE_MINUS_ERX), div(horner(C.pa, g('s')), horner(C.qa, g('s'), 1))), g('mS')))}
	  ))
	  ${S('y1', mul(K(0.5), g('y1')))}
	  ;; d = productError(abs, z) + abs * SQRT1_2_LO
	  ${S('c', mul(K(SPLIT), g('abs')))}
	  ${S('h', sub(g('c'), sub(g('c'), g('abs'))))}
	  ${S('l', sub(g('abs'), g('h')))}
	  ${S('d', add(add(add(add(sub(mul(g('h'), K(HI_H)), g('z')), mul(g('h'), K(HI_L))), mul(g('l'), K(HI_H))), mul(g('l'), K(HI_L))), mul(g('abs'), K(SQ_LO))))}
	  ${S('y1', mul(g('y1'), sub(K(1), mul(mul(K(2), g('z')), g('d')))))}
	  ${S('y', sel(g('y1'), g('y'), or(g('mS'), g('mN'))))}
	))
	;; tail: 0.5 * erfcTail(z, 0.5 * q, 0.5 * squareError(abs, q), z < ERFC_BREAK)
	(if ${any(g('mT'))} (then
	  ${S('mA', lt(g('z'), K(ERFC_BREAK)))}
	  ${S('q', mul(g('abs'), g('abs')))}
	  ${S('c', mul(K(SPLIT), g('abs')))}
	  ${S('h', sub(g('c'), sub(g('c'), g('abs'))))}
	  ${S('l', sub(g('abs'), g('h')))}
	  ${S('pl', mul(K(0.5), add(add(sub(mul(g('h'), g('h')), g('q')), mul(mul(K(2), g('h')), g('l'))), mul(g('l'), g('l')))))}
	  ${S('p', mul(K(0.5), g('q')))}
	  ${S('s', div(K(1), g('p')))}
	  ${S('s2', mul(g('s'), g('s')))}
	  ${S('s4', mul(g('s2'), g('s2')))}
	  ${S('R', add(add(add(pick(0, g('mA')), mul(g('s'), pick(1, g('mA')))), mul(g('s2'), add(pick(2, g('mA')), mul(g('s'), pick(3, g('mA')))))), mul(g('s4'), add(add(pick(4, g('mA')), mul(g('s'), pick(5, g('mA')))), mul(g('s2'), add(pick(6, g('mA')), mul(g('s'), pick(7, g('mA')))))))))}
	  ${S('Sx', add(add(add(K(1), mul(g('s'), pickS(0, g('mA')))), mul(g('s2'), add(pickS(1, g('mA')), mul(g('s'), pickS(2, g('mA')))))), mul(g('s4'), add(add(add(pickS(3, g('mA')), mul(g('s'), pickS(4, g('mA')))), mul(g('s2'), add(pickS(5, g('mA')), mul(g('s'), pickS(6, g('mA')))))), mul(g('s4'), pickS(7, g('mA')))))))}
	  ${S('RS', div(g('R'), g('Sx')))}
	  ${S('aa', sub(`(f64x2.neg ${g('p')})`, K(0.5625)))}
	  ${S('e1', sub(sub(`(f64x2.neg ${g('p')})`, g('aa')), K(0.5625)))}
	  ${S('t', add(g('aa'), g('RS')))}
	  ${S('e2', add(sub(g('aa'), g('t')), g('RS')))}
	  ;; lanes outside the tail get t = 0 so they never trigger exp's fallback
	  ${S('t', sel(g('t'), K(0), g('mT')))}
	  ${S('E', `(call $vexp ${g('t')})`)}
	  (if (i32.eqz (i64x2.all_true ${lt(`(f64x2.abs ${g('t')})`, K(708))})) (then
		${S('E', `(f64x2.replace_lane 1 (f64x2.splat (call $mexp (f64x2.extract_lane 0 ${g('t')}))) (call $mexp (f64x2.extract_lane 1 ${g('t')})))`)}
	  ))
	  ${S('yT', mul(K(0.5), div(add(g('E'), mul(g('E'), sub(add(g('e1'), g('e2')), g('pl')))), g('z'))))}
	  ${S('y', sel(g('yT'), g('y'), g('mT')))}
	))
	;; a > 0 ? 1 - y : y; central lanes use res; NaN stays NaN
	${S('y', sel(sub(K(1), g('y')), g('y'), gt(g('a'), K(0))))}
	${S('y', sel(g('res'), g('y'), g('mC')))}
	${sel(g('a'), g('y'), `(f64x2.ne ${g('a')} ${g('a')})`)})
`;
const kernel = `
  (func (export "call") (param $S i32) (param $K i32) (param $T i32) (param $out i32) (param $n i32) (param $r f64) (param $v f64)
	(local $i i32) (local $off i32) (local $s v128) (local $k v128) (local $tt v128) (local $rv v128) (local $vv v128)
	(local $lg v128) (local $q v128) (local $d1 v128) (local $d2 v128) (local $ex v128) (local $sqt v128) (local $et v128)
	${S('rv', `(f64x2.splat ${g('r')})`)}
	${S('vv', `(f64x2.splat ${g('v')})`)}
	(block $done (loop $L
	  (br_if $done (i32.ge_u ${g('i')} ${g('n')}))
	  ${S('off', `(i32.shl ${g('i')} (i32.const 3))`)}
	  ${S('s', `(v128.load (i32.add ${g('S')} ${g('off')}))`)}
	  ${S('k', `(v128.load (i32.add ${g('K')} ${g('off')}))`)}
	  ${S('tt', `(v128.load (i32.add ${g('T')} ${g('off')}))`)}
	  ;; log(S / K) with Math.log per lane
	  ${S('q', div(g('s'), g('k')))}
	  ${S('lg', `(f64x2.replace_lane 1 (f64x2.splat (call $mlog (f64x2.extract_lane 0 ${g('q')}))) (call $mlog (f64x2.extract_lane 1 ${g('q')})))`)}
	  ${S('sqt', `(f64x2.sqrt ${g('tt')})`)}
	  ${S('d1', div(add(g('lg'), mul(add(g('rv'), mul(mul(K(0.5), g('vv')), g('vv'))), g('tt'))), mul(g('vv'), g('sqt'))))}
	  ${S('d2', sub(g('d1'), mul(g('vv'), g('sqt'))))}
	  ;; exp(-r * T)
	  ${S('et', mul(`(f64x2.neg ${g('rv')})`, g('tt')))}
	  ${S('ex', `(call $vexp ${g('et')})`)}
	  (if (i32.eqz (i64x2.all_true ${lt(`(f64x2.abs ${g('et')})`, K(708))})) (then
		${S('ex', `(f64x2.replace_lane 1 (f64x2.splat (call $mexp (f64x2.extract_lane 0 ${g('et')}))) (call $mexp (f64x2.extract_lane 1 ${g('et')})))`)}
	  ))
	  (v128.store (i32.add ${g('out')} ${g('off')}) ${sub(mul(g('s'), `(call $vncdf ${g('d1')})`), mul(mul(g('k'), g('ex')), `(call $vncdf ${g('d2')})`))})
	  ${S('i', `(i32.add ${g('i')} (i32.const 2))`)}
	  (br $L))))
`;
const kernel2 = `
  (func (export "call2") (param $S i32) (param $K i32) (param $T i32) (param $out i32) (param $n i32) (param $r f64) (param $v f64)
	(local $i i32) (local $off i32) (local $s v128) (local $k v128) (local $tt v128) (local $rv v128) (local $vv v128)
	(local $lg v128) (local $q v128) (local $d1 v128) (local $d2 v128) (local $ex v128) (local $sqt v128) (local $et v128)
	${S('rv', `(f64x2.splat ${g('r')})`)}
	${S('vv', `(f64x2.splat ${g('v')})`)}
	(block $done (loop $L
	  (br_if $done (i32.ge_u ${g('i')} ${g('n')}))
	  ${S('off', `(i32.shl ${g('i')} (i32.const 3))`)}
	  ${S('s', `(v128.load (i32.add ${g('S')} ${g('off')}))`)}
	  ${S('k', `(v128.load (i32.add ${g('K')} ${g('off')}))`)}
	  ${S('tt', `(v128.load (i32.add ${g('T')} ${g('off')}))`)}
	  ;; log(S / K) with Math.log per lane
	  ${S('q', div(g('s'), g('k')))}
	  ${S('lg', `(call $vlog ${g('q')})`)}
	  (if (i32.eqz (i64x2.all_true (v128.and ${ge(g('q'), K(2.2250738585072014e-308))} ${lt(g('q'), K(Infinity))}))) (then
		${S('lg', `(f64x2.replace_lane 1 (f64x2.splat (call $mlog (f64x2.extract_lane 0 ${g('q')}))) (call $mlog (f64x2.extract_lane 1 ${g('q')})))`)}
	  ))
	  ${S('sqt', `(f64x2.sqrt ${g('tt')})`)}
	  ${S('d1', div(add(g('lg'), mul(add(g('rv'), mul(mul(K(0.5), g('vv')), g('vv'))), g('tt'))), mul(g('vv'), g('sqt'))))}
	  ${S('d2', sub(g('d1'), mul(g('vv'), g('sqt'))))}
	  ;; exp(-r * T)
	  ${S('et', mul(`(f64x2.neg ${g('rv')})`, g('tt')))}
	  ${S('ex', `(call $vexp ${g('et')})`)}
	  (if (i32.eqz (i64x2.all_true ${lt(`(f64x2.abs ${g('et')})`, K(708))})) (then
		${S('ex', `(f64x2.replace_lane 1 (f64x2.splat (call $mexp (f64x2.extract_lane 0 ${g('et')}))) (call $mexp (f64x2.extract_lane 1 ${g('et')})))`)}
	  ))
	  (v128.store (i32.add ${g('out')} ${g('off')}) ${sub(mul(g('s'), `(call $vncdf ${g('d1')})`), mul(mul(g('k'), g('ex')), `(call $vncdf ${g('d2')})`))})
	  ${S('i', `(i32.add ${g('i')} (i32.const 2))`)}
	  (br $L))))
`;
writeFileSync(new URL('call.wat', import.meta.url), `(module
  (import "m" "exp" (func $mexp (param f64) (result f64)))
  (import "m" "log" (func $mlog (param f64) (result f64)))
  (memory (export "mem") 1024)
  ${vexpFunc}
  ${vlogFunc}
  ${ncdf}
  ${kernel}
  ${kernel2}
)`);
