// Black-Scholes call price: the full formula, with two normal CDFs.
// JavaScript has no built-in normal CDF, so the handwritten loop uses kazu's
// ncdf too. kazu's default engine runs this formula as WebAssembly SIMD, which
// is why it can beat the handwritten loop; the 'JS engine' row forces the
// JavaScript engine for comparison.
import kazu, { compile } from '../src/index.js';
import { ncdf } from '../src/special/ncdf.js';
import { runBenchmark, map1, map2 } from './harness.mjs';
import { makeInputs, sharedInputs, sharedOut } from './inputs.mjs';

await kazu.threads.ready(); // start the worker threads before timing

// Written with named steps, which is how users should write it...
const formula = 'd1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)); ' +
	'd2 = d1 - v * sqrt(T); ' +
	'S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)';
const compiled = compile(formula, { threads: 1 });
const threaded = compile(formula); // threads: 'auto'
const maxed = compile(formula, { threads: kazu.threads.max }); // every hardware thread, whatever the size

// ...and as one expression, with d1 written out twice (before steps existed).
const D1 = '((log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)))';
const inline = compile(`S * ncdf(${D1}) - K * exp(-r * T) * ncdf((${D1} - v * sqrt(T)))`, { threads: 1 });

function handwritten({ S, K, T, r, v }, out) {
	const c = r + 0.5 * v * v;
	for (let i = 0; i < out.length; i++) {
		const sq = v * Math.sqrt(T[i]);
		const d1 = (Math.log(S[i] / K[i]) + c * T[i]) / sq;
		const d2 = d1 - sq;
		out[i] = S[i] * ncdf(d1) - K[i] * Math.exp(-r * T[i]) * ncdf(d2);
	}
	return out;
}

// One full-size temporary per step.
function naive({ S, K, T, r, v }) {
	const c = r + 0.5 * v * v;
	const sq = map1(T, (t) => v * Math.sqrt(t));
	const lr = map1(map2(S, K, (s, k) => s / k), Math.log);
	const d1 = map2(map2(lr, map1(T, (t) => c * t), (a, b) => a + b), sq, (a, b) => a / b);
	const d2 = map2(d1, sq, (a, b) => a - b);
	const left = map2(S, map1(d1, ncdf), (a, b) => a * b);
	const disc = map2(K, map1(T, (t) => Math.exp(-r * t)), (a, b) => a * b);
	const right = map2(disc, map1(d2, ncdf), (a, b) => a * b);
	return map2(left, right, (a, b) => a - b);
}

runBenchmark({
	name: 'call',
	formula,
	makeInputs,
	contenders: [
		['handwritten loop', handwritten, true],
		['kazu compiled + out', (s, out) => compiled(s, out), true],
		['kazu compiled, JS engine', (s, out) => compiled(s, out, { engine: 'js' }), true],
		['kazu, no steps', (s, out) => inline(s, out), true],
		['kazu.eval', (s) => kazu.eval(formula, s, { threads: 1 }), false],
		['kazu, auto threads', (s, out) => threaded(s, out), true],
		['kazu, auto threads, shared', (s, out) => threaded(sharedInputs(s), sharedOut(out)), true],
		['kazu, max threads', (s, out) => maxed(s, out), true],
		['kazu, max threads, shared', (s, out) => maxed(sharedInputs(s), sharedOut(out)), true],
		['naive chain', naive, false],
	],
});
