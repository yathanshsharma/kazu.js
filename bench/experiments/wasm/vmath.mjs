// WAT generators for 2-lane (f64x2) versions of fdlibm's exp and log.
export const sp = (v) => `(f64x2.splat (f64.const ${v === Infinity ? "inf" : v === -Infinity ? "-inf" : v}))`;
const SHIFT = 6755399441055744; // 1.5 * 2^52
export const vexpFunc = `
  ;; fdlibm e_exp.c on two lanes, for |x| < 708 (callers fall back to Math.exp outside)
  (func $vexp (param $x v128) (result v128)
	(local $ax v128) (local $kd v128) (local $hi v128) (local $lo v128) (local $r v128) (local $t v128) (local $c v128) (local $y v128) (local $k v128)
	(local.set $ax (f64x2.abs (local.get $x)))
	;; k = |x| > 0.5 ln2 ? (int)(invln2 * x + copysign(0.5, x)) : 0
	(local.set $kd (f64x2.trunc (f64x2.add (f64x2.mul (local.get $x) ${sp(1.44269504088896338700e+00)})
	  (v128.or (v128.and (local.get $x) (v128.const i64x2 0x8000000000000000 0x8000000000000000)) ${sp(0.5)}))))
	(local.set $kd (v128.and (local.get $kd) (f64x2.ge (local.get $ax) ${sp(0.34657359027997264)})))
	(local.set $hi (f64x2.sub (local.get $x) (f64x2.mul (local.get $kd) ${sp(6.93147180369123816490e-01)})))
	(local.set $lo (f64x2.mul (local.get $kd) ${sp(1.90821492927058770002e-10)}))
	(local.set $r (f64x2.sub (local.get $hi) (local.get $lo)))
	(local.set $t (f64x2.mul (local.get $r) (local.get $r)))
	(local.set $c (f64x2.sub (local.get $r) (f64x2.mul (local.get $t)
	  (f64x2.add ${sp(1.66666666666666019037e-01)} (f64x2.mul (local.get $t)
	  (f64x2.add ${sp(-2.77777777770155933842e-03)} (f64x2.mul (local.get $t)
	  (f64x2.add ${sp(6.61375632143793436117e-05)} (f64x2.mul (local.get $t)
	  (f64x2.add ${sp(-1.65339022054652515390e-06)} (f64x2.mul (local.get $t) ${sp(4.13813679705723846039e-08)})))))))))))
	(local.set $y (f64x2.sub ${sp(1)} (f64x2.sub (f64x2.sub (local.get $lo)
	  (f64x2.div (f64x2.mul (local.get $r) (local.get $c)) (f64x2.sub ${sp(2)} (local.get $c)))) (local.get $hi))))
	;; 2^k from the integer k: (k + 1023) << 52
	(local.set $k (i64x2.sub (f64x2.add (local.get $kd) ${sp(SHIFT)}) (v128.const i64x2 0x4338000000000000 0x4338000000000000)))
	(local.set $y (f64x2.mul (local.get $y) (i64x2.shl (i64x2.add (local.get $k) (v128.const i64x2 1023 1023)) (i32.const 52))))
	;; |x| < 2^-28: 1 + x
	(v128.bitselect (f64x2.add ${sp(1)} (local.get $x)) (local.get $y) (f64x2.lt (local.get $ax) ${sp(3.725290298461914e-9)})))
`;
// fdlibm e_log.c on two lanes, for normal positive finite x (callers fall back otherwise)
export const vlogFunc = `
  (func $vlog (param $x v128) (result v128)
	(local $hx v128) (local $k v128) (local $i v128) (local $xn v128) (local $f v128) (local $s v128) (local $dk v128) (local $z v128) (local $w v128)
	(local $R v128) (local $hfsq v128) (local $a v128) (local $b v128) (local $small v128) (local $Rs v128) (local $res v128)
	;; high words as i64 lanes (x >> 32)
	(local.set $hx (i64x2.shr_u (local.get $x) (i32.const 32)))
	(local.set $k (i64x2.sub (i64x2.shr_s (local.get $hx) (i32.const 20)) (v128.const i64x2 1023 1023)))
	(local.set $hx (v128.and (local.get $hx) (v128.const i64x2 0x000fffff 0x000fffff)))
	(local.set $i (v128.and (i64x2.add (local.get $hx) (v128.const i64x2 0x95f64 0x95f64)) (v128.const i64x2 0x100000 0x100000)))
	;; x with high word hx | (i ^ 0x3ff00000), low word kept
	(local.set $xn (v128.or (v128.and (local.get $x) (v128.const i64x2 0x00000000ffffffff 0x00000000ffffffff))
	  (i64x2.shl (v128.or (local.get $hx) (v128.xor (local.get $i) (v128.const i64x2 0x3ff00000 0x3ff00000))) (i32.const 32))))
	(local.set $k (i64x2.add (local.get $k) (i64x2.shr_s (local.get $i) (i32.const 20))))
	(local.set $f (f64x2.sub (local.get $xn) ${sp(1)}))
	;; dk = (double)k via the 1.5 * 2^52 shift
	(local.set $dk (f64x2.sub (i64x2.add (local.get $k) (v128.const i64x2 0x4338000000000000 0x4338000000000000)) ${sp(SHIFT)}))
	;; small-f path: (0x000fffff & (2 + hx)) < 3
	(local.set $small (i64x2.lt_s (v128.and (i64x2.add (local.get $hx) (v128.const i64x2 2 2)) (v128.const i64x2 0x000fffff 0x000fffff)) (v128.const i64x2 3 3)))
	;; general path
	(local.set $s (f64x2.div (local.get $f) (f64x2.add ${sp(2)} (local.get $f))))
	(local.set $z (f64x2.mul (local.get $s) (local.get $s)))
	(local.set $w (f64x2.mul (local.get $z) (local.get $z)))
	(local.set $R (f64x2.add
	  (f64x2.mul (local.get $z) (f64x2.add ${sp(6.666666666666735130e-01)} (f64x2.mul (local.get $w) (f64x2.add ${sp(2.857142874366239149e-01)} (f64x2.mul (local.get $w) (f64x2.add ${sp(1.818357216161805012e-01)} (f64x2.mul (local.get $w) ${sp(1.479819860511658591e-01)})))))))
	  (f64x2.mul (local.get $w) (f64x2.add ${sp(3.999999999940941908e-01)} (f64x2.mul (local.get $w) (f64x2.add ${sp(2.222219843214978396e-01)} (f64x2.mul (local.get $w) ${sp(1.531383769920937332e-01)})))))))
	;; i = (hx - 0x6147a) | (0x6b851 - hx); i > 0 picks the hfsq form
	(local.set $hfsq (f64x2.mul (f64x2.mul ${sp(0.5)} (local.get $f)) (local.get $f)))
	(local.set $b (v128.bitselect
	  (f64x2.sub (f64x2.mul (local.get $dk) ${sp(6.93147180369123816490e-01)})
		(f64x2.sub (f64x2.sub (local.get $hfsq) (f64x2.add (f64x2.mul (local.get $s) (f64x2.add (local.get $hfsq) (local.get $R))) (f64x2.mul (local.get $dk) ${sp(1.90821492927058770002e-10)}))) (local.get $f)))
	  (f64x2.sub (f64x2.mul (local.get $dk) ${sp(6.93147180369123816490e-01)})
		(f64x2.sub (f64x2.sub (f64x2.mul (local.get $s) (f64x2.sub (local.get $f) (local.get $R))) (f64x2.mul (local.get $dk) ${sp(1.90821492927058770002e-10)})) (local.get $f)))
	  (i64x2.gt_s (v128.or (i64x2.sub (local.get $hx) (v128.const i64x2 0x6147a 0x6147a)) (i64x2.sub (v128.const i64x2 0x6b851 0x6b851) (local.get $hx))) (v128.const i64x2 0 0))))
	(if (v128.any_true (local.get $small)) (then
	(local.set $Rs (f64x2.mul (f64x2.mul (local.get $f) (local.get $f)) (f64x2.sub ${sp(0.5)} (f64x2.mul ${sp(0.33333333333333333)} (local.get $f)))))
	(local.set $a (f64x2.sub (f64x2.mul (local.get $dk) ${sp(6.93147180369123816490e-01)})
	  (f64x2.sub (f64x2.sub (local.get $Rs) (f64x2.mul (local.get $dk) ${sp(1.90821492927058770002e-10)})) (local.get $f))))
	;; f == 0 in the small path: dk*ln2_hi + dk*ln2_lo
	(local.set $a (v128.bitselect (f64x2.add (f64x2.mul (local.get $dk) ${sp(6.93147180369123816490e-01)}) (f64x2.mul (local.get $dk) ${sp(1.90821492927058770002e-10)}))
	  (local.get $a) (f64x2.eq (local.get $f) ${sp(0)})))
	  (local.set $b (v128.bitselect (local.get $a) (local.get $b) (local.get $small)))))
	(local.get $b))
`;
