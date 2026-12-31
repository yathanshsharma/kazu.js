// Formula language v1: comparisons, logic, **, abs, pow, min, max, where.
// Semantics follow NumPy: comparisons give 1 or 0 and are false with NaN
// (except !=); logic and where treat any nonzero value, NaN included, as true.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import kazu from '../src/index.js';

const f = (xs) => Float64Array.from(xs);
// Evaluate on one element with each engine available; both must agree exactly.
function one(formula, scope) {
	const arrays = Object.fromEntries(Object.entries(scope).map(([k, v]) => [k, f([v])]));
	const js = kazu.eval(formula, arrays, { threads: 1, engine: 'js' })[0];
	if (kazu.engine.wasm) {
		const wasm = kazu.eval(formula, arrays, { threads: 1, engine: 'wasm' })[0];
		assert.ok(Object.is(js, wasm), `${formula} with ${JSON.stringify(scope)}: js ${js}, wasm ${wasm}`);
	}
	return js;
}

test('comparisons give 1 or 0', () => {
	assert.equal(one('a < b', { a: 1, b: 2 }), 1);
	assert.equal(one('a > b', { a: 1, b: 2 }), 0);
	assert.equal(one('a <= b', { a: 2, b: 2 }), 1);
	assert.equal(one('a >= b', { a: 1, b: 2 }), 0);
	assert.equal(one('a == b', { a: 2, b: 2 }), 1);
	assert.equal(one('a != b', { a: 2, b: 2 }), 0);
	assert.ok(Object.is(one('(a > 0) * a', { a: -3 }), -0), '0 * -3 is -0, as in NumPy');
	assert.equal(one('(a > 0) * a', { a: 3 }), 3);
	assert.equal(one('a == b', { a: 0, b: -0 }), 1, '0 and -0 are equal');
});

test('NaN follows NumPy: comparisons false except !=, logic and where treat it as true', () => {
	for (const op of ['<', '>', '<=', '>=', '==']) assert.equal(one(`a ${op} b`, { a: NaN, b: 1 }), 0, op);
	assert.equal(one('a != b', { a: NaN, b: NaN }), 1);
	assert.equal(one('a == a', { a: NaN }), 0);
	assert.equal(one('a && b', { a: NaN, b: 1 }), 1);
	assert.equal(one('a || b', { a: NaN, b: 0 }), 1);
	assert.equal(one('!a', { a: NaN }), 0);
	assert.equal(one('where(c, 1, 2)', { c: NaN }), 1);
	assert.equal(one('where(c, 1, 2)', { c: -0 }), 2, '-0 is false');
	assert.ok(Number.isNaN(one('where(c > 0, a, b)', { c: 1, a: NaN, b: 0 })), 'the chosen NaN passes through');
});

test('chained comparisons mean what they do in Python', () => {
	assert.equal(one('a < b < c', { a: 1, b: 2, c: 3 }), 1);
	assert.equal(one('a < b < c', { a: 1, b: 3, c: 2 }), 0);
	assert.equal(one('a < b < c', { a: 3, b: 2, c: 5 }), 0, 'not (a < b) < c');
	assert.equal(one('a < b == c', { a: 1, b: 2, c: 2 }), 1);
	assert.equal(one('a <= b <= c <= d', { a: 1, b: 1, c: 2, d: 2 }), 1);
});

test('&&, || and ! work on 1/0 and on any number', () => {
	assert.equal(one('a > 0 && b > 0', { a: 1, b: -1 }), 0);
	assert.equal(one('a > 0 || b > 0', { a: 1, b: -1 }), 1);
	assert.equal(one('a && b', { a: 2, b: -3 }), 1);
	assert.equal(one('a || b', { a: 0, b: -0 }), 0);
	assert.equal(one('!a', { a: 0 }), 1);
	assert.equal(one('!a', { a: -5 }), 0);
	assert.equal(one('!!a', { a: 7 }), 1);
	// precedence: comparisons bind tighter than &&, && tighter than ||
	assert.equal(one('a > 0 || b > 0 && c > 0', { a: 1, b: 0, c: 0 }), 1);
	assert.equal(one('(a > 0 || b > 0) && c > 0', { a: 1, b: 0, c: 0 }), 0);
	assert.equal(one('a + 1 > b * 2', { a: 2, b: 1 }), 1);
});

