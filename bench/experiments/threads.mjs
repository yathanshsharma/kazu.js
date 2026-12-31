// Prototype: how much do worker threads speed up kazu formulas?
//
//   npm run bench:threads              print results
//   npm run bench:threads -- --save    also save bench/results/threads-<os>-node<major>.txt
//
// Each pool splits the array into equal slices, one per worker. Inputs and
// output are SharedArrayBuffers, so workers read and write them in place.
// Dispatch uses Atomics (no message passing per call). Every pool's result
// is checked bit for bit against the single-threaded kazu result.
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import { Console } from 'node:console';
import { Writable } from 'node:stream';
import { writeFileSync, mkdirSync } from 'node:fs';
import { compile } from '../../src/index.js';
import { makeInputs } from '../inputs.mjs';

const SIZES = [10_000, 100_000, 1_000_000, 10_000_000];
const CORES = availableParallelism();
const THREADS = [...new Set([2, 4, 8, 12, 16, CORES].filter((t) => t <= CORES))].sort((a, b) => a - b);
const FORMULAS = {
	d1: '(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))',
	call: 'd1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)); d2 = d1 - v * sqrt(T); S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)',
};

const SAVE = process.argv.includes('--save');
let saved = '';
const fileConsole = new Console({ stdout: new Writable({ write(c, _e, cb) { saved += c; cb(); } }), colorMode: false });
const log = (...a) => { console.log(...a); if (SAVE) fileConsole.log(...a); };
const table = (rows) => { console.table(rows); if (SAVE) fileConsole.table(rows); };

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
function timeIt(call) {
	for (let i = 0; i < 5; i++) call();
	const t0 = performance.now(); call(); const one = performance.now() - t0;
	const reps = Math.max(1, Math.round(40 / Math.max(one, 0.001)));
	const per = [];
	for (let b = 0; b < 9; b++) {
		const s = performance.now();
		for (let i = 0; i < reps; i++) call();
		per.push((performance.now() - s) / reps);
	}
	return median(per);
}
const fmt = (ms) => (ms < 1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(2)} ms`);

function sharedCopy(arr) {
	const sab = new SharedArrayBuffer(arr.byteLength);
	new Float64Array(sab).set(arr);
	return sab;
}

async function makePool(formula, sharedInputs, scalars, outSab, n, workers) {
	const control = new SharedArrayBuffer(12);
	const ctl = new Int32Array(control);
	const t0 = performance.now();
	const pool = [];
	await Promise.all(Array.from({ length: workers }, (_, index) => new Promise((resolve, reject) => {
		const w = new Worker(new URL('./threads-worker.mjs', import.meta.url), {
			workerData: { formula, inputs: sharedInputs, scalars, out: outSab, control, index, workers, n },
		});
		w.once('message', resolve);
		w.once('error', reject);
		pool.push(w);
	})));
	const startupMs = performance.now() - t0;
	return {
		startupMs,
		run() {
			Atomics.store(ctl, 1, 0);
			Atomics.add(ctl, 0, 1);
			Atomics.notify(ctl, 0);
			let done;
			while ((done = Atomics.load(ctl, 1)) < workers) Atomics.wait(ctl, 1, done);
		},
		async close() {
			Atomics.store(ctl, 2, 1);
			Atomics.add(ctl, 0, 1);
			Atomics.notify(ctl, 0);
			await Promise.all(pool.map((w) => w.terminate()));
		},
	};
}

log(`kazu.js worker-threads prototype | node ${process.version} | ${process.platform} | ${CORES} hardware threads | ${new Date().toISOString()}`);
log('Times are per call; speedup is against single-threaded kazu on the same inputs. Results are checked bit for bit.\n');

for (const [name, formula] of Object.entries(FORMULAS)) {
	log(`=== ${name}: ${formula}`);
	const single = compile(formula);
	for (const n of SIZES) {
		const { S, K, T, r, v } = makeInputs(n);
		const scalars = { r, v };
		const ref = new Float64Array(n);
		const base = timeIt(() => single({ S, K, T, r, v }, ref));

		const sharedInputs = { S: sharedCopy(S), K: sharedCopy(K), T: sharedCopy(T) };
		const views = { S: new Float64Array(sharedInputs.S), K: new Float64Array(sharedInputs.K), T: new Float64Array(sharedInputs.T) };
		const outSab = new SharedArrayBuffer(8 * n);
		const out = new Float64Array(outSab);

		const rows = [{ threads: 1, 'time/call': fmt(base), speedup: '1.00×', 'pool startup': '-' }];
		let best = null;
		for (const workers of THREADS) {
			const pool = await makePool(formula, sharedInputs, scalars, outSab, n, workers);
			out.fill(0);
			pool.run();
			for (let i = 0; i < n; i++) {
				if (!Object.is(out[i], ref[i])) throw new Error(`${name}, n=${n}, ${workers} threads: differs at ${i}`);
			}
			const ms = timeIt(() => pool.run());
			rows.push({ threads: workers, 'time/call': fmt(ms), speedup: `${(base / ms).toFixed(2)}×`, 'pool startup': fmt(pool.startupMs) });
			// keep only the fastest pool open, for the copy-in measurement below
			if (!best || ms < best.ms) {
				if (best) await best.pool.close();
				best = { ms, workers, pool };
			} else {
				await pool.close();
			}
		}
		// Cost when the caller's arrays are ordinary (not shared): copy S, K, T in first.
		const withCopy = timeIt(() => { views.S.set(S); views.K.set(K); views.T.set(T); best.pool.run(); });
		rows.push({ threads: `${best.workers} + copy-in`, 'time/call': fmt(withCopy), speedup: `${(base / withCopy).toFixed(2)}×`, 'pool startup': '-' });
		await best.pool.close();
		log(`n = ${n.toLocaleString('en-US')}`);
		table(rows);
	}
}

if (SAVE) {
	const dir = new URL('../results/', import.meta.url);
	mkdirSync(dir, { recursive: true });
	const file = `threads-${process.platform}-node${process.versions.node.split('.')[0]}.txt`;
	writeFileSync(new URL(file, dir), saved, 'utf8');
	console.log(`Saved bench/results/${file}`);
}
