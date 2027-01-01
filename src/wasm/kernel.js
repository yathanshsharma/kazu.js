// Syntax tree -> one WebAssembly SIMD loop, the counterpart of codegen.js.
//
// The kernel works on two elements at a time (f64x2) and performs exactly the
// operations the JavaScript loop performs, so results are bit-identical. It is
// generated as bytes from the syntax tree (emit.js); the formula text never
// reaches it, and no compiler or prebuilt binary is involved.
//
// WebAssembly can only read its own memory, so the wrapper copies inputs in and
// results out, CHUNK elements at a time. The memory stays small (CHUNK * 8 bytes
// per array) however long the arrays are, and each chunk stays in cache.

import { Module, I32, F64, V128, i32, f64x2, v128, ctl } from './emit.js';
import { VECTOR_FUNCTIONS } from './math.js';
import { children, isSquare, stepVaries } from '../codegen.js';
import { BLOCK, SLOTS, REDUCERS, planReductions, neededSteps } from '../plan.js';
import { pow } from '../special/pow.js';
import { exp, log } from '../special/explog.js';

export const CHUNK = 16384; // elements per array per pass; even

// Whether this environment runs WebAssembly with 128-bit SIMD.
export const SUPPORTED = (() => {
	try {
		if (typeof WebAssembly !== 'object') return false;
		const m = new Module();
		const f = m.func('t', [], [V128]);
		f.emit(f64x2.const(1));
		return WebAssembly.validate(m.bytes());
	} catch {
		return false;
	}
})();

// One memory for every kernel on this thread. Kernels run synchronously, one at
// a time, so they can share it. It grows to the largest chunk layout needed.
let memory = null;
let heap = null; // Float64Array view of memory; replaced when the memory grows
function reserve(bytes) {
	if (memory === null) memory = new WebAssembly.Memory({ initial: Math.ceil(bytes / 65536) });
	else if (memory.buffer.byteLength < bytes) memory.grow(Math.ceil((bytes - memory.buffer.byteLength) / 65536));
	if (heap === null || heap.buffer !== memory.buffer) heap = new Float64Array(memory.buffer);
	return heap;
}

const ARITHMETIC = { '+': f64x2.add, '-': f64x2.sub, '*': f64x2.mul, '/': f64x2.div };
// Comparisons give 1 or 0: the all-ones lane mask ANDed with 1.0.
const COMPARE = { '<': f64x2.lt, '>': f64x2.gt, '<=': f64x2.le, '>=': f64x2.ge, '==': f64x2.eq, '!=': f64x2.ne };
const ONE = f64x2.const(1);
const ZERO = f64x2.const(0);
const truth = (x) => f64x2.ne(x, ZERO); // nonzero, NaN included, is true

// Build the element-wise kernel for one pattern of array and scalar inputs.
// Same signature as codegen.js kernels: (...inputs, ...reductionResults, out, n).
export function buildWasmKernel(program, names, isArray) {
	return build(program, names, isArray, null);
}

// Build one reduction pass, like codegen.js buildReducePass:
// pass(...inputs, ...reductionResults, acc, n).
export function buildWasmReducePass(program, names, isArray, ids) {
	return build(program, names, isArray, ids);
}

