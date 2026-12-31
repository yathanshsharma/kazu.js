// Reductions inside formulas: sum, mean, amin, amax.
// They follow NumPy (NaN propagates; empty sum 0, empty mean NaN, empty
// amin/amax an error) and Math.min/Math.max for signed zeros. Sums are
// compensated, and identical for every engine and thread count.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import kazu from '../src/index.js';
import { BLOCK } from '../src/plan.js';
import { CHUNK } from '../src/wasm/kernel.js';

const f = (xs) => Float64Array.from(xs);
const close = (a, b, tol = 1e-12) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} vs ${b}`);

test('sum, mean, amin and amax of an array give a number', () => {
	const x = f([3, -1, 4, 1, -5, 9]);
	assert.equal(kazu.eval('sum(x)', { x }), 11);
	assert.equal(kazu.eval('mean(x)', { x }), 11 / 6);
	assert.equal(kazu.eval('amin(x)', { x }), -5);
	assert.equal(kazu.eval('amax(x)', { x }), 9);
	assert.equal(kazu.eval('sum(x * x)', { x }), 133);
	assert.equal(kazu.eval('amax(abs(x)) + 1', { x }), 10);
	assert.equal(typeof kazu.eval('sum(x)', { x }), 'number');
});

test('reductions inside element-wise formulas', () => {
	const x = f([1, 2, 3, 4]);
	assert.deepEqual([...kazu.eval('x - mean(x)', { x })], [-1.5, -0.5, 0.5, 1.5]);
	assert.deepEqual([...kazu.eval('x / sum(x)', { x })], [0.1, 0.2, 0.3, 0.4]);
	assert.deepEqual([...kazu.eval('(x - amin(x)) / (amax(x) - amin(x))', { x })], [0, 1 / 3, 2 / 3, 1]);
	const soft = kazu.eval('e = exp(x - amax(x)); e / sum(e)', { x });
	close(soft.reduce((a, b) => a + b, 0), 1);
	const z = kazu.eval('m = mean(x); v = mean((x - m) ** 2); (x - m) / sqrt(v)', { x });
	close(z[0], -1.5 / Math.sqrt(1.25));
	// nested: a reduction of an expression that uses another reduction
	close(kazu.eval('sum((x - mean(x)) ** 2)', { x }), 5);
});

test('NaN and infinities follow NumPy', () => {
	assert.ok(Number.isNaN(kazu.eval('sum(x)', { x: f([1, NaN, 2]) })));
	assert.ok(Number.isNaN(kazu.eval('amin(x)', { x: f([1, NaN, 2]) })));
	assert.ok(Number.isNaN(kazu.eval('amax(x)', { x: f([1, 2, NaN]) })));
	assert.equal(kazu.eval('sum(x)', { x: f([1, Infinity, 2]) }), Infinity);
	assert.ok(Number.isNaN(kazu.eval('sum(x)', { x: f([Infinity, -Infinity]) })));
	assert.equal(kazu.eval('amin(x)', { x: f([3, -Infinity]) }), -Infinity);
	assert.equal(kazu.eval('sum(x)', { x: f([1e308, 1e308]) }), Infinity, 'overflow');
});

test('signed zeros and empty arrays', () => {
	assert.ok(Object.is(kazu.eval('sum(x)', { x: f([-0, -0, -0]) }), -0));
	assert.ok(Object.is(kazu.eval('sum(x)', { x: f([0, -0]) }), 0));
	assert.ok(Object.is(kazu.eval('amin(x)', { x: f([0, -0]) }), -0));
	assert.ok(Object.is(kazu.eval('amax(x)', { x: f([-0, 0]) }), 0));
	const empty = new Float64Array(0);
	assert.ok(Object.is(kazu.eval('sum(x)', { x: empty }), 0));
	assert.ok(Number.isNaN(kazu.eval('mean(x)', { x: empty })));
	assert.throws(() => kazu.eval('amin(x)', { x: empty }), /amin\(\) of an empty array/);
	assert.throws(() => kazu.eval('amax(x)', { x: empty }), RangeError);
	assert.equal(kazu.eval('x - mean(x)', { x: empty }).length, 0);
});

test('sums are compensated: exact where a running sum fails', () => {
	assert.equal(kazu.eval('sum(x)', { x: f([1e16, 1, -1e16]) }), 1);
	assert.equal(kazu.eval('sum(x)', { x: f([1, 1e100, 1, -1e100]) }), 2);
	const x = new Float64Array(100000).fill(0.1);
	assert.equal(kazu.eval('sum(x)', { x }), 10000, 'the correctly rounded sum of 100,000 copies of 0.1 (a running sum gives 10000.0000000188)');
});

test('numbers in a reduction count once per element', () => {
	const x = f([1, 2, 3]);
	assert.equal(kazu.eval('sum(c) + 0 * sum(x)', { x, c: 2 }), 6, 'the array sets the length');
	assert.equal(kazu.eval('mean(c) + x * 0', { x, c: 2 })[0], 2);
	assert.equal(kazu.eval('sum(x * 0 + 1)', { x }), 3, 'a count');
});

test('a single-number result takes no out array, and steps can hold reductions', () => {
	const x = f([1, 2, 3]);
	assert.throws(() => kazu.eval('sum(x)', { x }, new Float64Array(3)), /single number/);
	assert.equal(kazu.eval('s = sum(x); m = s / 3; m * 2', { x }), 4);
	const call = kazu.compile('total = sum(w); w / total');
	assert.deepEqual([...call({ w: f([1, 3]) })], [0.25, 0.75]);
	assert.deepEqual([...call({ w: f([2, 2, 4]) })], [0.25, 0.25, 0.5]);
	assert.throws(() => kazu.eval('sum(x, x)', { x }), /takes 1 argument/);
	assert.equal(kazu.eval('sum + mean', { sum: x, mean: 1 })[2], 4, 'variables may still be called sum or mean');
});

test('engines and thread counts give identical reductions', { skip: kazu.engine.wasm ? false : 'WebAssembly SIMD is not available here' }, async () => {
	let seed = 4;
	const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
	const formulas = ['sum(x)', 'mean(x * y)', 'amin(x) + amax(y)', 'e = exp(x - amax(x)); e / sum(e)', 'm = mean(x); v = mean((x - m) ** 2); (x - m) / sqrt(v) + sum(y) / 1e3'];
	const lengths = [1, 2, 3, 7, BLOCK - 1, BLOCK, BLOCK + 1, CHUNK - 1, CHUNK + 1, 3 * BLOCK + 5, 2 * CHUNK + 3];
	const same = (a, b, label) => {
		if (typeof a === 'number') return assert.ok(Object.is(a, b), `${label}: ${a} vs ${b}`);
		for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) assert.fail(`${label}: element ${i}: ${a[i]} vs ${b[i]}`);
	};
	if (kazu.threads.supported) await kazu.threads.ready();
	for (const n of lengths) {
		const x = new Float64Array(n).map(() => (rnd() - 0.5) * 10 ** Math.round(rnd() * 8));
		const y = new Float64Array(n).map(() => rnd() * 4 - 1);
		if (n > 10) { x[3] = -0; y[5] = 1e-310; }
		for (const formula of formulas) {
			const g = kazu.compile(formula);
			const js = g({ x, y }, undefined, { threads: 1, engine: 'js' });
			same(js, g({ x, y }, undefined, { threads: 1, engine: 'wasm' }), `${formula}, n=${n}, wasm`);
			if (kazu.threads.supported) {
				same(js, g({ x, y }, undefined, { threads: 4, engine: 'js' }), `${formula}, n=${n}, 4 threads`);
				same(js, g({ x, y }, undefined, { threads: 4, engine: 'wasm' }), `${formula}, n=${n}, 4 threads wasm`);
			}
		}
	}
	if (kazu.threads.supported) await kazu.threads.close();
});
