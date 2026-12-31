// The native engine: the counterpart of codegen.js and wasm/kernel.js.
//
// A small prebuilt add-on (native/, written in Rust) runs the formula's steps
// on four values at a time, on the arrays themselves, without copying them.
// It performs the same floating-point operations as the other engines, so
// results are bit-identical. Where there's no add-on, SUPPORTED is false.

import { addon, SUPPORTED, reason } from './load.js';
import { buildProgram, KINDS } from './program.js';
import { planReductions, REDUCERS, BLOCK } from '../plan.js';
import { costs } from '../wasm/kernel.js';

export { SUPPORTED, reason };

// Picks the add-on's arguments out of a kernel's: the plain numbers, computed,
// and the input arrays. Plain loops, because this runs on every call.
function argumentsFor(numbers, inputs, variableCount) {
	const numberValues = new Float64Array(numbers.length); // reused: calls never overlap
	return (values) => {
		const reductions = values.slice(variableCount, -2);
		for (let i = 0; i < numbers.length; i++) numberValues[i] = numbers[i](values, reductions);
		const arrays = [];
		for (let i = 0; i < inputs.length; i++) arrays.push(values[inputs[i]]);
		return { numberValues, arrays };
	};
}

// Build the element-wise kernel. Same signature as the other engines' kernels:
// kernel(...inputs, ...reductionResults, out, n).
export function buildNativeKernel(program, names, isArray) {
	const { code, temps, numbers, inputs } = buildProgram(program, names, isArray, [program.result], true);
	const prepare = argumentsFor(numbers, inputs, names.length);
	return function kernel(...values) {
		const { numberValues, arrays } = prepare(values);
		addon.run(code, numberValues, temps, arrays, values[values.length - 2]);
	};
}

// Build one reduction pass: pass(...inputs, ...reductionResults, acc, n).
export function buildNativeReducePass(program, names, isArray, ids) {
	const plan = planReductions(program);
	const { code, temps, numbers, inputs, registers } = buildProgram(program, names, isArray, ids.map((id) => plan.reductions[id].arg), false);
	const list = Int32Array.from(ids.flatMap((id, q) => [KINDS[REDUCERS[plan.reductions[id].fn]], registers[q]]));
	const prepare = argumentsFor(numbers, inputs, names.length);
	return function pass(...values) {
		const { numberValues, arrays } = prepare(values);
		addon.reduce(code, numberValues, temps, arrays, list, values[values.length - 2], values[values.length - 1]);
	};
}

// Estimated nanoseconds per element and step, on the same scale as JS_NS and
// WASM_NS in wasm/kernel.js.
const NATIVE_NS = { sqrt: 0.4, exp: 2, log: 2, erf: 10, erfc: 10, ncdf: 10 };
const OTHER_STEP_NS = 0.1; // arithmetic, comparisons, where, min, max, ...
const REDUCTION_NS = 0.3;
// What a call costs on top of that, more than a JavaScript or a WebAssembly call.
const MORE_THAN_JS_NS = 1000;
const MORE_THAN_WASM_NS = 600;

// The shortest arrays worth sending to the add-on for this formula and pattern
// of array and scalar inputs, or Infinity if another engine is expected to be faster.
export function minLength(program, names, isArray) {
	if (!SUPPORTED) return Infinity;
	const { reductions, passes } = planReductions(program);
	let steps;
	try {
		({ steps } = buildProgram(program, names, isArray, [program.result, ...reductions.map((r) => r.arg)], false));
	} catch {
		return Infinity; // it needs pow() on an array
	}
	const { js, wasm } = costs(program, names, isArray);
	const calls = passes.length + 1; // one per reduction pass, and one for the element-wise part
	// The shortest length that repays the calls, for a given cost per reduction.
	const from = (reductionNs) => {
		const native = steps.reduce((sum, op) => sum + (NATIVE_NS[op] ?? OTHER_STEP_NS), reductions.length * reductionNs);
		if (native >= js || native >= wasm) return Infinity;
		return Math.max(16, Math.ceil(calls * MORE_THAN_JS_NS / (js - native)), Math.ceil(calls * MORE_THAN_WASM_NS / (wasm - native)));
	};
	// The add-on reduces four blocks at once, and one block takes as long as
	// four. So below a few blocks, a reduction costs four times as much.
	const fewBlocks = from(4 * REDUCTION_NS);
	return reductions.length > 0 && fewBlocks > 2 * BLOCK ? Math.max(2 * BLOCK, from(REDUCTION_NS)) : fewBlocks;
}
