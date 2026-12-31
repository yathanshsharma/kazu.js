// The native engine: the counterpart of codegen.js and wasm/kernel.js.
//
// A small prebuilt add-on (native/, written in Rust) runs the formula's steps
// on four values at a time, on the arrays themselves, without copying them.
// It performs the same floating-point operations as the other engines, so
// results are bit-identical. Where there's no add-on, SUPPORTED is false.
//
// Several threads: the add-on has its own (native/src/threads.rs). They need no
// workers, no shared memory and no copies, and they start within the first call
// that wants them. So these kernels choose their thread count themselves. They
// take the threads setting ('auto' or a number) as an extra first argument, and
// return how many threads they used.

import { addon, SUPPORTED, reason } from './load.js';
import { buildProgram, KINDS } from './program.js';
import { planReductions, REDUCERS, BLOCK } from '../plan.js';
import { costs } from '../wasm/kernel.js';
import { chooseThreads, isSizeable, NATIVE_HOT, NATIVE_COLD } from '../threads/policy.js';
import { MAX_THREADS } from '../threads/pool.js';
import { SPIN_MS } from '../threads/protocol.js';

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

// The add-on's threads stay awake for a moment after a job, as the workers do
// (see isHot in threads/pool.js). A job within that time can hand out work
// cheaply. A call with a sizeable job on one thread counts too, once it has
// ended: calls are coming in a loop, so it's worth waking the threads.
let lastActive = -Infinity;
let sizeableJob = false; // whether this call had one

/** Call this at the end of every kazu call that used these kernels. */
export function callEnded() {
	if (sizeableJob) lastActive = performance.now();
	sizeableJob = false;
}

// Calls job(threads) with a thread count that suits n elements of `cost` nanoseconds.
function onThreads(setting, n, cost, job) {
	if (MAX_THREADS === 1 || setting === 1) return job(1);
	const sizeable = isSizeable(n, cost, NATIVE_HOT);
	if (setting === 'auto' && !sizeable) return job(1);
	const hot = performance.now() - lastActive < SPIN_MS * 0.8;
	const used = job(chooseThreads(setting, n, cost, MAX_THREADS, hot ? NATIVE_HOT : NATIVE_COLD));
	if (used > 1) lastActive = performance.now();
	else if (sizeable) sizeableJob = true;
	return used;
}

/** Ends the add-on's threads. The next call that wants them starts new ones. */
export function stopThreads() {
	addon?.stop();
	lastActive = -Infinity;
}

// Build the element-wise kernel: like the other engines' kernels, with the
// threads setting in front: kernel(threads, ...inputs, ...reductionResults, out, n).
export function buildNativeKernel(program, names, isArray) {
	const { code, temps, numbers, inputs, steps } = buildProgram(program, names, isArray, [program.result], true);
	const cost = elementNs(steps) + (inputs.length + 1) * ARRAY_NS;
	const prepare = argumentsFor(numbers, inputs, names.length);
	return function kernel(setting, ...values) {
		const { numberValues, arrays } = prepare(values);
		const out = values[values.length - 2];
		return onThreads(setting, out.length, cost, (threads) => addon.run(code, numberValues, temps, arrays, out, threads));
	};
}

// Build one reduction pass: pass(threads, ...inputs, ...reductionResults, acc, n).
export function buildNativeReducePass(program, names, isArray, ids) {
	const plan = planReductions(program);
	const { code, temps, numbers, inputs, registers, steps } = buildProgram(program, names, isArray, ids.map((id) => plan.reductions[id].arg), false);
	const list = Int32Array.from(ids.flatMap((id, q) => [KINDS[REDUCERS[plan.reductions[id].fn]], registers[q]]));
	const cost = elementNs(steps) + ids.length * REDUCTION_NS + inputs.length * ARRAY_NS;
	const prepare = argumentsFor(numbers, inputs, names.length);
	return function pass(setting, ...values) {
		const { numberValues, arrays } = prepare(values);
		const [acc, n] = values.slice(-2);
		return onThreads(setting, n, cost, (threads) => addon.reduce(code, numberValues, temps, arrays, list, acc, n, threads));
	};
}

// Estimated nanoseconds per element and step, on the same scale as JS_NS and
// WASM_NS in wasm/kernel.js.
const NATIVE_NS = { sqrt: 0.4, exp: 2, log: 2, erf: 10, erfc: 10, ncdf: 10 };
const OTHER_STEP_NS = 0.1; // arithmetic, comparisons, where, min, max, ...
const REDUCTION_NS = 0.3;
// Reading or writing one array. Only the choice of threads counts it, because
// the other engines read and write the same arrays.
const ARRAY_NS = 0.1;
const elementNs = (steps) => steps.reduce((sum, op) => sum + (NATIVE_NS[op] ?? OTHER_STEP_NS), 0);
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
		const native = elementNs(steps) + reductions.length * reductionNs;
		if (native >= js || native >= wasm) return Infinity;
		return Math.max(16, Math.ceil(calls * MORE_THAN_JS_NS / (js - native)), Math.ceil(calls * MORE_THAN_WASM_NS / (wasm - native)));
	};
	// The add-on reduces four blocks at once, and one block takes as long as
	// four. So below a few blocks, a reduction costs four times as much.
	const fewBlocks = from(4 * REDUCTION_NS);
	return reductions.length > 0 && fewBlocks > 2 * BLOCK ? Math.max(2 * BLOCK, from(REDUCTION_NS)) : fewBlocks;
}
