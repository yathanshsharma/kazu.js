// The WebAssembly engine must give bit-identical results to the JavaScript
// engine: on every fixture, around every branch point of exp, log, erf, erfc
// and ncdf, for special values, odd lengths, chunk edges, scalars and steps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import kazu from '../src/index.js';
import { CHUNK } from '../src/wasm/kernel.js';
import { VECTOR_FUNCTIONS } from '../src/wasm/math.js';
import { FUNCTIONS } from '../src/functions.js';
import { fdlibmExp, fdlibmLog } from '../src/special/explog.js';

const skip = kazu.engine.wasm ? false : 'WebAssembly SIMD is not available here';

function sameBits(a, b, label) {
	assert.equal(a.length, b.length, `${label}: length`);
	for (let i = 0; i < a.length; i++) {
		if (!Object.is(a[i], b[i])) assert.fail(`${label}: element ${i} differs: js ${a[i]}, wasm ${b[i]}`);
	}
}
function both(formula, scope, label = formula) {
	const f = kazu.compile(formula, { threads: 1 });
	const js = f(scope, undefined, { engine: 'js' });
	assert.equal(kazu.engine.last, 'js');
	const wasm = f(scope, undefined, { engine: 'wasm' });
	assert.equal(kazu.engine.last, 'wasm');
	sameBits(js, wasm, label);
}

// Doubles next to x, stepping by one ulp: x - k ulp ... x + k ulp.
const bits = new DataView(new ArrayBuffer(8));
function around(x, k = 64) {
	const out = [];
	bits.setFloat64(0, x);
	const base = bits.getBigInt64(0);
	for (let d = -k; d <= k; d++) {
		bits.setBigInt64(0, base + BigInt(d));
		out.push(bits.getFloat64(0));
	}
	return out;
}
function highWord(hi) {
	bits.setUint32(0, hi);
	bits.setUint32(4, 0);
	return bits.getFloat64(0);
}
const SPECIAL = [0, -0, 5e-324, -5e-324, 1e-310, -1e-310, 2.2250738585072014e-308, Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity, NaN];
function points(...groups) {
	const values = [...SPECIAL];
	for (const g of groups) for (const x of g) values.push(...around(x), ...around(-x));
	let seed = 12345;
	const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
	for (let i = 0; i < 20000; i++) values.push((rnd() - 0.5) * [1e-6, 3, 12, 80, 1600][i % 5]);
	return new Float64Array(values);
}

test('engine option: validation, kazu.engine, auto choice', () => {
	assert.equal(typeof kazu.engine.wasm, 'boolean');
	const a = new Float64Array(1000).fill(0.5);
	assert.throws(() => kazu.compile('a', { engine: 'fast' }), RangeError);
	assert.throws(() => kazu.eval('a', { a }, { engine: 'gpu' }), RangeError);
	kazu.eval('a * 2 + 1', { a }, { threads: 1 });
	assert.notEqual(kazu.engine.last, 'wasm', 'plain arithmetic never uses WebAssembly');
	kazu.eval('exp(a)', { a }, { threads: 1, engine: 'js' });
	assert.equal(kazu.engine.last, 'js');
	if (!kazu.engine.wasm) {
		assert.throws(() => kazu.compile('a', { engine: 'wasm' }), /SIMD/);
		return;
	}
	kazu.eval('exp(a)', { a }, { threads: 1 });
	assert.equal(kazu.engine.last, kazu.engine.native ? 'native' : 'wasm', 'auto uses a compiled engine for exp');
	kazu.eval('exp(a)', { a: a.subarray(0, 10) }, { threads: 1 });
	assert.equal(kazu.engine.last, 'js', 'auto keeps short arrays on JavaScript');
});

test('every formula function has a WebAssembly version', () => {
	// Adding a function means adding it to src/wasm/math.js too, bit-identical
	// to its JavaScript version (see CONTRIBUTING.md).
	assert.deepEqual(Object.keys(VECTOR_FUNCTIONS).sort(), Object.keys(FUNCTIONS).sort());
});

test('every fixture: the two engines are bit-identical', { skip }, () => {
	const dir = new URL('./fixtures/', import.meta.url);
	const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));
	const read = (rel) => { const b = readFileSync(new URL(rel, dir)); return new Float64Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
	for (const c of manifest.cases) {
		const scope = { ...c.scalars };
		for (const [name, rel] of Object.entries(c.inputs)) scope[name] = read(rel);
		both(c.formula, scope, c.name);
	}
});

test('exp around every branch point and its limits', { skip }, () => {
	const x = points(
		[highWord(0x3fd62e43), 0.5 * Math.LN2, highWord(0x3ff0a2b2), 1.5 * Math.LN2, highWord(0x3e300000)],
		[708, 707.9, 709.78, 709.7827128933840, 745.13321910194110, 0.0001, 1, 2, 10],
	);
	both('exp(x)', { x });
	// kazu's own exp, used only where Math.exp rounds differently (explog.js)
	sameBits(x.map(fdlibmExp), kazu.eval('exp(x)', { x }, { threads: 1, engine: 'wasm' }), 'fdlibmExp');
});

