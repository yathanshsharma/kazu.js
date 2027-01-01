// Syntax tree -> a list of steps for the native add-on (native/src/program.rs).
//
// '(a + 1) * a' becomes
//     temp0 = a + 1
//     out   = temp0 * a
// Each step is five whole numbers: operation, target, and up to three sources.
// Targets and sources are "registers": the input arrays come first (0, 1, ...),
// then temporaries, then plain numbers. The target -1 is the output array.
//
// Parts of a formula that use no arrays are computed here, once per call, with
// the same JavaScript operations as codegen.js. A value the formula uses twice
// is computed once.

import { FUNCTIONS } from '../functions.js';
import { exp, log } from '../special/explog.js';
import { REDUCERS } from '../plan.js';
import { isSquare } from '../codegen.js';

// Must match Operation in native/src/program.rs, in the same order.
const OPERATIONS = [
	'copy', 'neg', 'not', 'sqrt', 'exp', 'log', 'erf', 'erfc', 'ncdf', 'abs', 'square',
	'+', '-', '*', '/', '<', '>', '<=', '>=', '==', '!=', '&&', '||', 'min', 'max',
	'where',
];
const NUMBER_OF = new Map(OPERATIONS.map((name, i) => [name, i]));
// Must match Kind in native/src/reduce.rs.
export const KINDS = Object.freeze({ sum: 0, amin: 1, amax: 2 });

// The formula functions the add-on can compute on arrays. The only one missing
// is pow: it must match Math.pow bit for bit, which isn't done yet.
export const NATIVE_FUNCTIONS = Object.freeze([...Object.keys(FUNCTIONS).filter((name) => NUMBER_OF.has(name)), ...Object.keys(REDUCERS)]);

// The same operations on plain numbers, exactly as codegen.js writes them.
const ON_NUMBERS = {
	neg: (a) => -a,
	not: (a) => (a === 0 ? 1 : 0),
	square: (a) => a * a,
	'+': (a, b) => a + b,
	'-': (a, b) => a - b,
	'*': (a, b) => a * b,
	'/': (a, b) => a / b,
	'<': (a, b) => (a < b ? 1 : 0),
	'>': (a, b) => (a > b ? 1 : 0),
	'<=': (a, b) => (a <= b ? 1 : 0),
	'>=': (a, b) => (a >= b ? 1 : 0),
	'==': (a, b) => (a === b ? 1 : 0),
	'!=': (a, b) => (a !== b ? 1 : 0),
	'&&': (a, b) => (a !== 0 && b !== 0 ? 1 : 0),
	'||': (a, b) => (a !== 0 || b !== 0 ? 1 : 0),
	'**': FUNCTIONS.pow.impl,
	where: (c, a, b) => (c !== 0 ? a : b),
	sqrt: Math.sqrt, exp, log, abs: Math.abs, min: Math.min, max: Math.max,
	erf: FUNCTIONS.erf.impl, erfc: FUNCTIONS.erfc.impl, ncdf: FUNCTIONS.ncdf.impl, pow: FUNCTIONS.pow.impl,
};

/**
 * Builds the steps that compute `roots` (syntax trees).
 * toOut: true writes the only root to the output array; false leaves each root
 * in a register, for a reduction pass.
 * Returns { code, temps, numbers, inputs, registers, steps }:
 *   code       Int32Array of steps
 *   temps      how many temporaries they use
 *   numbers    functions (values, reductions) => number, one per plain number
 *   inputs     which of the formula's variables are the input arrays, as indexes into names
 *   registers  where each root ends up (with toOut: empty)
 *   steps      the name of each step's operation, for estimating the cost
 * Throws if the formula needs pow() on an array.
 */
export function buildProgram(program, names, isArray, roots, toOut) {
	// A value is one of
	//   { id, input: j }                 the array names[j]
	//   { id, number: (values, reductions) => number }
	//   { id, op, args }                 the result of a step
	const known = new Map(); // what it is, as text -> value, so equal parts are computed once
	const steps = [];
	const remember = (key, make) => {
		let value = known.get(key);
		if (value === undefined) {
			value = { id: known.size, ...make() };
			known.set(key, value);
			if (value.op) steps.push(value);
		}
		return value;
	};
	const apply = (op, args) => remember(`${op} ${args.map((a) => a.id).join(' ')}`, () => {
		if (args.every((a) => a.number)) {
			const compute = ON_NUMBERS[op];
			return { number: (values, reductions) => compute(...args.map((a) => a.number(values, reductions))) };
		}
		if (!NUMBER_OF.has(op)) throw new Error("kazu: the 'native' engine has no version of pow() for arrays yet; use engine 'auto', 'js' or 'wasm'");
		return { op, args };
	});

	const stepValues = new Map(); // the formula's named steps
	const visit = (node) => {
		switch (node.kind) {
			case 'num': return remember(`num ${node.value}`, () => ({ number: () => node.value }));
			case 'var': {
				const j = names.indexOf(node.name);
				return remember(`var ${j}`, () => (isArray[j] ? { input: j } : { number: (values) => values[j] }));
			}
			case 'step':
				if (!stepValues.has(node.index)) stepValues.set(node.index, visit(program.steps[node.index].expr));
				return stepValues.get(node.index);
			case 'neg': case 'not': return apply(node.kind, [visit(node.a)]);
			case 'bin': return isSquare(node) ? apply('square', [visit(node.a)]) : apply(node.op, [visit(node.a), visit(node.b)]);
			case 'call': {
				if (node.fn in REDUCERS) return remember(`red ${node.red}`, () => ({ number: (values, reductions) => reductions[node.red] }));
				const args = node.args.map(visit);
				// min and max take any number of arguments: min(a, b, c) = min(min(a, b), c)
				if (node.fn === 'min' || node.fn === 'max') return args.reduce((a, b) => apply(node.fn, [a, b]));
				return apply(node.fn, args);
			}
		}
		throw new Error('kazu: internal error, unknown node');
	};
	let results = roots.map(visit);
	// A result that is only an input or a number still has to be written somewhere.
	results = results.map((value) => (value.number || (toOut && value.input !== undefined) ? remember(`copy ${value.id}`, () => ({ op: 'copy', args: [value] })) : value));

	// Give each step a temporary, reusing one as soon as its value isn't needed any more.
	const lastUse = new Map();
	steps.forEach((step, i) => step.args.forEach((arg) => lastUse.set(arg, i)));
	results.forEach((value) => lastUse.set(value, Infinity));
	const free = [];
	let temps = 0;
	steps.forEach((step, i) => {
		for (const arg of new Set(step.args)) if (arg.op && lastUse.get(arg) === i) free.push(arg.temp);
		if (toOut && step === results[0]) step.temp = -1;
		else step.temp = free.length > 0 ? free.pop() : temps++;
	});

	// Number the registers and write the list.
	const inputs = [];
	const numbers = [];
	for (const value of known.values()) if (value.input !== undefined) value.place = inputs.push(value.input) - 1;
	const register = (value) => {
		if (value.input !== undefined) return value.place;
		if (value.op) return inputs.length + value.temp;
		if (value.place === undefined) value.place = numbers.push(value.number) - 1;
		return inputs.length + temps + value.place;
	};
	const code = [];
	for (const step of steps) {
		const [a, b = 0, c = 0] = step.args.map(register);
		code.push(NUMBER_OF.get(step.op), step.temp === -1 ? -1 : register(step), a, b, c);
	}
	return { code: Int32Array.from(code), temps, numbers, inputs, registers: toOut ? [] : results.map(register), steps: steps.map((step) => step.op) };
}
