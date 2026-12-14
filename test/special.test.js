import { test } from 'node:test';
import assert from 'node:assert/strict';
import kazu from '../src/index.js';
import { erf, erfc } from '../src/special/erf.js';
import { ncdf } from '../src/special/ncdf.js';

const f = (xs) => Float64Array.from(xs);
const close = (a, b, rtol = 1e-15) => assert.ok(Math.abs(a - b) <= rtol * Math.abs(b), `${a} vs ${b}`);

test('erf and erfc: known values', () => {
	close(erf(1), 0.8427007929497149);
	close(erfc(1), 0.15729920705028513);
	close(erf(0.5), 0.5204998778130465);
	close(erfc(3), 2.209049699858544e-5, 1e-14);
});

test('erf and erfc: special values', () => {
	assert.equal(erf(0), 0);
	assert.ok(Object.is(erf(-0), -0));
	assert.equal(erf(Infinity), 1);
	assert.equal(erf(-Infinity), -1);
	assert.equal(erfc(0), 1);
	assert.equal(erfc(Infinity), 0);
	assert.equal(erfc(-Infinity), 2);
	assert.equal(erfc(30), 0); // underflows, like C
	assert.ok(Number.isNaN(erf(NaN)));
	assert.ok(Number.isNaN(erfc(NaN)));
});

test('erf is odd and erf + erfc = 1 across every branch', () => {
	// points inside each fdlibm interval: [0, 0.84375), [0.84375, 1.25), [1.25, 2.857), [2.857, 6), [6, 28)
	for (const x of [1e-310, 1e-20, 0.1, 0.5, 0.84375, 1, 1.24, 1.25, 2, 2.857, 3, 5.9, 6, 10]) {
		assert.ok(Object.is(erf(-x), -erf(x)), `erf odd at ${x}`);
		close(erf(x) + erfc(x), 1, 2e-16);
	}
});

test('ncdf: known values, symmetry and tails', () => {
	assert.equal(ncdf(0), 0.5);
	close(ncdf(1.96), 0.9750021048517795);
	close(ncdf(-1.96), 0.024997895148220435, 1e-14);
	assert.equal(ncdf(Infinity), 1);
	assert.equal(ncdf(-Infinity), 0);
	assert.ok(Number.isNaN(ncdf(NaN)));
	for (const x of [0.1, 0.7, 1, 2.5, 5]) close(ncdf(x) + ncdf(-x), 1, 4e-16);
	// the left tail keeps relative precision instead of rounding to 0
	const t = ncdf(-30);
	assert.ok(t > 4.9e-198 && t < 4.92e-198, String(t));
	assert.ok(ncdf(-38) > 0);
});

test('ncdf is non-decreasing', () => {
	let prev = 0;
	for (let x = -40; x <= 40; x += 0.01) {
		const y = ncdf(x);
		assert.ok(y >= prev, `ncdf dropped at ${x}`);
		prev = y;
	}
});

test('erf, erfc and ncdf work inside formulas', () => {
	const x = f([-2, -0.5, 0, 0.5, 2]);
	assert.deepEqual([...kazu.eval('erf(x)', { x })], [...x].map(erf));
	assert.deepEqual([...kazu.eval('erfc(x)', { x })], [...x].map(erfc));
	assert.deepEqual([...kazu.eval('ncdf(x)', { x })], [...x].map(ncdf));
	assert.deepEqual([...kazu.eval('ncdf(x * 2) + erf(1)', { x })], [...x].map((v) => ncdf(v * 2) + erf(1)));
});

test('Black-Scholes prices satisfy put-call parity', () => {
	const S = f([80, 100, 120, 100]), K = f([100, 100, 100, 150]), T = f([0.25, 1, 2, 0.5]);
	const scope = { S, K, T, r: 0.03, v: 0.25 };
	const d1 = '((log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)))';
	const d2 = `(${d1} - v * sqrt(T))`;
	const call = kazu.eval(`S * ncdf(${d1}) - K * exp(-r * T) * ncdf(${d2})`, scope);
	const put = kazu.eval(`K * exp(-r * T) * ncdf(-${d2}) - S * ncdf(-${d1})`, scope);
	const parity = kazu.eval('S - K * exp(-r * T)', scope);
	for (let i = 0; i < S.length; i++) {
		assert.ok(Math.abs(call[i] - put[i] - parity[i]) < 1e-12, `parity at ${i}`);
		assert.ok(call[i] >= 0 && put[i] >= 0);
	}
});

test('the unknown-function message lists the new functions', () => {
	assert.throws(() => kazu.eval('gamma(x)', { x: f([1]) }), /available: sqrt, exp, log, erf, erfc, ncdf/);
});
