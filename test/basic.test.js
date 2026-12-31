import { test } from 'node:test';
import assert from 'node:assert/strict';
import kazu, { compile, cache } from '../src/index.js';

const f = (xs) => Float64Array.from(xs);

test('a * b + c, element by element', () => {
	const r = kazu.eval('a * b + c', { a: f([1, 2, 3]), b: f([4, 5, 6]), c: f([7, 8, 9]) });
	assert.deepEqual([...r], [11, 18, 27]);
});

test('operator precedence, parentheses and unary minus', () => {
	const r = kazu.eval('-(a + 2) * b / 4 - 1e1', { a: f([2]), b: f([8]) });
	assert.deepEqual([...r], [-(2 + 2) * 8 / 4 - 10]);
});

test('scalars broadcast against arrays', () => {
	assert.deepEqual([...kazu.eval('x * r', { x: f([1, 2]), r: 0.5 })], [0.5, 1]);
});

test('NaN propagates', () => {
	assert.ok(Number.isNaN(kazu.eval('a + 1', { a: f([NaN]) })[0]));
});

test('empty arrays give an empty result', () => {
	assert.equal(kazu.eval('a * 2', { a: f([]) }).length, 0);
});

test('compiled formula rebinds to new arrays and can write into out', () => {
	const g = compile('a - b');
	const out = new Float64Array(2);
	assert.equal(g({ a: f([5, 5]), b: f([1, 2]) }, out), out);
	assert.deepEqual([...out], [4, 3]);
	assert.deepEqual([...g({ a: f([1]), b: 1 })], [0]);
});

test('mismatched lengths throw instead of broadcasting', () => {
	assert.throws(() => kazu.eval('a + b', { a: f([1, 2]), b: f([1, 2, 3]) }), RangeError);
});

test('bad input is rejected', () => {
	assert.throws(() => kazu.eval('a +', { a: f([1]) }), SyntaxError);
	assert.throws(() => kazu.eval('a; process.exit()', { a: f([1]) }), SyntaxError);
	assert.throws(() => kazu.eval('a + b', { a: f([1]) }), ReferenceError);
	assert.throws(() => kazu.eval('a + 1', { a: [1, 2] }), TypeError);
	assert.throws(() => kazu.eval('2 + 3', {}), TypeError);
});

test('sqrt, exp and log run element by element', () => {
	const x = f([0.25, 1, 4]);
	assert.deepEqual([...kazu.eval('sqrt(x)', { x })], [0.5, 1, 2]);
	assert.deepEqual([...kazu.eval('exp(x)', { x })], [...x].map(Math.exp));
	assert.deepEqual([...kazu.eval('log(x)', { x })], [...x].map(Math.log));
});

test('functions fuse with operators, nest and accept scalars', () => {
	const S = f([100, 110]), K = f([105, 100]), T = f([0.5, 2]);
	const r = 0.03, v = 0.2;
	const d1 = kazu.eval('(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))', { S, K, T, r, v });
	const expected = [0, 1].map((i) => (Math.log(S[i] / K[i]) + (r + 0.5 * v * v) * T[i]) / (v * Math.sqrt(T[i])));
	assert.deepEqual([...d1], expected);
	assert.deepEqual([...kazu.eval('exp(log(x)) * sqrt(4)', { x: f([3]) })], [Math.exp(Math.log(3)) * 2]);
});

test('out-of-domain inputs follow NumPy: NaN and -Infinity, no throw', () => {
	assert.ok(Number.isNaN(kazu.eval('sqrt(x)', { x: f([-1]) })[0]));
	assert.ok(Number.isNaN(kazu.eval('log(x)', { x: f([-1]) })[0]));
	assert.equal(kazu.eval('log(x)', { x: f([0]) })[0], -Infinity);
});

test('function names stay usable as variables, unknown functions throw', () => {
	assert.deepEqual([...kazu.eval('exp + 1', { exp: f([1]) })], [2]);
	assert.deepEqual([...kazu.eval('exp(exp)', { exp: f([0]) })], [1]);
	assert.throws(() => kazu.eval('gamma(x)', { x: f([1]) }), /unknown function 'gamma'/);
	assert.throws(() => kazu.eval('constructor(x)', { x: f([1]) }), /unknown function/);
	assert.throws(() => kazu.eval('sqrt x', { x: f([1]) }), SyntaxError);
});

test('kazu.eval reuses the compiled formula for the same string', () => {
	cache.clear();
	const a = f([1, 2]), b = f([3, 4]);
	for (let i = 0; i < 5; i++) assert.deepEqual([...kazu.eval('a * b + 1', { a, b })], [4, 9]);
	assert.equal(cache.size, 1);
	kazu.eval('a * b - 1', { a, b });
	assert.equal(cache.size, 2);
});

test('a cached formula still handles each array/scalar pattern', () => {
	cache.clear();
	const a = f([1, 2]);
	assert.deepEqual([...kazu.eval('a * b', { a, b: 3 })], [3, 6]);
	assert.deepEqual([...kazu.eval('a * b', { a, b: f([10, 20]) })], [10, 40]);
	assert.deepEqual([...kazu.eval('a * b', { a: 2, b: f([5, 6]) })], [10, 12]);
	assert.deepEqual([...kazu.eval('a * b', { a, b: 3 })], [3, 6]);
	assert.equal(cache.size, 1);
});

test('cached results are bit-identical to compile()', () => {
	cache.clear();
	const S = f([100, 90]), K = f([105, 95]), T = f([0.5, 1.5]);
	const formula = '(log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T))';
	const scope = { S, K, T, r: 0.03, v: 0.2 };
	const expected = [...compile(formula)(scope)];
	kazu.eval(formula, scope);
	assert.deepEqual([...kazu.eval(formula, scope)], expected);
});

test('bad formulas are not cached', () => {
	cache.clear();
	assert.throws(() => kazu.eval('a +', { a: f([1]) }), SyntaxError);
	assert.throws(() => kazu.eval('gamma(a)', { a: f([1]) }), SyntaxError);
	assert.equal(cache.size, 0);
});

test('the cache stays within its limit and can be cleared', () => {
	cache.clear();
	const a = f([1]);
	for (let i = 0; i < cache.limit + 25; i++) kazu.eval(`a + ${i}`, { a });
	assert.equal(cache.size, cache.limit);
	assert.deepEqual([...kazu.eval('a + 3', { a })], [4]);
	cache.clear();
	assert.equal(cache.size, 0);
});

test('out may overlap an input at another position', () => {
	// As in NumPy, the result is the same as without the overlap.
	for (const engine of ['js', 'wasm', 'native'].filter((name) => name === 'js' || kazu.engine[name])) {
		for (const shift of [-3, -1, 1, 2]) {
			const buffer = Float64Array.from({ length: 1010 }, (_, i) => i);
			const x = buffer.subarray(4, 1004);
			const expected = kazu.eval('x * 2 + 1', { x }, { engine: 'js' });
			const out = buffer.subarray(4 + shift, 1004 + shift);
			assert.equal(kazu.eval('x * 2 + 1', { x }, out, { engine, threads: 2 }), out);
			assert.deepEqual([...out], [...expected], `${engine}, shifted by ${shift}`);
			assert.throws(() => kazu.eval('sum(x)', { x }, out, { engine }), TypeError);
		}
	}
});
