// One worker in the prototype pool. It compiles the formula once, then waits
// for jobs. All arrays live in SharedArrayBuffers, so nothing is copied:
// each worker computes its own slice of the output in place.
import { workerData, parentPort } from 'node:worker_threads';
import { compile } from '../../src/index.js';

const { formula, inputs, scalars, out, control, index, workers, n } = workerData;
const ctl = new Int32Array(control); // [0] generation, [1] finished count, [2] stop flag
const run = compile(formula);

// This worker's slice, as views onto the shared memory (no copies).
const chunk = Math.ceil(n / workers);
const start = Math.min(n, index * chunk);
const end = Math.min(n, start + chunk);
const scope = { ...scalars };
for (const [name, sab] of Object.entries(inputs)) scope[name] = new Float64Array(sab).subarray(start, end);
const slice = new Float64Array(out).subarray(start, end);

parentPort.postMessage('ready');

let generation = 0;
for (;;) {
	Atomics.wait(ctl, 0, generation); // sleep until the main thread posts a new job
	generation = Atomics.load(ctl, 0);
	if (Atomics.load(ctl, 2) === 1) break;
	if (end > start) run(scope, slice);
	if (Atomics.add(ctl, 1, 1) + 1 === workers) Atomics.notify(ctl, 1); // last one done wakes the main thread
}
