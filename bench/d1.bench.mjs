// Black-Scholes d1: arithmetic plus log and sqrt.
import kazu, { compile } from '../src/index.js';
import { runBenchmark, map1, map2 } from './harness.mjs';
import { makeInputs, sharedInputs, sharedOut } from './inputs.mjs';

await kazu.threads.ready(); // start the worker threads before timing

const formula = '(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))';
const compiled = compile(formula, { threads: 1 });
const threaded = compile(formula); // threads: 'auto'
const maxed = compile(formula, { threads: kazu.threads.max }); // every hardware thread, whatever the size

function handwritten({ S, K, T, r, v }, out) {
	const c = r + 0.5 * v * v;
	for (let i = 0; i < out.length; i++) {
		out[i] = (Math.log(S[i] / K[i]) + c * T[i]) / (v * Math.sqrt(T[i]));
	}
	return out;
}

// One full-size temporary per step (math.js / tf.js style).
function naive({ S, K, T, r, v }) {
	const t1 = map2(S, K, (x, y) => x / y);
	const t2 = map1(t1, Math.log);
	const t3 = map1(T, (x) => x * (r + 0.5 * v * v));
	const t4 = map2(t2, t3, (x, y) => x + y);
	const t5 = map1(T, Math.sqrt);
	const t6 = map1(t5, (x) => x * v);
	return map2(t4, t6, (x, y) => x / y);
}

runBenchmark({
	name: 'd1',
	formula,
	makeInputs,
	contenders: [
		['handwritten loop', handwritten, true],
		['kazu compiled + out', (s, out) => compiled(s, out), true],
		['kazu.eval', (s) => kazu.eval(formula, s, { threads: 1 }), false],
		['kazu, auto threads', (s, out) => threaded(s, out), true],
		['kazu, auto threads, shared', (s, out) => threaded(sharedInputs(s), sharedOut(out)), true],
		['kazu, max threads', (s, out) => maxed(s, out), true],
		['kazu, max threads, shared', (s, out) => maxed(sharedInputs(s), sharedOut(out)), true],
		['naive chain', naive, false],
	],
});
