import { writeFileSync } from 'node:fs';
import { vexpFunc, vlogFunc, sp } from './vmath.mjs';
const loop = (name, fn, okTest, fallback) => `
  (func (export "${name}") (param $in i32) (param $out i32) (param $n i32)
	(local $i i32) (local $x v128) (local $y v128)
	(block $done (loop $L
	  (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
	  (local.set $x (v128.load (i32.add (local.get $in) (i32.shl (local.get $i) (i32.const 3)))))
	  (local.set $y (call ${fn} (local.get $x)))
	  (if (i32.eqz (i64x2.all_true (${okTest})))
		(then (local.set $y (f64x2.replace_lane 1 (f64x2.splat (call ${fallback} (f64x2.extract_lane 0 (local.get $x)))) (call ${fallback} (f64x2.extract_lane 1 (local.get $x)))))))
	  (v128.store (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 3))) (local.get $y))
	  (local.set $i (i32.add (local.get $i) (i32.const 2)))
	  (br $L))))`;
writeFileSync(new URL('ml.wat', import.meta.url), `(module
  (import "m" "exp" (func $mexp (param f64) (result f64)))
  (import "m" "log" (func $mlog (param f64) (result f64)))
  (memory (export "mem") 512)
  ${vexpFunc}
  ${vlogFunc}
  ${loop('expArray', '$vexp', `f64x2.lt (f64x2.abs (local.get $x)) ${sp(708)}`, '$mexp')}
  ${loop('logArray', '$vlog', `v128.and (f64x2.ge (local.get $x) ${sp(2.2250738585072014e-308)}) (f64x2.lt (local.get $x) ${sp(Infinity)})`, '$mlog')}
)`);