// ids: null for the element-wise kernel, or the reductions this pass computes.
function build(program, names, isArray, ids) {
	const missing = calls(program).find((fn) => !(fn in VECTOR_FUNCTIONS));
	if (missing) throw new Error(`kazu: the 'wasm' engine has no version of ${missing}() yet; use engine 'js' or 'auto'`);
	const plan = planReductions(program);
	const nRed = plan.reductions.length;
	const mod = new Module();
	mod.importFunc('exp', 'm', 'exp', [F64], [F64]);
	mod.importFunc('log', 'm', 'log', [F64], [F64]);
	mod.importFunc('pow', 'm', 'pow', [F64, F64], [F64]);
	const params = [
		...names.map((_, j) => [`v${j}`, isArray[j] ? I32 : F64]),
		...plan.reductions.map((_, i) => [`rr${i}`, F64]),
	];
	const f = mod.func('run', [...params, ['out', I32], ['n', I32]], [], true);
	f.local('i', I32);
	f.local('off', I32);
	names.forEach((_, j) => f.local(isArray[j] ? `a${j}` : `c${j}`, V128));
	plan.reductions.forEach((_, i) => f.local(`R${i}`, V128));
	program.steps.forEach((_, k) => f.local(`s${k}`, V128));

	const { varies } = stepVaries(program, names, isArray);
	let squares = 0;
	const emit = (node) => {
		switch (node.kind) {
			case 'num': return f64x2.const(node.value);
			case 'var': { const j = names.indexOf(node.name); return f.get(isArray[j] ? `a${j}` : `c${j}`); }
			case 'step': return f.get(`s${node.index}`);
			case 'neg': return f64x2.neg(emit(node.a));
			case 'not': return v128.and(f64x2.eq(emit(node.a), ZERO), ONE);
			case 'call':
				if (node.fn in REDUCERS) return f.get(`R${node.red}`);
				return VECTOR_FUNCTIONS[node.fn].emit(f, node.args.map(emit));
			case 'bin': {
				if (isSquare(node)) { // x * x, with x computed once
					const t = `sq${squares++}`;
					f.local(t, V128);
					return f64x2.mul(f.set(t, emit(node.a)).concat(f.get(t)), f.get(t));
				}
				const a = emit(node.a), b = emit(node.b);
				if (node.op in ARITHMETIC) return ARITHMETIC[node.op](a, b);
				if (node.op in COMPARE) return v128.and(COMPARE[node.op](a, b), ONE);
				if (node.op === '&&') return v128.and(v128.and(truth(a), truth(b)), ONE);
				if (node.op === '||') return v128.and(v128.or(truth(a), truth(b)), ONE);
				if (node.op === '**') return VECTOR_FUNCTIONS.pow.emit(f, [a, b]);
			}
		}
		throw new Error('kazu: internal error, unknown node');
	};

	// Before the loop: numbers as two-lane vectors, and steps that don't vary.
	const roots = ids === null ? [program.result] : ids.map((id) => plan.reductions[id].arg);
	const needed = neededSteps(program, roots);
	const before = [];
	const perPair = [];
	names.forEach((_, j) => { if (!isArray[j]) before.push(f.set(`c${j}`, f64x2.splat(f.get(`v${j}`)))); });
	plan.reductions.forEach((_, i) => before.push(f.set(`R${i}`, f64x2.splat(f.get(`rr${i}`)))));
	const address = (j) => i32.add(f.get(`v${j}`), f.get('off'));
	names.forEach((_, j) => { if (isArray[j]) perPair.push(f.set(`a${j}`, v128.load(address(j)))); });
	program.steps.forEach((step, k) => {
		if (!needed.has(k)) return;
		(varies[k] ? perPair : before).push(f.set(`s${k}`, emit(step.expr)));
	});

	if (ids === null) {
		f.emit(
			...before,
			ctl.block(ctl.loop(
				ctl.brIf(1, i32.geU(f.get('i'), f.get('n'))),
				f.set('off', i32.shl(f.get('i'), i32.const(3))),
				...perPair,
				v128.store(i32.add(f.get('out'), f.get('off')), emit(program.result)),
				f.set('i', i32.add(f.get('i'), i32.const(2))),
				ctl.br(0),
			)),
		);
	} else {
		// Blocks of BLOCK elements; per block, two-lane accumulators, stored to out
		// as SLOTS numbers per reduction (same layout as codegen.js).
		f.local('bs', I32);
		f.local('be', I32);
		f.local('blk', I32);
		f.local('x', V128);
		f.local('t', V128);
		const init = [];
		const step = [];
		const store = [];
		ids.forEach((id, q) => {
			const { fn, arg } = plan.reductions[id];
			const sum = REDUCERS[fn] === 'sum';
			const identity = sum ? -0 : fn === 'amin' ? Infinity : -Infinity;
			const at = (extra) => i32.add(f.get('out'), i32.add(i32.mul(i32.add(i32.mul(f.get('blk'), i32.const(ids.length)), i32.const(q)), i32.const(SLOTS * 8)), i32.const(extra)));
			step.push(
				f.set('x', emit(arg)),
				// an odd element at the block's end: the odd lane gets the identity
				ctl.if(i32.geU(i32.add(f.get('i'), i32.const(1)), f.get('be')), f.set('x', f64x2.replace(f.get('x'), 1, [0x44, ...f64Bytes(identity)]))),
			);
			if (sum) {
				f.local(`S${q}`, V128);
				f.local(`C${q}`, V128);
				const S = f.get(`S${q}`), C = f.get(`C${q}`), x = f.get('x'), t = f.get('t');
				init.push(f.set(`S${q}`, f64x2.const(-0)), f.set(`C${q}`, f64x2.const(-0)));
				step.push(
					f.set('t', f64x2.add(S, x)),
					f.set(`C${q}`, f64x2.add(C, v128.select(f64x2.add(f64x2.sub(S, t), x), f64x2.add(f64x2.sub(x, t), S), f64x2.ge(f64x2.abs(S), f64x2.abs(x))))),
					f.set(`S${q}`, t),
				);
				store.push(v128.store(at(0), S), v128.store(at(16), C));
			} else {
				f.local(`M${q}`, V128);
				init.push(f.set(`M${q}`, f64x2.const(identity)));
				step.push(f.set(`M${q}`, (fn === 'amin' ? f64x2.min : f64x2.max)(f.get(`M${q}`), f.get('x'))));
				store.push(v128.store(at(0), f.get(`M${q}`)));
			}
		});
		const blockEnd = i32.add(f.get('bs'), i32.const(BLOCK));
		f.emit(
			...before,
			ctl.block(ctl.loop(
				ctl.brIf(1, i32.geU(f.get('bs'), f.get('n'))),
				f.set('be', i32.select(blockEnd, f.get('n'), i32.ltU(blockEnd, f.get('n')))),
				...init,
				f.set('i', f.get('bs')),
				ctl.block(ctl.loop(
					ctl.brIf(1, i32.geU(f.get('i'), f.get('be'))),
					f.set('off', i32.shl(f.get('i'), i32.const(3))),
					...perPair,
					...step,
					f.set('i', i32.add(f.get('i'), i32.const(2))),
					ctl.br(0),
				)),
				...store,
				f.set('bs', blockEnd),
				f.set('blk', i32.add(f.get('blk'), i32.const(1))),
				ctl.br(0),
			)),
		);
	}

	const arrays = names.map((_, j) => j).filter((j) => isArray[j]);
	const regions = arrays.length + 1; // the inputs, then the output (results, or block partials)
	const bytes = regions * CHUNK * 8;
	reserve(bytes);
	const instance = new WebAssembly.Instance(new WebAssembly.Module(mod.bytes()), { m: { exp, log, pow, mem: memory } });
	const run = instance.exports.run;
	const outBase = arrays.length * CHUNK; // in elements
	const width = ids === null ? 0 : ids.length;
	const args = new Array(names.length + nRed + 2);
	arrays.forEach((j, r) => { args[j] = r * CHUNK * 8; });
	args[names.length + nRed] = outBase * 8;

	return function kernel(...values) {
		const n = values[values.length - 1];
		const out = values[values.length - 2]; // results, or block partials (acc)
		const heap = reserve(bytes);
		for (let j = 0; j < names.length + nRed; j++) if (j >= names.length || !isArray[j]) args[j] = values[j];
		for (let start = 0; start < n; start += CHUNK) {
			const len = Math.min(CHUNK, n - start);
			for (let r = 0; r < arrays.length; r++) {
				const a = values[arrays[r]];
				const base = r * CHUNK;
				heap.set(a.subarray(start, start + len), base);
				if (len & 1) heap[base + len] = a[start + len - 1]; // pad to a whole pair
			}
			if (ids === null) {
				args[names.length + nRed + 1] = len + (len & 1);
				run(...args);
				out.set(heap.subarray(outBase, outBase + len), start);
			} else {
				args[names.length + nRed + 1] = len; // the pass masks the padding itself
				run(...args);
				const parts = Math.ceil(len / BLOCK) * width * SLOTS;
				out.set(heap.subarray(outBase, outBase + parts), (start / BLOCK) * width * SLOTS);
			}
		}
	};
}

