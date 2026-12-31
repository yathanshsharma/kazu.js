// Inputs shared by the Black-Scholes benchmarks: S, K, T arrays; r, v scalars.
import { random } from './harness.mjs';

import { shared } from '../src/index.js';

// The same inputs, copied into shared memory (kazu.shared), built once per input object.
const sharedCopies = new WeakMap();
export function sharedInputs(scope) {
	let s = sharedCopies.get(scope);
	if (!s) {
		s = { ...scope, S: shared(scope.S), K: shared(scope.K), T: shared(scope.T) };
		sharedCopies.set(scope, s);
	}
	return s;
}

// A shared-memory stand-in for an output buffer, built once per buffer.
const sharedOuts = new WeakMap();
export function sharedOut(out) {
	let s = sharedOuts.get(out);
	if (!s) {
		s = shared(out.length);
		sharedOuts.set(out, s);
	}
	return s;
}

export function makeInputs(n) {
	const rand = random(42);
	const S = new Float64Array(n), K = new Float64Array(n), T = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		S[i] = 50 + 100 * rand();
		K[i] = 50 + 100 * rand();
		T[i] = 0.05 + 2 * rand();
	}
	return { S, K, T, r: 0.03, v: 0.2 };
}
