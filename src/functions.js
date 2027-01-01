// Functions allowed in formulas.
//
// The generated loop only ever contains names from this table:
//   { js: 'Math.sqrt' }  is written into the loop as-is (a JavaScript built-in)
//   { impl: fn }         is written as f_<name> and bound to fn when the loop is built
//   { special: 'where' } is written by codegen.js itself
//   { reduce: true }     a reduction (sum, mean, amin, amax), see plan.js
// `args` is the number of arguments, or [min, max] for a range (default 1).
// `cost` is the rough time per call in nanoseconds (measured on an i7-13650HX,
// Node 22; erf, erfc and ncdf re-measured Dec 14, 2026 after their rewrite).
// It only steers how many threads a call uses.
// Formula text never reaches the generated code, so a formula can only call these.
// Every function also needs a WebAssembly version in src/wasm/math.js.

import { exp, log, BUILT_IN_EXP, BUILT_IN_LOG } from './special/explog.js';
import { erf, erfc } from './special/erf.js';
import { ncdf } from './special/ncdf.js';
import { pow } from './special/pow.js';

export const FUNCTIONS = Object.freeze({
	sqrt: Object.freeze({ js: 'Math.sqrt', cost: 1.5 }),
	exp: Object.freeze({ ...(BUILT_IN_EXP ? { js: 'Math.exp' } : { impl: exp }), cost: 8.6 }),
	log: Object.freeze({ ...(BUILT_IN_LOG ? { js: 'Math.log' } : { impl: log }), cost: 6.8 }),
	erf: Object.freeze({ impl: erf, cost: 21 }),
	erfc: Object.freeze({ impl: erfc, cost: 22 }),
	ncdf: Object.freeze({ impl: ncdf, cost: 27 }),
	abs: Object.freeze({ js: 'Math.abs', cost: 0.5 }),
	pow: Object.freeze({ impl: pow, args: 2, cost: 44 }),
	min: Object.freeze({ js: 'Math.min', args: [2, Infinity], cost: 0.5 }),
	max: Object.freeze({ js: 'Math.max', args: [2, Infinity], cost: 0.5 }),
	where: Object.freeze({ special: 'where', args: 3, cost: 0.5 }),
	// Reductions: one number from a whole array, computed in its own pass (plan.js).
	sum: Object.freeze({ reduce: true, cost: 0 }),
	mean: Object.freeze({ reduce: true, cost: 0 }),
	amin: Object.freeze({ reduce: true, cost: 0 }),
	amax: Object.freeze({ reduce: true, cost: 0 }),
});

// The [min, max] argument count of a function.
export function arity(name) {
	const a = FUNCTIONS[name].args ?? 1;
	return Array.isArray(a) ? a : [a, a];
}

for (const name of Object.keys(FUNCTIONS)) {
	if (!/^[a-z][a-z0-9]*$/.test(name)) throw new Error(`kazu: invalid function name in table: ${name}`);
}
