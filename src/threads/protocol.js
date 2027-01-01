// Shared-memory layout used by pool.js (main thread) and worker.js.
//
// control (Int32Array):
export const READY = 0;     // workers that have started
export const DONE = 1;      // workers that finished the current job
export const ERRORS = 2;    // workers whose job threw
export const THREADS = 3;   // threads in the current job (main thread + THREADS - 1 workers)
export const N = 4;         // elements in the current job
export const STOP = 5;      // 1 = shut down
export const PIECE = 6;     // elements in one piece of the current job
export const NEXT = 7;      // the next piece nobody has taken yet; threads take one by adding 1
export const SLOTS = 8;     // per worker w, two Int32 slots from SLOTS + 2w:
export const WAKE = 0;      //   +0: job counter; worker w waits on it, and only the workers
                            //       a job needs are bumped and notified
export const MESSAGE = 1;   //   +1: setup messages posted to worker w so far
export const slot = (w, field) => SLOTS + 2 * w + field;
//
// job (Float64Array): [0] variable count, [1] out buffer index, [2] out byte offset,
// then two slots per variable: buffer index (-1 for a plain number) and the
// byte offset, or the number itself.
export const JOB_HEADER = 3;
export const MAX_VARIABLES = 256;
export const JOB_SLOTS = JOB_HEADER + 2 * MAX_VARIABLES;
//
// Setup messages (posted only when something changes for that worker):
//   { formula, names }   a different formula than the worker's last job
//   { buffers }          a different list of SharedArrayBuffers than its last job
//   { stop: true }
//
// Waiting: a thread that has just finished spins on the address for SPIN_MS
// before sleeping, so back-to-back calls don't pay for a full wake-up (which
// costs tens to hundreds of microseconds, depending on the OS).
export const SPIN_MS = 0.1;

// Take pieces of the current job until none are left, calling compute(start, end)
// for each. Every element is in exactly one piece, and computing it doesn't depend
// on the others, so results are the same whichever thread takes which piece.
export function takePieces(control, n, compute) {
	const size = Atomics.load(control, PIECE);
	for (;;) {
		const start = Atomics.add(control, NEXT, 1) * size;
		if (start >= n) return;
		compute(start, Math.min(n, start + size));
	}
}

// Spin until control[at] differs from `value` or the time runs out, then sleep.
export function waitWhileEqual(control, at, value) {
	const deadline = performance.now() + SPIN_MS;
	let s = 0;
	while (Atomics.load(control, at) === value) {
		if ((++s & 127) === 0 && performance.now() > deadline) {
			Atomics.wait(control, at, value);
		}
	}
}
