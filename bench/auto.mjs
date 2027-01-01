// One thread against { threads: 'auto' }, in the native engine, for short to
// long arrays:
//     npm run bench:auto
//     npm run bench:auto -- --n=100000,10000000
//     npm run bench:auto -- --engine=wasm      (the same for the worker threads)
// Two ways of calling:
//   in a loop      call after call, so the helper threads are still awake
//   after a pause  2 ms between calls, so they have to be woken every time
// The two settings take turns, so a slow spell on the machine hits both. Times
// are medians, in microseconds per call. gain = one thread / auto: below 1,
// auto was slower. Where auto itself uses one thread, the two do the same work,
// and the distance from 1 shows how noisy the machine is.

import kazu from '../src/index.js';
import { cpus } from 'node:os';
import { random } from './harness.mjs';

const argument = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const engine = argument('engine') ?? (kazu.engine.native ? 'native' : 'wasm');
const lengths = (argument('n') ?? '1000,3000,10000,30000,100000,1000000').split(',').map(Number);
const WARM_UP_MS = 400; // long enough for a CPU that was nearly idle to reach full speed again
const ROUNDS = 15;
const ROUND_MS = 4;
const PAUSED_CALLS = 25;

const D1 = '(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))';
const formulas = {
	d1: D1,
	'call price': `d1 = ${D1}; d2 = d1 - v * sqrt(T); S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)`,
	'x * y + x': 'x * y + x',
	clip: 'min(max(x, -1), 1)',
	'sum(x)': 'sum(x)',
	softmax: 'e = exp(x - amax(x)); e / sum(e)',
	'z-score': 'm = mean(x); (x - m) / sqrt(mean((x - m) ** 2))',
};
const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const pause = () => Atomics.wait(sleeper, 0, 0, 2);

await kazu.threads.ready();
console.log(`kazu.js threads, engine '${engine}' | node ${process.version} | ${process.platform} | ${cpus()[0].model.trim()} | up to ${kazu.threads.max} threads`);
console.log('microseconds per call; gain = one thread / auto\n');
const gains = [];
for (const n of lengths) {
	const rand = random(42);
	const array = (from, to) => kazu.shared(n).map(() => from + (to - from) * rand());
	const scope = { S: array(50, 150), K: array(50, 150), T: array(0.05, 2.05), r: 0.03, v: 0.2, x: array(-3, 3), y: array(0.1, 5) };
	const rows = {};
	for (const [name, formula] of Object.entries(formulas)) {
		const run = kazu.compile(formula, { engine });
		const out = typeof run(scope) === 'number' ? undefined : kazu.shared(n);
		const settings = [1, 'auto'];
		const row = {};
		const used = [];
		const measure = (label, times) => {
			const [one, auto] = times.map(median);
			row[`${label}: one`] = one.toFixed(1);
			row[`${label}: auto`] = auto.toFixed(1);
			row[`${label}: gain`] = (one / auto).toFixed(2);
			row[`${label}: threads`] = median(used.splice(0));
			gains.push({ n, name, label, gain: one / auto, threads: row[`${label}: threads`] });
		};

		const call = (threads) => run(scope, out, { threads });
		const start = performance.now();
		let count = 0;
		while (performance.now() - start < WARM_UP_MS || count < 3) { settings.forEach(call); count++; } // warm up
		const repeats = Math.max(1, Math.round(2 * ROUND_MS * count / (performance.now() - start)));
		let times = [[], []];
		for (let round = 0; round < ROUNDS; round++) {
			for (const i of round % 2 ? [1, 0] : [0, 1]) {
				const t = performance.now();
				for (let k = 0; k < repeats; k++) call(settings[i]);
				times[i].push((performance.now() - t) / repeats * 1e3);
				if (i === 1) used.push(kazu.threads.last);
			}
		}
		measure('loop', times);

		times = [[], []];
		for (let round = 0; round < PAUSED_CALLS; round++) {
			for (const i of round % 2 ? [1, 0] : [0, 1]) {
				pause();
				const t = performance.now();
				call(settings[i]);
				times[i].push((performance.now() - t) * 1e3);
				if (i === 1) used.push(kazu.threads.last);
			}
		}
		measure('paused', times);
		rows[name] = row;
	}
	console.log(`n = ${n.toLocaleString('en-US')}`);
	console.table(rows);
}
const slower = gains.filter((g) => g.gain < 0.95 && g.threads > 1);
console.log(slower.length ? 'auto used more threads and was more than 5% slower:' : 'auto was never more than 5% slower where it used more threads.');
for (const g of slower) console.log(`  ${g.name}, n = ${g.n}, ${g.label}: gain ${g.gain.toFixed(2)} with ${g.threads} threads`);
