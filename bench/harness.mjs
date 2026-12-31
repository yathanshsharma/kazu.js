// Shared benchmark harness: timing, allocation check, bit-for-bit check, report.
// Each *.bench.mjs file describes one formula and its contenders.

import { Console } from 'node:console';
import { Writable } from 'node:stream';
import { writeFileSync, mkdirSync } from 'node:fs';
import { threads, engine } from '../src/index.js';

export const SIZES = [1_000, 100_000, 10_000_000];
const BATCHES = 9;    // median of these
const TARGET_MS = 40; // rough time per batch

const SAVE = process.argv.includes('--save');
const gc = globalThis.gc ?? (() => {});
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

// Seeded uniform random numbers, so every run uses the same inputs.
export function random(seed = 42) {
	return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

// Allocate a fresh array per step, like libraries without fusion.
export const map1 = (a, f) => { const o = new Float64Array(a.length); for (let i = 0; i < a.length; i++) o[i] = f(a[i]); return o; };
export const map2 = (a, b, f) => { const o = new Float64Array(a.length); for (let i = 0; i < a.length; i++) o[i] = f(a[i], b[i]); return o; };

function timeIt(call) {
	for (let i = 0; i < 5; i++) call(); // warmup / JIT
	const t0 = performance.now(); call(); const one = performance.now() - t0;
	const reps = Math.max(1, Math.round(TARGET_MS / Math.max(one, 0.001)));
	const perCall = [];
	for (let b = 0; b < BATCHES; b++) {
		const s = performance.now();
		for (let i = 0; i < reps; i++) call();
		perCall.push((performance.now() - s) / reps);
	}
	return median(perCall);
}

// Bytes of new typed-array memory one call allocates (approximate).
function extraBytes(call) {
	gc(); gc();
	const before = process.memoryUsage().arrayBuffers;
	const keep = call();
	const after = process.memoryUsage().arrayBuffers;
	void keep;
	return after - before;
}

// contenders: [name, fn, reuseOut]; the first one is the baseline.
// fn(scope, out) when reuseOut, otherwise fn(scope) returning a new array.
export function runBenchmark({ name, formula, makeInputs, contenders }) {
	let saved = '';
	const fileConsole = new Console({ stdout: new Writable({ write(chunk, _enc, cb) { saved += chunk; cb(); } }), colorMode: false });
	const log = (...args) => { console.log(...args); if (SAVE) fileConsole.log(...args); };
	const table = (rows) => { console.table(rows); if (SAVE) fileConsole.table(rows); };

	log(`kazu.js ${name} benchmark | node ${process.version} | ${process.platform} | ${new Date().toISOString()}`);
	log(`formula: ${formula}\n`);

	for (const n of SIZES) {
		const scope = makeInputs(n);
		const calls = contenders.map(([label, fn, reuse]) => {
			const out = new Float64Array(n);
			return [label, reuse ? () => fn(scope, out) : () => fn(scope)];
		});

		// every contender must match the baseline bit for bit
		const ref = Float64Array.from(calls[0][1]());
		for (const [label, call] of calls) {
			const got = call();
			for (let i = 0; i < n; i++) {
				if (!Object.is(got[i], ref[i])) throw new Error(`${label} differs at n=${n}, i=${i}: ${got[i]} vs ${ref[i]}`);
			}
		}

		const rows = [];
		let base;
		for (const [label, call] of calls) {
			const ms = timeIt(call);
			const kazuRow = label.startsWith('kazu');
			const used = kazuRow ? String(threads.last) : '-'; // threads the last timed call used
			base ??= ms;
			rows.push({
				contender: label,
				'time/call': ms < 1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(2)} ms`,
				'M elem/s': (n / ms / 1000).toFixed(0),
				'vs loop': `${(ms / base).toFixed(2)}×`,
				'extra arrays': (extraBytes(call) / (8 * n)).toFixed(1),
				threads: used,
				engine: kazuRow ? engine.last : '-', // engine of the last timed call on this thread
			});
		}
		log(`n = ${n.toLocaleString('en-US')}`);
		table(rows);
		gc();
	}

	if (SAVE) {
		const dir = new URL('./results/', import.meta.url);
		mkdirSync(dir, { recursive: true });
		const file = `${name}-${process.platform}-node${process.versions.node.split('.')[0]}.txt`;
		writeFileSync(new URL(file, dir), saved, 'utf8');
		console.log(`Saved bench/results/${file}\n`);
	}
}