test('log around every branch point', { skip }, () => {
	const x = points(
		[1, 2, 0.5, Math.SQRT2, Math.SQRT1_2, 1 + 2 ** -20, 1 - 2 ** -20, 1 + 2 ** -21, 1.4142135623730951, 0.70710678],
		[1e-300, 1e300, 3.5, 7, 1e-5],
	);
	both('log(x)', { x });
	sameBits(x.map(fdlibmLog), kazu.eval('log(x)', { x }, { threads: 1, engine: 'wasm' }), 'fdlibmLog');
});

test('erf, erfc and ncdf around every branch point', { skip }, () => {
	const x = points(
		[0.84375, 1.25, 6, 28, 0.25, 2 ** -28, 2 ** -56, 2 ** -1015, highWord(0x4006DB6D), highWord(0x4006DB6E), 26.5, 27.2, 27.3],
		[Math.SQRT1_2, 0.84375 * Math.SQRT2, 1.25 * Math.SQRT2, 28 * Math.SQRT2, 37.5, 38.4, 39.5, 40],
	);
	both('erf(x)', { x });
	both('erfc(x)', { x });
	both('ncdf(x)', { x });
});

test('lengths around pairs and chunks, subarrays, out', { skip }, () => {
	const formula = 'd = x * c - 1; exp(d) + ncdf(x) * erfc(d)';
	const all = new Float64Array(2 * CHUNK + 7).map((_, i) => Math.sin(i) * 9);
	for (const n of [1, 2, 3, 63, 64, 65, CHUNK - 1, CHUNK, CHUNK + 1, 2 * CHUNK + 3]) {
		both(formula, { x: all.subarray(0, n), c: 0.75 }, `length ${n}`);
	}
	// inputs and out at byte offsets inside bigger buffers
	const x = all.subarray(5, 5 + 1001);
	const outJs = new Float64Array(1010), outWasm = new Float64Array(1010).fill(7);
	const f = kazu.compile(formula, { threads: 1 });
	f({ x, c: 0.75 }, outJs.subarray(3, 1004), { engine: 'js' });
	f({ x, c: 0.75 }, outWasm.subarray(3, 1004), { engine: 'wasm' });
	sameBits(outJs.subarray(3, 1004), outWasm.subarray(3, 1004), 'out subarray');
	assert.equal(outWasm[2], 7, 'nothing written before out');
	assert.equal(outWasm[1004], 7, 'nothing written after out');
});

test('scalars, steps computed once, every operator', { skip }, () => {
	const x = new Float64Array(3001).map((_, i) => (i - 1500) / 97);
	both('k = exp(c) * 2; m = -c / 3; sqrt(x * x + k) - m * erf(x) + log(k) - (x - m) / (k + 1)', { x, c: 0.4 });
	both('ncdf(x) * c + exp(-c * x)', { x, c: -1.25 });
});

test('comparisons, logic, **, abs, pow, min, max and where: engines bit-identical', { skip }, () => {
	// every pairing of special values, plus random numbers
	const specials = [...SPECIAL, 1, -1, 2, 0.5, -2.5, 3, 1e-5, 700];
	const a = [], b = [], c = [];
	for (const p of specials) for (const q of specials) { a.push(p); b.push(q); c.push(p - q); }
	let seed = 99;
	const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
	for (let i = 0; i < 20000; i++) { a.push((rnd() - 0.5) * 20); b.push((rnd() - 0.5) * 6); c.push(rnd() < 0.3 ? 0 : rnd() - 0.5); }
	const scope = { a: new Float64Array(a), b: new Float64Array(b), c: new Float64Array(c) };
	for (const formula of [
		'a < b', 'a > b', 'a <= b', 'a >= b', 'a == b', 'a != b', 'a < b <= c',
		'a && b', 'a || b', '!a', 'a > 0 && b < 0 || !c',
		'a ** b', 'pow(a, b)', 'a ** 2', '-a**2', 'exp(a)**2', '2 ** a ** 0.5',
		'abs(a)', 'min(a, b)', 'max(a, b)', 'min(a, b, c)', 'max(c, a, b)',
		'where(c, a, b)', 'where(a > b, exp(a), ncdf(b))', 'm = a < b; where(m, erf(a), erfc(b)) + m',
	]) both(formula, scope);
});

test('threads with the WebAssembly engine are bit-identical', { skip: skip || (!kazu.threads.supported && 'threads not supported') }, async () => {
	await kazu.threads.ready();
	const n = 50001;
	const S = kazu.shared(new Float64Array(n).map((_, i) => 50 + (i * 7919) % 100));
	const K = new Float64Array(n).map((_, i) => 60 + (i * 104729) % 90);
	const T = new Float64Array(n).map((_, i) => 0.01 + ((i * 31) % 300) / 100);
	const f = kazu.compile('d1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)); d2 = d1 - v * sqrt(T); S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)');
	const js = f({ S, K, T, r: 0.03, v: 0.25 }, undefined, { threads: 1, engine: 'js' });
	for (const engine of ['auto', 'wasm', 'js']) {
		const got = f({ S, K, T, r: 0.03, v: 0.25 }, undefined, { threads: 4, engine });
		sameBits(js, got, `4 threads, engine ${engine}`);
	}
	await kazu.threads.close();
});