const bitsView = new DataView(new ArrayBuffer(8));
function f64Bytes(v) {
	bitsView.setFloat64(0, v, true);
	return [0, 1, 2, 3, 4, 5, 6, 7].map((i) => bitsView.getUint8(i));
}

// Choosing an engine: estimated nanoseconds per element in each engine, from
// measurements on an i7-13650HX, Node 22, one thread, random inputs.
//   JavaScript pays for unpredictable branches (comparisons, logic, where,
//   min, max) and for exp, erf, erfc, ncdf; it computes only the chosen branch
//   of a where. WebAssembly selects without branching and runs two lanes, but
//   copies each array in and the result out, computes both branches of a
//   where, and calls back into JavaScript for pow.
const JS_NS = {
	base: 0.5, arithmetic: 0.25, branchy: 2.5, square: 0.25,
	sqrt: 0.8, exp: 7.6, log: 7.0, erf: 29, erfc: 28, ncdf: 29, abs: 0.3, pow: 50, reduce: 2,
};
const WASM_NS = {
	copy: 0.3, arithmetic: 0.1, branchy: 0.15, square: 0.1,
	sqrt: 0.4, exp: 5.5, log: 6.4, erf: 20, erfc: 19, ncdf: 20, abs: 0.1, pow: 68, reduce: 0.4,
};
const BRANCHY = new Set(['<', '>', '<=', '>=', '==', '!=', '&&', '||']);
// A WebAssembly call costs about this much more than a JavaScript one (setup, copies of short arrays).
const CALL_COST_NS = 600;

