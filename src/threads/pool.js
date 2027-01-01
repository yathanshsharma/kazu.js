// Worker-thread pool (Node only).
//
// The pool starts on the first call that would benefit from threads, and that
// call (and any until the workers are ready) runs on one thread. Workers are
// unref'd, so they never keep a program alive.
//
// Dispatch, per call (see protocol.js for the memory layout):
//   1. the main thread writes the job (sizes, buffer indexes, offsets, numbers)
//      into shared memory; a worker gets a message only if the formula or the
//      set of buffers differs from its previous job
//   2. it bumps and notifies only the workers this job needs (idle workers sleep on)
//   3. it computes pieces of the job, as the workers do, until none are left, then
//      waits for the others on a shared counter
// So kazu's API stays synchronous, and results are identical to one thread.

import { READY, DONE, ERRORS, THREADS, N, PIECE, NEXT, STOP, SLOTS, WAKE, MESSAGE, slot, takePieces, JOB_HEADER, JOB_SLOTS, MAX_VARIABLES, SPIN_MS } from './protocol.js';

const proc = typeof process === 'object' && process !== null ? process : null;
const getBuiltin = typeof proc?.getBuiltinModule === 'function' ? proc.getBuiltinModule.bind(proc) : null;
const wt = getBuiltin ? getBuiltin('node:worker_threads') : null;
const os = getBuiltin ? getBuiltin('node:os') : null;

// Threads need Node 20.16+ (process.getBuiltinModule), SharedArrayBuffer, and
// the main thread. Inside any worker, including the user's own, kazu stays
// single-threaded.
export const SUPPORTED = Boolean(wt && os && typeof SharedArrayBuffer === 'function' && wt.isMainThread);

// The cap for every thread count, from the CPU at run time.
export const MAX_THREADS = SUPPORTED
	? Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length)
	: 1;

export { MAX_VARIABLES };

let pool = null;

function startPool() {
	const size = MAX_THREADS - 1; // the main thread is the extra one
	if (!SUPPORTED || size < 1) return null;
	const control = new SharedArrayBuffer(4 * (SLOTS + 2 * size));
	const jobBuffer = new SharedArrayBuffer(8 * JOB_SLOTS);
	const ctl = new Int32Array(control);
	const workers = [];
	for (let w = 0; w < size; w++) {
		const { port1, port2 } = new wt.MessageChannel();
		const worker = new wt.Worker(new URL('./worker.js', import.meta.url), {
			workerData: { control, jobBuffer, index: w, port: port2 },
			transferList: [port2],
			// kazu's workers need no Node flags, and some flags (--expose-gc,
			// --input-type, --test, ...) stop a worker from starting at all.
			execArgv: [],
		});
		worker.unref();
		port1.unref();
		worker.on('error', () => { if (pool && pool.ctl === ctl) pool.broken = true; });
		workers.push({ worker, port: port1, formula: null, buffers: null });
	}
	return { ctl, job: new Float64Array(jobBuffer), workers, size, broken: false, scratch: [] };
}

// If workers can't start here (for any reason), kazu quietly stays single-threaded.
const DISABLED = { disabled: true };

function ensurePool() {
	if (!pool) {
		try {
			pool = startPool() ?? DISABLED;
		} catch {
			pool = DISABLED;
		}
	}
	return pool === DISABLED ? null : pool;
}

// Workers spin for SPIN_MS after a job. A call that starts within this window
// (with a margin) finds them awake, so handing out work is cheap.
//
// A sizeable call that just ended (threaded or not) also counts: calls are
// coming in a loop, so it's worth waking the workers once, after which every
// call in the loop finds them awake.
const HOT_WINDOW_MS = SPIN_MS * 0.8;
let lastActive = -Infinity;

/** True if workers are probably awake, or calls are arriving back to back. */
export function isHot() {
	return performance.now() - lastActive < HOT_WINDOW_MS;
}

/** Record that a sizeable call just ended. */
export function markActive() {
	lastActive = performance.now();
}

/** True when the pool exists and every worker has started. Starts the pool if needed. */
export function poolReady() {
	const p = ensurePool();
	return Boolean(p && !p.broken && Atomics.load(p.ctl, READY) === p.size);
}

