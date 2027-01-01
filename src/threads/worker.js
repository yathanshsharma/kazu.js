// A kazu worker thread. It waits until the main thread bumps its wake slot, reads the job from
// shared memory, runs the same compiled formula on pieces of the shared
// arrays, and reports back through a shared counter. See protocol.js.

import { workerData, receiveMessageOnPort } from 'node:worker_threads';
import { compile } from '../index.js';
import { GIVEN_REDUCTIONS } from '../plan.js';
import { READY, DONE, ERRORS, THREADS, N, STOP, WAKE, MESSAGE, slot, JOB_HEADER, takePieces, waitWhileEqual } from './protocol.js';

const { control, jobBuffer, index, port } = workerData;
const ctl = new Int32Array(control);
const job = new Float64Array(jobBuffer);

const compiled = new Map(); // engine + formula text -> compiled (single-threaded) formula
const CACHE_LIMIT = 500;
let run = null;
let names = [];
let buffers = [];
let received = 0;

Atomics.add(ctl, READY, 1);

const wakeSlot = slot(index, WAKE);
let seen = Atomics.load(ctl, wakeSlot);
for (;;) {
	// Wait for a job: spin briefly, then sleep. Only workers a job needs are woken.
	waitWhileEqual(ctl, wakeSlot, seen);
	seen = Atomics.load(ctl, wakeSlot);
	if (Atomics.load(ctl, STOP) === 1) break;
	const threads = Atomics.load(ctl, THREADS);
	const helpers = threads - 1;

	try {
		// Apply setup messages posted for this job.
		const expected = Atomics.load(ctl, slot(index, MESSAGE));
		while (received < expected) {
			const m = receiveMessageOnPort(port);
			if (!m) continue; // posted, not yet delivered
			received++;
			const msg = m.message;
			if (msg.formula !== undefined) {
				const key = `${msg.engine}\n${msg.formula}`;
				run = compiled.get(key);
				if (!run) {
					run = compile(msg.formula, { threads: 1, engine: msg.engine });
					compiled.set(key, run);
					if (compiled.size > CACHE_LIMIT) compiled.delete(compiled.keys().next().value);
				}
				names = msg.names;
			}
			if (msg.buffers !== undefined) buffers = msg.buffers;
		}

		const n = Atomics.load(ctl, N);
		const scope = {};
		const arrays = []; // [name, whole array]: each piece gets its part of these
		const reductions = []; // '#r<i>': results of the formula's reductions, computed by the main thread
		for (let j = 0; j < names.length; j++) {
			const at = JOB_HEADER + 2 * j;
			const b = job[at];
			if (b >= 0) arrays.push([names[j], new Float64Array(buffers[b], job[at + 1], n)]);
			else if (names[j].startsWith('#r')) reductions[Number(names[j].slice(2))] = job[at + 1];
			else scope[names[j]] = job[at + 1];
		}
		const out = new Float64Array(buffers[job[1]], job[2], n);
		const options = reductions.length ? { [GIVEN_REDUCTIONS]: reductions } : undefined;
		takePieces(ctl, n, (start, end) => {
			for (const [name, array] of arrays) scope[name] = array.subarray(start, end);
			run(scope, out.subarray(start, end), options);
		});
	} catch (err) {
		Atomics.add(ctl, ERRORS, 1);
		port.postMessage({ error: err && err.message ? err.message : String(err) });
	}
	if (Atomics.add(ctl, DONE, 1) + 1 === helpers) Atomics.notify(ctl, DONE);
}
