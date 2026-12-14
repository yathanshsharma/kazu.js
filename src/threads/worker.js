// A kazu worker thread. It waits until the main thread bumps its wake slot, reads the job from
// shared memory, runs the same compiled formula on its slice of the shared
// arrays, and reports back through a shared counter. See protocol.js.

import { workerData, receiveMessageOnPort } from 'node:worker_threads';
import { compile } from '../index.js';
import { READY, DONE, ERRORS, THREADS, N, STOP, WAKE, MESSAGE, slot, JOB_HEADER, waitWhileEqual } from './protocol.js';

const { control, jobBuffer, index, port } = workerData;
const ctl = new Int32Array(control);
const job = new Float64Array(jobBuffer);

const compiled = new Map(); // formula text -> compiled (single-threaded) formula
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
				run = compiled.get(msg.formula);
				if (!run) {
					run = compile(msg.formula, { threads: 1 });
					compiled.set(msg.formula, run);
					if (compiled.size > CACHE_LIMIT) compiled.delete(compiled.keys().next().value);
				}
				names = msg.names;
			}
			if (msg.buffers !== undefined) buffers = msg.buffers;
		}

		const n = Atomics.load(ctl, N);
		const chunk = Math.ceil(n / threads);
		const start = Math.min(n, (index + 1) * chunk);
		const end = Math.min(n, start + chunk);
		const length = end - start;
		if (length > 0) {
			const scope = {};
			for (let j = 0; j < names.length; j++) {
				const slot = JOB_HEADER + 2 * j;
				const b = job[slot];
				scope[names[j]] = b < 0 ? job[slot + 1] : new Float64Array(buffers[b], job[slot + 1] + start * 8, length);
			}
			run(scope, new Float64Array(buffers[job[1]], job[2] + start * 8, length));
		}
	} catch (err) {
		Atomics.add(ctl, ERRORS, 1);
		port.postMessage({ error: err && err.message ? err.message : String(err) });
	}
	if (Atomics.add(ctl, DONE, 1) + 1 === helpers) Atomics.notify(ctl, DONE);
}