test('** follows Python: tighter than unary minus, grouped right to left', () => {
	assert.equal(one('-x**2', { x: 3 }), -9);
	assert.equal(one('(-x)**2', { x: 3 }), 9);
	assert.equal(one('2**3**2 + x', { x: 0 }), 512);
	assert.equal(one('x**-1', { x: 4 }), 0.25);
	assert.equal(one('2 * x**2 + 1', { x: 3 }), 19);
	assert.equal(one('x**0.5', { x: 9 }), 3);
	assert.equal(one('pow(x, 3)', { x: 2 }), 8);
	assert.equal(one('x**2', { x: 1e200 }), Infinity);
	assert.ok(Number.isNaN(one('x**0.5', { x: -4 })));
	assert.equal(one('x**0', { x: NaN }), 1, 'like Math.pow and NumPy');
	assert.equal(one('ncdf(x)**2', { x: 0 }), 0.25);
});

test('abs, min and max follow Math: NaN wins, and -0 is below +0', () => {
	assert.equal(one('abs(x)', { x: -2.5 }), 2.5);
	assert.ok(Object.is(one('abs(x)', { x: -0 }), 0));
	assert.equal(one('min(a, b)', { a: 2, b: -1 }), -1);
	assert.equal(one('max(a, b, c)', { a: 2, b: -1, c: 7 }), 7);
	assert.ok(Object.is(one('min(a, b)', { a: 0, b: -0 }), -0));
	assert.ok(Object.is(one('max(a, b)', { a: -0, b: 0 }), 0));
	assert.ok(Number.isNaN(one('min(a, b)', { a: NaN, b: 1 })));
	assert.ok(Number.isNaN(one('max(a, b, c)', { a: 1, b: 2, c: NaN })));
	assert.equal(one('min(a, 0) + max(a, 0)', { a: -3 }), -3);
});

test('where picks per element, with arrays and numbers', () => {
	const x = f([-2, -1, 0, 1, 2]);
	assert.deepEqual([...kazu.eval('where(x > 0, x, -x)', { x })], [2, 1, -0, 1, 2]); // -0 is -x at 0
	assert.deepEqual([...kazu.eval('where(x < 0, 0, x * 10)', { x })], [0, 0, 0, 10, 20]);
	assert.deepEqual([...kazu.eval('where(c, x, 5)', { x, c: 0 })], [5, 5, 5, 5, 5]);
	assert.deepEqual([...kazu.eval('m = x >= 0 && x < 2; where(m, 1, 0) + m', { x })], [0, 0, 2, 2, 0]);
});

test('variables may be named like functions', () => {
	assert.equal(one('min + max * where', { min: 1, max: 2, where: 3 }), 7);
});

test('errors say what to write instead', () => {
	const x = f([1]);
	assert.throws(() => kazu.eval('a = b', { a: x, b: x }), /to compare, use '=='/);
	assert.throws(() => kazu.eval('d = a = b; d', { a: x, b: x }), /to compare, use '=='/);
	assert.throws(() => kazu.eval('a & b', { a: x, b: x }), /use '&&'/);
	assert.throws(() => kazu.eval('a | b', { a: x, b: x }), /use '\|\|'/);
	assert.throws(() => kazu.eval('a ^ 2', { a: x }), /use '\*\*'/);
	assert.throws(() => kazu.eval('pow(a)', { a: x }), /pow\(\) at position 0 takes 2 arguments, got 1/);
	assert.throws(() => kazu.eval('min(a)', { a: x }), /min\(\) at position 0 takes at least 2 arguments, got 1/);
	assert.throws(() => kazu.eval('where(a, a)', { a: x }), /takes 3 arguments, got 2/);
	assert.throws(() => kazu.eval('sqrt(a, a)', { a: x }), /takes 1 argument, got 2/);
	assert.throws(() => kazu.eval('a ** ', { a: x }), SyntaxError);
	assert.throws(() => kazu.eval('a < ', { a: x }), SyntaxError);
	assert.throws(() => kazu.eval('min(a,)', { a: x }), SyntaxError);
});
