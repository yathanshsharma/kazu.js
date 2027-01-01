// kazu.js: element-wise formulas over Float64Array, in one pass.
//
//   parse.js            formula text -> syntax tree
//   codegen.js          syntax tree -> JavaScript loop
//   functions.js        the functions a formula may call
//   threads/            worker-thread pool (Node only) and thread-count policy (the native
//                       engine has threads of its own, without workers)
//   wasm/               the same loops as WebAssembly SIMD
//   native/             the same steps in an optional prebuilt add-on (Rust, source in ../native)
//                       engine: 'auto' picks the engine expected to be fastest
//   index.js            public API: compile, evaluate (kazu.eval), shared, cache, threads

import { parse } from './parse.js';
import { collectNames, buildKernel, buildReducePass, estimateCost, stepVaries } from './codegen.js';
import { planReductions, finish, BLOCK, SLOTS, GIVEN_REDUCTIONS } from './plan.js';
import { normalizeThreads, chooseThreads, isSizeable, pieceSize, HOT, COLD } from './threads/policy.js';
import * as pool from './threads/pool.js';
import * as wasm from './wasm/kernel.js';
import * as native from './native/kernel.js';

const isShared = (a) => pool.SUPPORTED && a.buffer instanceof SharedArrayBuffer;
// Up to this many elements (1 MB), a threaded call without `out` computes into
// scratch memory and returns a copy, instead of allocating a new shared result.
const SMALL_RESULT = 131_072;
let lastThreads = 1;
let lastEngine = 'js';

const ENGINES = new Set(['auto', 'js', 'wasm', 'native']);
function normalizeEngine(engine) {
	if (engine === undefined) return 'auto';
	if (!ENGINES.has(engine)) throw new RangeError(`kazu: engine must be 'auto', 'js', 'wasm' or 'native', got ${String(engine)}`);
	if (engine === 'wasm' && !wasm.SUPPORTED) throw new Error("kazu: engine 'wasm' needs WebAssembly with SIMD, which isn't available here");
	if (engine === 'native' && !native.SUPPORTED) throw new Error(`kazu: engine 'native' isn't available here: ${native.reason}`);
	return engine;
}

// Engines other than JavaScript, in the order 'auto' considers them.
const COMPILED_ENGINES = [['native', native.buildNativeKernel], ['wasm', wasm.buildWasmKernel]];
const PASS_BUILDERS = { js: buildReducePass, wasm: wasm.buildWasmReducePass, native: native.buildNativeReducePass };

/**
 * Compile a formula into a reusable function: run(scope, out?, options?).
 * options.threads: 'auto' (default) or a number, capped to the CPU's threads.
 * options.engine: 'auto' (default), 'js', 'wasm' or 'native'. All engines give
 * bit-identical results; 'auto' picks the one expected to be fastest.
 */
