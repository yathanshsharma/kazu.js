// kazu's engines against each other, one thread, for each function and a few
// whole formulas:
//     npm run bench:engines                    (100,000 elements)
//     npm run bench:engines -- --n=1000000
//     npm run bench:engines -- --only=formulas
//     npm run bench:engines -- --only=functions
// The engines take turns, so a slow spell on the machine hits all of them.
// Times are medians. An engine that isn't available here is left out.

import kazu from '../src/index.js';
import { cpus } from 'node:os';
import { random } from './harness.mjs';

const argument = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const n = Number(argument('n') ?? 100_000);
const only = argument('only');
const ROUNDS = 11;
const ROUND_MS = 8;

const rand = random(42);
const array = (from, to) => Float64Array.from({ length: n }, () => from + (to - from) * rand());
const scope = {
	S: array(50, 150), K: array(50, 150), T: array(0.05, 2.05), r: 0.03, v: 0.2, // Black-Scholes
	x: array(-3, 3), y: array(0.1, 5),
};
const D1 = '(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))';
const groups = {
	formulas: {
		d1: D1,
		'call price': `d1 = ${D1}; d2 = d1 - v * sqrt(T); S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)`,
		'sum(x)': 'sum(x)',
		softmax: 'e = exp(x - amax(x)); e / sum(e)',
		'z-score': 'm = mean(x); (x - m) / sqrt(mean((x - m) ** 2))',
		'dot product': 'sum(x * y)',
		'x * y + x': 'x * y + x',
		clip: 'min(max(x, -1), 1)',
	},
	functions: Object.fromEntries([
		'x + y', 'x / y', 'x < y', 'min(x, y)', 'where(x, y, 1)', 'abs(x)',
		'sqrt(y)', 'exp(x)', 'log(y)', 'erf(x)', 'erfc(x)', 'ncdf(x)', 'amax(x)',
	].map((f) => [f, f])),
};
const engines = ['js', 'wasm', 'native'].filter((name) => name === 'js' || kazu.engine[name]);

console.log(`kazu.js engines | node ${process.version} | ${process.platform} | ${cpus()[0].model.trim()} | n = ${n.toLocaleString('en-US')} | one thread`);
console.log(`nanoseconds per element${engines.includes('native') ? '; gain = WebAssembly time / native time' : ' (no native add-on here)'}\n`);
for (const [group, formulas] of Object.entries(groups)) {
	if (only && only !== group) continue;
	const rows = {};
	for (const [name, formula] of Object.entries(formulas)) {
		const run = kazu.compile(formula, { threads: 1 });
		const out = typeof run(scope) === 'number' ? undefined : new Float64Array(n);
		const calls = engines.map((engine) => () => run(scope, out, { engine }));
		const repeats = calls.map((call) => {
			const start = performance.now();
			let count = 0;
			while (performance.now() - start < 60 || count < 3) { call(); count++; } // warm up
			const t = performance.now();
			call(); call();
			return Math.max(1, Math.round(ROUND_MS / Math.max((performance.now() - t) / 2, 1e-4)));
		});
		const times = calls.map(() => []);
		for (let round = 0; round < ROUNDS; round++) {
			calls.forEach((call, i) => {
				const t = performance.now();
				for (let k = 0; k < repeats[i]; k++) call();
				times[i].push((performance.now() - t) / repeats[i] * 1e6 / n);
			});
		}
		const median = times.map((list) => list.sort((a, b) => a - b)[ROUNDS >> 1]);
		rows[name] = Object.fromEntries(engines.map((engine, i) => [engine, median[i].toFixed(2)]));
		if (engines.length === 3) rows[name].gain = `${(median[1] / median[2]).toFixed(2)}×`;
		run(scope, out);
		rows[name]['auto picks'] = kazu.engine.last;
	}
	console.table(rows);
}
