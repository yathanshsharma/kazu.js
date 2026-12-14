// Named intermediate values ("steps"): name = expression; ... result
import { test } from 'node:test';
import assert from 'node:assert/strict';
import kazu, { compile } from '../src/index.js';
import { parse } from '../src/parse.js';
import { buildKernel, collectNames } from '../src/codegen.js';

const f = (xs) => Float64Array.from(xs);

test('a step is computed and reused', () => {
	const r = kazu.eval('d = a - b; d * d', { a: f([5, 1]), b: f([2, 4]) });
	assert.deepEqual([...r], [9, 9]);
});

test('steps can use earlier steps, across lines, with an optional final ;', () => {
	const formula = `
		x = a + 1;
		y = x * x;
		z = y - x;
		z / 2;
	`;
	assert.deepEqual([...kazu.eval(formula, { a: f([1, 2]) })], [1, 3]);
});

test('Black-Scholes with steps is bit-identical to the one-expression version', () => {
	const S = f([80, 100, 120, 51.45]), K = f([100, 100, 100, 148.3]), T = f([0.25, 1, 2, 0.12]);
	const scope = { S, K, T, r: 0.03, v: 0.25 };
	const D1 = '((log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)))';
	const inline = kazu.eval(`S * ncdf(${D1}) - K * exp(-r * T) * ncdf((${D1} - v * sqrt(T)))`, scope);
	const steps = kazu.eval(`
		d1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T));
		d2 = d1 - v * sqrt(T);
		S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)
	`, scope);
	assert.deepEqual([...steps], [...inline]);
});

test('steps that use only plain numbers are computed before the loop', () => {
	const program = parse('c = r + 0.5 * v * v; c * T');
	const names = collectNames(program);
	const src = buildKernel(program, names, names.map((n) => n === 'T')).toString();
	assert.ok(src.indexOf('const s0') < src.indexOf('for ('), src);
	assert.deepEqual([...kazu.eval('c = r * 2; c * T', { r: 3, T: f([1, 2]) })], [6, 12]);
});

test('the same formula works for every array/scalar pattern', () => {
	const g = compile('d = a - b; d * d');
	assert.deepEqual([...g({ a: f([5, 1]), b: 2 })], [9, 1]);
	assert.deepEqual([...g({ a: 5, b: f([2, 4]) })], [9, 1]);
	assert.deepEqual([...g({ a: f([5, 1]), b: f([2, 4]) })], [9, 9]);
});

test('step names never reach the generated code', () => {
	// names that match generated identifiers or object built-ins
	const r = kazu.eval('out = a + 1; n = out * 2; i = n; s0 = i; v0 = s0; constructor = v0; __proto__ = constructor; __proto__', { a: f([1, 2]) });
	assert.deepEqual([...r], [4, 6]);
	// function names can be step names; calls still mean the function
	assert.deepEqual([...kazu.eval('exp = a; exp(exp - exp)', { a: f([3]) })], [1]);
});

test('missing ; between steps is a clear error', () => {
	assert.throws(() => kazu.eval('d = a - b\n d * d', { a: f([1]), b: f([1]) }), /missing ';' after the step 'd'/);
	assert.throws(() => kazu.eval('d1 = a; d2 = d1 * 2 d2', { a: f([1]) }), /missing ';' after the step 'd2'/);
});

test('a formula must end with its result', () => {
	assert.throws(() => kazu.eval('d = a - b', { a: f([1]), b: f([1]) }), /ends with the step 'd'/);
	assert.throws(() => kazu.eval('d = a - b;', { a: f([1]), b: f([1]) }), /ends after a step/);
	assert.throws(() => kazu.eval('a + b; d = a', { a: f([1]), b: f([1]) }), /comes after the result/);
	assert.throws(() => kazu.eval('   ', { a: f([1]) }), /empty/);
});

test('each name is defined once, and only used after it is defined', () => {
	assert.throws(() => kazu.eval('d = a; d = a * 2; d', { a: f([1]) }), /defined twice/);
	assert.throws(() => kazu.eval('x = y * 2; y = a; x', { a: f([1]) }), /'y' is used at position \d+ before it is defined/);
	assert.throws(() => kazu.eval('d = d + 1; d', { d: f([1]) }), /uses itself/);
});

test('a step name cannot also be passed in as a variable', () => {
	assert.throws(() => kazu.eval('d = a * 2; d', { a: f([1]), d: f([5]) }), /'d' is a step in the formula and also a variable passed in/);
});

test('stray symbols give positions', () => {
	assert.throws(() => kazu.eval('d = = a; d', { a: f([1]) }), /unexpected '=' at position 4/);
	assert.throws(() => kazu.eval('d = a;; d', { a: f([1]) }), /unexpected ';' at position 6/);
	assert.throws(() => kazu.eval('a b', { a: f([1]), b: f([1]) }), /missing an operator or ';'/);
});

test('steps are cached like any formula', () => {
	kazu.cache.clear();
	for (let i = 0; i < 3; i++) kazu.eval('d = a - 1; d * d', { a: f([3]) });
	assert.equal(kazu.cache.size, 1);
});
