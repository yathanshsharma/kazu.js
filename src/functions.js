// Functions allowed in formulas.
//
// The generated loop only ever contains names from this table:
//   { js: 'Math.sqrt' }  is written into the loop as-is (a JavaScript built-in)
//   { impl: fn }         is written as f_<name> and bound to fn when the loop is built
// `cost` is the rough time per call in nanoseconds (measured on an i7-13650HX,
// Node 22; erf, erfc and ncdf re-measured Dec 14, 2026 after their rewrite). It only steers how many threads a call uses.
// Formula text never reaches the generated code, so a formula can only call these.

import { erf, erfc } from './special/erf.js';
import { ncdf } from './special/ncdf.js';

export const FUNCTIONS = Object.freeze({
	sqrt: Object.freeze({ js: 'Math.sqrt', cost: 1.5 }),
	exp: Object.freeze({ js: 'Math.exp', cost: 8.6 }),
	log: Object.freeze({ js: 'Math.log', cost: 6.8 }),
	erf: Object.freeze({ impl: erf, cost: 21 }),
	erfc: Object.freeze({ impl: erfc, cost: 22 }),
	ncdf: Object.freeze({ impl: ncdf, cost: 27 }),
});

for (const name of Object.keys(FUNCTIONS)) {
	if (!/^[a-z][a-z0-9]*$/.test(name)) throw new Error(`kazu: invalid function name in table: ${name}`);
}