// Estimated nanoseconds per element in the JavaScript and WebAssembly engines.
export function costs(program, names, isArray) {
	const engine = (node, t) => {
		switch (node.kind) {
			case 'num': case 'var': case 'step': return 0;
			case 'neg': return t.arithmetic + engine(node.a, t);
			case 'not': return t.branchy + engine(node.a, t);
			case 'bin': {
				const op = isSquare(node) ? t.square : node.op === '**' ? t.pow : BRANCHY.has(node.op) ? t.branchy : t.arithmetic;
				return op + engine(node.a, t) + (isSquare(node) ? 0 : engine(node.b, t));
			}
			case 'call': {
				const args = node.args.map((a) => engine(a, t));
				if (node.fn === 'where') {
					// JavaScript computes one branch per element (assume half each); WebAssembly both
					return t.branchy + args[0] + (t === JS_NS ? (args[1] + args[2]) / 2 : args[1] + args[2]);
				}
				if (node.fn in REDUCERS) return t.reduce + args[0]; // its own pass, once per element
				const own = node.fn === 'min' || node.fn === 'max' ? t.branchy * (args.length - 1) : t[node.fn];
				return own + args.reduce((x, y) => x + y, 0);
			}
		}
		return 0;
	};
	const total = (t) => program.steps.reduce((sum, step) => sum + engine(step.expr, t), 0) + engine(program.result, t);
	const arrays = isArray.filter(Boolean).length;
	return { js: JS_NS.base + total(JS_NS), wasm: WASM_NS.copy * (arrays + 1) + total(WASM_NS) };
}

// The shortest arrays worth sending to WebAssembly for this formula and pattern
// of array and scalar inputs, or Infinity if JavaScript is expected to be faster.
export function minLength(program, names, isArray) {
	if (calls(program).some((fn) => !(fn in VECTOR_FUNCTIONS))) return Infinity;
	const { js, wasm } = costs(program, names, isArray);
	return js > wasm ? Math.max(16, Math.ceil(CALL_COST_NS / (js - wasm))) : Infinity;
}

// Every function call in the formula, once per occurrence.
function calls(program) {
	const found = [];
	const visit = (node) => {
		if (node.kind === 'call') found.push(node.fn);
		children(node).forEach(visit);
	};
	program.steps.forEach((step) => visit(step.expr));
	visit(program.result);
	return found;
}