export function compile(formula, options = {}) {
	if (typeof formula !== 'string') throw new TypeError('kazu: formula must be a string');
	const defaultThreads = normalizeThreads(options.threads);
	const defaultEngine = normalizeEngine(options.engine);
	const program = parse(formula);
	const names = collectNames(program);
	const stepNames = program.steps.map((step) => step.name);
	const cost = estimateCost(program);
	const plan = planReductions(program); // sum, mean, amin, amax: computed in passes before the result
	const redNames = plan.reductions.map((_, i) => `#r${i}`); // how workers receive reduction results
	const kernels = new Map(); // array/scalar pattern -> { js, wasm, native } loops

	return function run(scope, out, callOptions) {
		if (scope === null || typeof scope !== 'object') throw new TypeError('kazu: pass the variables as an object, e.g. { a, b }');
		for (const name of stepNames) {
			if (Object.hasOwn(scope, name)) throw new TypeError(`kazu: '${name}' is a step in the formula and also a variable passed in; rename one of them`);
		}
		const values = names.map((name) => {
			if (!(name in scope)) throw new ReferenceError(`kazu: '${name}' is not defined`);
			const v = scope[name];
			if (v instanceof Float64Array || typeof v === 'number') return v;
			throw new TypeError(`kazu: '${name}' must be a Float64Array or a number`);
		});
		const isArray = values.map((v) => v instanceof Float64Array);
		let n = -1;
		values.forEach((v, j) => {
			if (!isArray[j]) return;
			if (n === -1) n = v.length;
			else if (v.length !== n) throw new RangeError(`kazu: shape mismatch, '${names[j]}' has length ${v.length} but expected ${n}`);
		});
		if (n === -1) throw new TypeError('kazu: at least one variable must be a Float64Array');
		if (out !== undefined && (!(out instanceof Float64Array) || out.length !== n)) {
			throw new RangeError(`kazu: out must be a Float64Array of length ${n}`);
		}

		const setting = callOptions?.threads === undefined ? defaultThreads : normalizeThreads(callOptions.threads);
		const engineSetting = callOptions?.engine === undefined ? defaultEngine : normalizeEngine(callOptions.engine);
		// One entry per array/scalar pattern, holding each engine's loop once built.
		// null means building it failed, and 'auto' goes on to the next engine.
		// from: 'auto' uses that engine from this length up (Infinity: never).
		const pattern = isArray.map(Number).join('');
		let built = kernels.get(pattern);
		if (built === undefined) {
			const from = {
				native: native.minLength(program, names, isArray),
				wasm: wasm.SUPPORTED ? wasm.minLength(program, names, isArray) : Infinity,
			};
			// scalar: the result doesn't depend on any array (only on reductions and numbers)
			const scalar = !stepVaries(program, names, isArray).readsArray(program.result);
			built = { js: undefined, wasm: undefined, native: undefined, from, scalar, passes: { js: [], wasm: [], native: [] } };
			kernels.set(pattern, built);
		}
		// Native first where it pays, then WebAssembly, then JavaScript.
		let engine = 'js';
		for (const [name, build] of COMPILED_ENGINES) {
			if (engineSetting !== name && !(engineSetting === 'auto' && n >= built.from[name])) continue;
			if (built[name] === undefined || (built[name] === null && engineSetting === name)) {
				try {
					built[name] = build(program, names, isArray);
				} catch (err) {
					// For example, a browser that won't compile WebAssembly synchronously on its main thread
					if (engineSetting === name) throw err;
					built[name] = null;
				}
			}
			if (built[name] !== null) {
				engine = name;
				break;
			}
		}
		if (engine === 'js' && built.js === undefined) built.js = buildKernel(program, names, isArray);
		const kernel = built[engine];

		// out may be one of the inputs. If it overlaps one at another position, writing
		// would change values that are still to be read, so finish the result first.
		if (out !== undefined && !built.scalar && values.some((v, j) => isArray[j] && v.buffer === out.buffer && v.byteOffset !== out.byteOffset
			&& Math.abs(v.byteOffset - out.byteOffset) < 8 * n)) {
			out.set(run(scope, undefined, callOptions));
			return out;
		}

		// The native engine chooses its own thread count, for each pass and for the
		// result. In the others, a pass always runs on one thread.
		const isNative = engine === 'native';
		let nativeThreads = 1; // the most it used

		// Reductions, pass by pass (a worker gets them already computed).
		let reds = callOptions?.[GIVEN_REDUCTIONS];
		if (reds === undefined) {
			reds = new Array(plan.reductions.length).fill(0);
			plan.passes.forEach((ids, p) => {
				let pass = built.passes[engine][p];
				if (pass === undefined) {
					pass = built.passes[engine][p] = PASS_BUILDERS[engine](program, names, isArray, ids);
				}
				const acc = new Float64Array(Math.max(1, Math.ceil(n / BLOCK)) * ids.length * SLOTS);
				if (isNative) nativeThreads = Math.max(nativeThreads, pass(setting, ...values, ...reds, acc, n));
				else pass(...values, ...reds, acc, n);
				ids.forEach((id, q) => { reds[id] = finish(plan.reductions[id].fn, acc, q, ids.length, n); });
			});
		}
		if (built.scalar) {
			// The result is one number, e.g. 'sum(a * b)'.
			if (out !== undefined) throw new TypeError('kazu: this formula gives a single number (its result is a reduction such as sum), so it takes no out array');
			if (built.js === undefined) built.js = buildKernel(program, names, isArray);
			const one = new Float64Array(1);
			built.js(...values, ...reds, one, 1);
			if (isNative) native.callEnded();
			lastThreads = nativeThreads;
			lastEngine = engine;
			return one[0];
		}
		if (isNative) {
			if (out === undefined) out = new Float64Array(n);
			lastThreads = Math.max(nativeThreads, kernel(setting, ...values, ...reds, out, n));
			native.callEnded();
			lastEngine = engine;
			return out;
		}

		const threads = chooseThreads(setting, n, cost, pool.MAX_THREADS, pool.isHot() ? HOT : COLD);
		if (threads <= 1 || names.length + reds.length > pool.MAX_VARIABLES || !pool.poolReady()) {
			lastThreads = 1;
			lastEngine = engine;
			if (out === undefined) out = new Float64Array(n);
			kernel(...values, ...reds, out, n);
			if (pool.SUPPORTED && isSizeable(n, cost)) pool.markActive();
			return out;
		}

		// Threaded: every array the workers touch must live in shared memory.
		let scratchIndex = 0;
		const shared = values.map((v, j) => {
			if (!isArray[j]) return v;
			if (isShared(v)) return v;
			const copy = new Float64Array(pool.scratch(scratchIndex++, 8 * n), 0, n);
			copy.set(v);
			return copy;
		});
		// The output: the caller's shared buffer if given; otherwise a reused scratch
		// buffer, copied out afterwards. A brand-new shared result (no out, big n)
		// costs a setup message to every worker, so small results use scratch + copy.
		let target;
		let copyResult = false;
		if (out === undefined && n > SMALL_RESULT) target = out = new Float64Array(new SharedArrayBuffer(8 * n));
		else if (out !== undefined && isShared(out)) target = out;
		else {
			target = new Float64Array(pool.scratch(scratchIndex++, 8 * n), 0, n);
			copyResult = out === undefined;
		}

		pool.runParallel(formula, [...names, ...redNames], [...shared, ...reds], target, n, threads, pieceSize(n, cost, threads), (start, end) => {
			const len = end - start;
			const slice = shared.map((v, j) => (isArray[j] ? v.subarray(start, end) : v));
			kernel(...slice, ...reds, target.subarray(start, end), len);
		}, engineSetting);
		if (copyResult) out = target.slice(); // an ordinary Float64Array the caller owns
		else if (target !== out) out.set(target);
		lastThreads = threads;
		lastEngine = engine;
		return out;
	};
}