/** Resolves once the workers are ready (immediately if threads aren't supported). */
export function ready() {
	return new Promise((resolve) => {
		const check = () => {
			const p = ensurePool();
			if (!p || p.broken || Atomics.load(p.ctl, READY) === p.size) resolve();
			else setTimeout(check, 2);
		};
		check();
	});
}

/** Stop the workers and release scratch memory. The next threaded call starts a new pool. */
export async function close() {
	const p = pool;
	pool = null;
	if (!p || p === DISABLED) return;
	Atomics.store(p.ctl, STOP, 1);
	for (let w = 0; w < p.size; w++) {
		Atomics.add(p.ctl, slot(w, WAKE), 1);
		Atomics.notify(p.ctl, slot(w, WAKE));
	}
	await Promise.all(p.workers.map(({ worker }) => worker.terminate()));
}

/** A shared scratch buffer of at least `bytes`, reused across calls (index = which input). */
export function scratch(index, bytes) {
	const p = pool;
	let buf = p.scratch[index];
	if (!buf || buf.byteLength < bytes) {
		buf = new SharedArrayBuffer(bytes);
		p.scratch[index] = buf;
	}
	return buf;
}

const sameList = (a, b) => a !== null && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Run a job on `threads` threads: `threads - 1` workers plus the main thread.
 * `values[j]` is a shared Float64Array or a number; `target` is the shared output.
 * Threads take `piece` elements at a time, and `mainSlice(start, end)` computes the
 * main thread's. `engine` is passed on to the workers, which compile the formula with it.
 */
export function runParallel(formula, names, values, target, n, threads, piece, mainSlice, engine = 'auto') {
	const p = pool;
	const { ctl, job } = p;
	const helpers = threads - 1;

	// The job, in shared memory.
	const buffers = [];
	const indexOf = (buffer) => {
		let i = buffers.indexOf(buffer);
		if (i === -1) i = buffers.push(buffer) - 1;
		return i;
	};
	job[0] = values.length;
	job[1] = indexOf(target.buffer);
	job[2] = target.byteOffset;
	for (let j = 0; j < values.length; j++) {
		const v = values[j];
		const slot = JOB_HEADER + 2 * j;
		if (typeof v === 'number') {
			job[slot] = -1;
			job[slot + 1] = v;
		} else {
			job[slot] = indexOf(v.buffer);
			job[slot + 1] = v.byteOffset;
		}
	}

	// Setup messages, only for workers whose formula or buffers changed.
	for (let w = 0; w < helpers; w++) {
		const worker = p.workers[w];
		const newFormula = worker.formula !== formula || worker.engine !== engine;
		const newBuffers = !sameList(worker.buffers, buffers);
		if (!newFormula && !newBuffers) continue;
		worker.port.postMessage({ formula: newFormula ? formula : undefined, names: newFormula ? names : undefined, engine, buffers: newBuffers ? buffers : undefined });
		worker.formula = formula;
		worker.engine = engine;
		worker.buffers = buffers;
		Atomics.add(ctl, slot(w, MESSAGE), 1);
	}

	Atomics.store(ctl, N, n);
	Atomics.store(ctl, PIECE, piece);
	Atomics.store(ctl, NEXT, 0);
	Atomics.store(ctl, THREADS, threads);
	Atomics.store(ctl, DONE, 0);
	Atomics.store(ctl, ERRORS, 0);
	for (let w = 0; w < helpers; w++) {
		Atomics.add(ctl, slot(w, WAKE), 1);
		Atomics.notify(ctl, slot(w, WAKE)); // cheap if the worker is still spinning
	}

	try {
		takePieces(ctl, n, mainSlice);
	} finally {
		// spin briefly (workers are often already done), then sleep
		let done;
		const deadline = performance.now() + SPIN_MS;
		for (let s = 0; (done = Atomics.load(ctl, DONE)) < helpers; s++) {
			if ((s & 127) === 127 && performance.now() > deadline) Atomics.wait(ctl, DONE, done);
		}
		lastActive = performance.now();
	}
	if (Atomics.load(ctl, ERRORS) > 0) {
		p.workers.forEach((wk) => { wk.formula = null; wk.buffers = null; }); // resend everything next time
		let message;
		for (let w = 0; w < helpers && !message; w++) {
			let m;
			while ((m = wt.receiveMessageOnPort(p.workers[w].port))) message ??= m.message.error;
		}
		throw new Error(`kazu: a worker thread failed: ${message ?? 'unknown error'}`);
	}
}
