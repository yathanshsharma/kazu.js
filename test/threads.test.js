// Worker threads: automatic by default, { threads } to override (capped to the CPU).
// The native engine has threads of its own, tested in native.test.js, so the tests
// that need the workers name another engine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import kazu, { compile, shared } from '../src/index.js';
import { pieceSize } from '../src/threads/policy.js';

const on = kazu.threads.supported;
const skip = on ? false : 'worker threads are not available here';
const CALL = 'd1 = (log(S / K) + (r + 0.5 * v * v) * T) / (v * sqrt(T)); d2 = d1 - v * sqrt(T); S * ncdf(d1) - K * exp(-r * T) * ncdf(d2)';

function book(n, makeArray = (len) => new Float64Array(len)) {
	const S = makeArray(n), K = makeArray(n), T = makeArray(n);
	let seed = 7;
	const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
	for (let i = 0; i < n; i++) { S[i] = 50 + 100 * rand(); K[i] = 50 + 100 * rand(); T[i] = 0.05 + 2 * rand(); }
	return { S, K, T, r: 0.03, v: 0.25 };
}
const engine = kazu.engine.wasm ? 'wasm' : 'js';
const same = (a, b) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

before(async () => { await kazu.threads.ready(); });
after(async () => { await kazu.threads.close(); });

test('the threads option accepts auto or a whole number of at least 1', () => {
	const x = Float64Array.of(1, 2);
	for (const bad of [0, -1, 2.5, NaN, 'many', null]) {
		assert.throws(() => compile('x * 2', { threads: bad }), RangeError, String(bad));
		assert.throws(() => kazu.eval('x * 2', { x }, { threads: bad }), RangeError, String(bad));
	}
	assert.deepEqual([...kazu.eval('x * 2', { x }, { threads: 'auto' })], [2, 4]);
	assert.deepEqual([...compile('x * 2', { threads: 3 })({ x })], [2, 4]);
});

test('kazu.threads reports the cap and support', () => {
	assert.ok(Number.isInteger(kazu.threads.max) && kazu.threads.max >= 1);
	assert.equal(typeof kazu.threads.supported, 'boolean');
	if (!on) assert.equal(kazu.threads.max, 1);
});

test('an override is capped at run time to the CPU threads', { skip }, () => {
	const s = book(20_000);
	kazu.eval(CALL, s, { threads: kazu.threads.max * 50, engine });
	assert.equal(kazu.threads.last, kazu.threads.max);
	kazu.eval(CALL, s, { threads: 2, engine });
	assert.equal(kazu.threads.last, 2);
	kazu.eval(CALL, s, { threads: 1, engine });
	assert.equal(kazu.threads.last, 1);
});

test('the thread count never exceeds the number of elements', { skip }, () => {
	kazu.eval('x * 2', { x: Float64Array.of(1, 2, 3) }, { threads: 64, engine });
	assert.ok(kazu.threads.last <= 3);
});

test('auto uses one thread for small or cheap work and several for heavy work', { skip }, () => {
	kazu.eval('a + b', { a: new Float64Array(1000), b: new Float64Array(1000) }, { engine });
	assert.equal(kazu.threads.last, 1);
	kazu.eval(CALL, book(200_000), { engine });
	assert.ok(kazu.threads.last > 1, `used ${kazu.threads.last}`);
});

test('threaded results are bit-identical to one thread', { skip }, () => {
	const max = kazu.threads.max;
	const counts = [...new Set([2, 3, max])].filter((t) => t <= max);
	// sizes that don't divide evenly, and fewer elements than threads
	for (const n of [1, 2, 5, 997, 100_003]) {
		const s = book(n);
		const ref = kazu.eval(CALL, s, { threads: 1, engine });
		for (const t of counts) assert.ok(same(kazu.eval(CALL, s, { threads: t, engine }), ref), `n=${n} threads=${t}`);
	}
});

test('every thread count gives the same bits, whichever thread takes which piece', { skip }, () => {
	// The last formula has a reduction, which workers receive already computed.
	for (const f of [CALL, 'S * K + T', 'S / mean(S) * exp(-r * T)']) {
		for (const n of [3_001, 40_003]) {
			const { S, K, T, r, v } = book(n);
			const scope = Object.fromEntries(Object.entries({ S, K, T, r, v }).filter(([name]) => new RegExp(`\\b${name}\\b`).test(f)));
			const ref = kazu.eval(f, scope, { threads: 1, engine });
			for (let t = 2; t <= Math.min(kazu.threads.max, 16); t++) {
				for (let again = 0; again < 5; again++) { // pieces fall differently each time
					assert.ok(same(kazu.eval(f, scope, { threads: t, engine }), ref), `${f} n=${n} threads=${t}`);
					assert.equal(kazu.threads.last, t);
				}
			}
		}
	}
});

test('pieces: an equal share by default, smaller where cores differ, never tiny', () => {
	assert.equal(pieceSize(1000, 10, 4, 1), 250);
	assert.equal(pieceSize(1001, 10, 4, 1), 251);
	assert.equal(pieceSize(1_000_000, 10, 4, 8), 31_250);
	assert.equal(pieceSize(40_000, 10, 4, 8), 2_000, 'at least 20 µs of work');
	assert.equal(pieceSize(1000, 10, 4, 8), 250, 'never more than an equal share');
});