// kazu.eval keeps compiled formulas, so the same formula string is parsed and
// compiled only once. Each compiled formula also keeps its generated loops (one
// per array/scalar pattern), so repeat calls go straight to the loop.
// Past CACHE_LIMIT, the least recently used formula is dropped, so programs that
// build many one-off formulas can't grow memory without bound.
const CACHE_LIMIT = 500;
const formulaCache = new Map();

function compileCached(formula) {
	let run = formulaCache.get(formula);
	if (run !== undefined) {
		formulaCache.delete(formula); // move to the most-recently-used end
		formulaCache.set(formula, run);
		return run;
	}
	run = compile(formula); // throws on bad formulas, which are never cached
	formulaCache.set(formula, run);
	if (formulaCache.size > CACHE_LIMIT) formulaCache.delete(formulaCache.keys().next().value);
	return run;
}

/**
 * Evaluate a formula: evaluate(formula, scope, out?, options?).
 * Options can also go in place of out: evaluate(formula, scope, { threads: 4 }).
 */
export function evaluate(formula, scope, out, options) {
	if (out !== undefined && !(out instanceof Float64Array) && options === undefined && typeof out === 'object' && out !== null) {
		options = out;
		out = undefined;
	}
	return compileCached(formula)(scope, out, options);
}

/**
 * A Float64Array in shared memory, so threaded calls can use it without copying.
 * shared(n) makes a zeroed array of length n; shared(values) copies values in.
 * Where shared memory isn't available, returns an ordinary Float64Array.
 */
export function shared(lengthOrValues) {
	const values = typeof lengthOrValues === 'number' ? null : lengthOrValues;
	const n = values ? values.length : lengthOrValues;
	if (!Number.isInteger(n) || n < 0) throw new RangeError('kazu: shared() needs a length or an array of numbers');
	const arr = pool.SUPPORTED ? new Float64Array(new SharedArrayBuffer(8 * n)) : new Float64Array(n);
	if (values) arr.set(values);
	return arr;
}

// Inspect or empty kazu.eval's formula cache.
export const cache = Object.freeze({
	get size() { return formulaCache.size; },
	limit: CACHE_LIMIT,
	clear() { formulaCache.clear(); },
});

// Thread information and control.
export const threads = Object.freeze({
	/** Whether this environment can run kazu on several threads. */
	get supported() { return pool.SUPPORTED && pool.MAX_THREADS > 1; },
	/** The cap for every thread count: the CPU's hardware threads (1 if unsupported). */
	get max() { return pool.MAX_THREADS; },
	/** How many threads the most recent call used. */
	get last() { return lastThreads; },
	/** Start the workers now and resolve once they're ready. */
	ready: pool.ready,
	/** Stop the workers and the native engine's threads, and free their memory. They restart on the next large call. */
	close() {
		native.stopThreads();
		return pool.close();
	},
});

// Engine information.
export const engine = Object.freeze({
	/** Whether WebAssembly with SIMD is available, so the 'wasm' engine can run. */
	get wasm() { return wasm.SUPPORTED; },
	/** Whether the native add-on is installed and works on this CPU, so the 'native' engine can run. */
	get native() { return native.SUPPORTED; },
	/** The engine the most recent call used on this thread: 'js', 'wasm' or 'native'. */
	get last() { return lastEngine; },
});

const kazu = { eval: evaluate, evaluate, compile, shared, cache, threads, engine };
export default kazu;