test('shared, ordinary and offset inputs all give the same result', { skip }, () => {
	const n = 50_001;
	const plain = book(n);
	const ref = kazu.eval(CALL, plain, { threads: 1, engine });
	const sharedBook = book(n, shared);
	assert.ok(same(kazu.eval(CALL, sharedBook, { threads: 4, engine }), ref), 'shared');
	const mixed = { ...plain, K: sharedBook.K };
	assert.ok(same(kazu.eval(CALL, mixed, { threads: 4, engine }), ref), 'mixed');
	// subarrays with a byte offset, shared and ordinary
	const big = book(n + 10, shared);
	const offset = { S: big.S.subarray(10), K: big.K.subarray(10), T: big.T.subarray(10), r: 0.03, v: 0.25 };
	const offsetRef = kazu.eval(CALL, { S: Float64Array.from(offset.S), K: Float64Array.from(offset.K), T: Float64Array.from(offset.T), r: 0.03, v: 0.25 }, { threads: 1, engine });
	assert.ok(same(kazu.eval(CALL, offset, { threads: 4, engine }), offsetRef), 'shared subarray');
	const plainBig = book(n + 10);
	const plainOffset = { S: plainBig.S.subarray(10), K: plainBig.K.subarray(10), T: plainBig.T.subarray(10), r: 0.03, v: 0.25 };
	assert.ok(same(kazu.eval(CALL, plainOffset, { threads: 4, engine }), offsetRef), 'ordinary subarray');
});

test('out works for ordinary, shared and offset buffers', { skip }, () => {
	const n = 30_000;
	const s = book(n);
	const ref = kazu.eval(CALL, s, { threads: 1, engine });
	const plainOut = new Float64Array(n);
	assert.equal(kazu.eval(CALL, s, plainOut, { threads: 4, engine }), plainOut);
	assert.ok(same(plainOut, ref), 'ordinary out');
	const sharedOut = shared(n);
	assert.equal(compile(CALL, { threads: 4, engine })(s, sharedOut), sharedOut);
	assert.ok(same(sharedOut, ref), 'shared out');
	const host = shared(n + 3);
	const offsetOut = host.subarray(3);
	kazu.eval(CALL, s, offsetOut, { threads: 4, engine });
	assert.ok(same(offsetOut, ref), 'offset out');
	assert.deepEqual([...host.subarray(0, 3)], [0, 0, 0], 'nothing written before the offset');
});

test('steps that use only numbers, and scalar-only variables, work across threads', { skip }, () => {
	const x = book(10_000).S;
	const f = 'c = r * 2 + 1; y = x * c; y - c';
	assert.ok(same(kazu.eval(f, { x, r: 0.5 }, { threads: 4, engine }), kazu.eval(f, { x, r: 0.5 }, { threads: 1, engine })));
});

test('input errors are still reported when threads are requested', { skip }, () => {
	assert.throws(() => kazu.eval('a + b', { a: new Float64Array(10) }, { threads: 4 }), ReferenceError);
	assert.throws(() => kazu.eval('a + b', { a: new Float64Array(10), b: new Float64Array(9) }, { threads: 4 }), RangeError);
});

test('options can go in place of out', () => {
	const x = Float64Array.of(1, 2, 3);
	assert.deepEqual([...kazu.eval('x + 1', { x }, { threads: 1 })], [2, 3, 4]);
});

test('shared() makes shared-memory arrays', () => {
	const a = shared(3);
	assert.ok(a instanceof Float64Array);
	assert.deepEqual([...a], [0, 0, 0]);
	assert.deepEqual([...shared([1, 2, 3])], [1, 2, 3]);
	if (on) assert.ok(a.buffer instanceof SharedArrayBuffer);
	assert.throws(() => shared(-1), RangeError);
	assert.throws(() => shared(1.5), RangeError);
});

test('calls before the workers are ready run on one thread, then threads take over', { skip }, async () => {
	await kazu.threads.close();
	const s = book(200_000);
	const ref = kazu.eval(CALL, s, { threads: 1, engine });
	assert.ok(same(kazu.eval(CALL, s, { engine }), ref));
	assert.equal(kazu.threads.last, 1, 'pool still starting');
	await kazu.threads.ready();
	assert.ok(same(kazu.eval(CALL, s, { engine }), ref));
	assert.ok(kazu.threads.last > 1, 'pool ready');
});

test('worker threads never keep a program from exiting', { skip }, () => {
	const index = fileURLToPath(new URL('../src/index.js', import.meta.url));
	const script = `
		import kazu from ${JSON.stringify('file://' + index)};
		await kazu.threads.ready();
		const x = new Float64Array(500000).fill(2);
		const y = kazu.eval('ncdf(x) * exp(x)', { x }, { threads: 4, engine: '${engine}' });
		console.log(kazu.threads.last + ' ' + y[0]); // one string: numbers can be printed in color
	`;
	const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 });
	assert.equal(r.error, undefined, 'the child exited on its own');
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /^[2-9]\d* /);
});
