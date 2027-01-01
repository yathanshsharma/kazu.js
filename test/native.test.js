// The native engine must give bit-identical results to the JavaScript engine,
// and must refuse bad input instead of crashing Node. Most tests here need the
// add-on (npm run build:native) and are skipped without it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import kazu from '../src/index.js';
import { parse } from '../src/parse.js';
import { FUNCTIONS } from '../src/functions.js';
import { BLOCK } from '../src/plan.js';
import { addon, reason } from '../src/native/load.js';
import { NATIVE_FUNCTIONS, buildProgram } from '../src/native/program.js';
import { constantsFile } from '../native/tools/constants.mjs';
import { PLATFORMS, manifest, platformOf } from '../native/tools/package.mjs';

const skip = kazu.engine.native ? false : `no native engine: ${reason}`;
// The file kazu loaded: the one built here, or else the one in an installed package.
function addonPath() {
	const platform = `${process.platform}-${process.arch}`;
	const built = fileURLToPath(new URL(`../native/build/kazu-native-${platform}.node`, import.meta.url));
	return existsSync(built) ? built : createRequire(import.meta.url).resolve(`@kazujs/native-${platform}`);
}

function same(expected, got, label) {
	if (typeof expected === 'number') return assert.ok(Object.is(expected, got), `${label}: js ${expected}, got ${got}`);
	assert.equal(got.length, expected.length, `${label}: length`);
	for (let i = 0; i < expected.length; i++) {
		if (!Object.is(expected[i], got[i])) assert.fail(`${label}: element ${i} differs: js ${expected[i]}, got ${got[i]}`);
	}
}
// The formula in every engine, on one thread.
function allEngines(formula, scope, label = formula) {
	const f = kazu.compile(formula, { threads: 1 });
	const js = f(scope, undefined, { engine: 'js' });
	const native = f(scope, undefined, { engine: 'native' });
	assert.equal(kazu.engine.last, 'native');
	same(js, native, `${label}, native`);
	if (kazu.engine.wasm) same(js, f(scope, undefined, { engine: 'wasm' }), `${label}, wasm`);
}

let seed = 2026;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = (list) => list[Math.floor(random() * list.length)];

const view = new DataView(new ArrayBuffer(8));
// x and the 64 doubles on either side of it, and the same below zero.
function around(x) {
	const values = [];
	view.setFloat64(0, x);
	const base = view.getBigInt64(0);
	for (let d = -64n; d <= 64n; d++) {
		view.setBigInt64(0, base + d);
		values.push(view.getFloat64(0), -view.getFloat64(0));
	}
	return values;
}
// Any double at all, all bit patterns equally likely (NaN, infinities and subnormals included).
function anyDouble() {
	view.setUint32(0, random() * 2 ** 32);
	view.setUint32(4, random() * 2 ** 32);
	return view.getFloat64(0);
}
const SPECIAL = [0, -0, 5e-324, -5e-324, 1e-310, 2.2250738585072014e-308, Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity, NaN, 1, -1];

test('the native engine is optional: turned off, kazu gives the same results without it', () => {
	const script = `
		import kazu from './src/index.js';
		let message = '';
		try { kazu.compile('a', { engine: 'native' }); } catch (err) { message = err.message; }
		const r = kazu.eval('exp(x)', { x: new Float64Array(5000).fill(0.5) }, { threads: 1 });
		console.log(JSON.stringify([kazu.engine.native, message, kazu.engine.last, r[4999]]));
	`;
	const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
		cwd: new URL('..', import.meta.url), env: { ...process.env, KAZU_NATIVE: '0' }, encoding: 'utf8',
	});
	const [available, message, engine, value] = JSON.parse(output);
	assert.equal(available, false);
	assert.match(message, /engine 'native' isn't available here: it is turned off/);
	assert.equal(engine, kazu.engine.wasm ? 'wasm' : 'js');
	assert.equal(value, Math.exp(0.5));
});

test('every formula function except pow has a native version', () => {
	// If this fails after adding a function: add it to native/src/program.rs and
	// src/native/program.js, or list it here to leave it to the other engines.
	const missing = ['pow'];
	assert.deepEqual([...NATIVE_FUNCTIONS, ...missing].sort(), Object.keys(FUNCTIONS).sort());
});

test('the Rust and JavaScript sources agree', () => {
	const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
	assert.equal(read('../native/src/constants.rs'), constantsFile(), 'run: node native/tools/constants.mjs');
	const number = (path, pattern) => Number(pattern.exec(read(path))[1]);
	assert.equal(number('../native/src/reduce.rs', /const BLOCK: usize = (\d+)/), BLOCK);
	assert.equal(number('../native/src/lib.rs', /const FORMAT: f64 = ([\d.]+)/), number('../src/native/load.js', /const FORMAT = (\d+)/));
});

test('auto uses the native engine where it pays', { skip }, () => {
	const x = new Float64Array(20_000).fill(0.5);
	kazu.eval('ncdf(x)', { x }, { threads: 1 });
	assert.equal(kazu.engine.last, 'native');
	kazu.eval('ncdf(x)', { x: x.subarray(0, 8) }, { threads: 1 });
	assert.equal(kazu.engine.last, 'js', 'very short arrays stay on JavaScript');
	kazu.eval('x ** 1.5', { x }, { threads: 1 });
	assert.notEqual(kazu.engine.last, 'native', 'pow on an array goes to another engine');
	assert.throws(() => kazu.eval('x ** 1.5', { x }, { engine: 'native' }), /no version of pow/);
	assert.throws(() => kazu.eval('sum(x ** 1.5)', { x }, { engine: 'native' }), /no version of pow/);
	// pow on plain numbers is computed in JavaScript, and x ** 2 is x * x
	allEngines('x ** 2 + c ** 1.5', { x, c: 3 });
});

test('every fixture is bit-identical', { skip }, () => {
	const dir = new URL('./fixtures/', import.meta.url);
	const { cases } = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));
	const read = (path) => new Float64Array(new Uint8Array(readFileSync(new URL(path, dir))).buffer);
	let checked = 0;
	for (const c of cases) {
		if (/\*\* y|pow/.test(c.formula)) continue;
		const scope = { ...c.scalars };
		for (const [name, path] of Object.entries(c.inputs)) scope[name] = read(path);
		allEngines(c.formula, scope, c.name);
		checked++;
	}
	assert.ok(checked >= cases.length - 2, `${checked} of ${cases.length} fixtures`);
});

test('exp, log, erf, erfc and ncdf: every branch point, special values, any double', { skip }, () => {
	const highWord = (hi) => { view.setUint32(0, hi); view.setUint32(4, 0); return view.getFloat64(0); };
	const points = [
		highWord(0x3fd62e43), highWord(0x3ff0a2b2), highWord(0x3e300000), 708, 709.782712893384, 745.1332191019411, 1, 2, 0.5, // exp
		Math.SQRT2, Math.SQRT1_2, 1 + 2 ** -20, 1 - 2 ** -20, 2.2250738585072014e-308, 1e-300, 1e300, // log
		0.25, 0.84375, 1.25, 6, 28, 2 ** -28, 2 ** -56, 2 ** -1015, highWord(0x4006DB6D), highWord(0x4006DB6E), 26.5, 27.3, // erf, erfc
		0.84375 * Math.SQRT2, 1.25 * Math.SQRT2, 28 * Math.SQRT2, 37.5, 38.5, highWord(0x4006DB6D) * Math.SQRT2, // ncdf
	];
	const values = [...SPECIAL, ...points.flatMap(around)];
	for (let i = 0; i < 100_000; i++) values.push(i % 4 === 0 ? anyDouble() : (random() - 0.5) * [3, 12, 80, 1600][i % 4]);
	const x = Float64Array.from(values);
	for (const fn of ['exp', 'log', 'erf', 'erfc', 'ncdf', 'sqrt', 'abs']) allEngines(`${fn}(x)`, { x });
});

test('operators, comparisons, logic, min, max and where on every pair of special values', { skip }, () => {
	const list = [...SPECIAL, 2, 0.5, -2.5, 700];
	const a = [], b = [], c = [];
	for (const p of list) for (const q of list) for (const r of [0, -0, NaN, 3]) { a.push(p); b.push(q); c.push(r); }
	const scope = { a: Float64Array.from(a), b: Float64Array.from(b), c: Float64Array.from(c), k: -1.5 };
	for (const formula of [
		'a + b', 'a - b', 'a * b', 'a / b', '-a', '!a', 'a ** 2', 'a < b', 'a > b', 'a <= b', 'a >= b', 'a == b', 'a != b',
		'a && c', 'c || b', 'a < b <= c', 'min(a, b)', 'max(a, b)', 'min(a, b, c)', 'max(c, k, a, b)', 'where(c, a, b)',
		'where(a > k, exp(a), k)', 'k - a', 'k / a', 'a', 'a * 0 + k', 'where(k, a, 2)',
	]) allEngines(formula, scope);
});

test('every length around four, a chunk and a block; nothing is written outside out', { skip }, () => {
	const formula = 'd = x * c - 1; where(d > 0, exp(d), ncdf(x)) * log(y)';
	const run = kazu.compile(formula, { threads: 1 });
	const size = 2 * BLOCK + 40;
	const x = Float64Array.from({ length: size }, () => random() * 8 - 4);
	const y = Float64Array.from({ length: size }, () => random() * 9);
	const lengths = [...Array(20).keys(), 254, 255, 256, 257, 258, 259, 260, 511, 513, BLOCK - 1, BLOCK, BLOCK + 1, 2 * BLOCK + 3];
	for (const n of lengths) for (const at of [0, 1, 5]) {
		const scope = { x: x.subarray(at, at + n), y: y.subarray(at + 2, at + 2 + n), c: 0.75 };
		const js = run(scope, new Float64Array(n), { engine: 'js' });
		const buffer = new Float64Array(n + 12).fill(7);
		run(scope, buffer.subarray(at, at + n), { engine: 'native' });
		same(js, buffer.subarray(at, at + n), `length ${n} at ${at}`);
		assert.ok(buffer.subarray(0, at).every((v) => v === 7) && buffer.subarray(at + n).every((v) => v === 7), `length ${n}: wrote outside out`);
	}
	// writing the result over an input
	const js = kazu.eval('x * y + x', { x, y }, { engine: 'js', threads: 1 });
	const over = x.slice();
	kazu.eval('x * y + x', { x: over, y }, over, { engine: 'native', threads: 1 });
	same(js, over, 'out is also an input');
});

test('reductions: every length around a block and four blocks', { skip }, () => {
	const lengths = [0, 1, 2, 3, 5, 255, 256, 257, 511];
	for (const blocks of [1, 2, 3, 4, 5, 8, 9]) lengths.push(blocks * BLOCK - 1, blocks * BLOCK, blocks * BLOCK + 1, blocks * BLOCK + 259);
	const formulas = [
		'sum(x)', 'mean(x * y)', 'sum(2) + sum(x)', 'sum(x) - sum(y) + sum(x * y)',
		'm = mean(x); v = mean((x - m) ** 2); (x - m) / sqrt(v) + sum(y) / 1e3', 'sum(where(x > mean(x), x, 0))',
	];
	for (const n of lengths) {
		const x = Float64Array.from({ length: n }, () => (random() - 0.5) * 10 ** (random() * 30 - 10));
		const y = Float64Array.from({ length: n }, () => random() * 4 - 1);
		if (n > 10) { x[3] = -0; y[n - 1] = 1e-310; }
		for (const formula of formulas) allEngines(formula, { x, y }, `${formula}, n=${n}`);
		if (n === 0) continue; // amin and amax of an empty array throw
		for (const formula of ['amin(x) + amax(y)', 'e = exp(y - amax(y)); e / sum(e)']) allEngines(formula, { x, y }, `${formula}, n=${n}`);
	}
	// special values in every position of a short array, and across blocks
	for (const special of [NaN, Infinity, -Infinity, -0, 1.7e308]) for (const at of [0, 1, 2, 3, BLOCK, 3 * BLOCK + 1]) {
		const x = new Float64Array(at + 2).fill(special === 1.7e308 ? 1.7e308 : special === -0 ? -0 : 1);
		x[at] = special;
		for (const fn of ['sum', 'mean', 'amin', 'amax']) allEngines(`${fn}(x)`, { x }, `${fn} with ${special} at ${at}`);
	}
});

test('random formulas give identical results in every engine', { skip }, () => {
	const functions = Object.keys(FUNCTIONS).filter((name) => name !== 'pow' && !FUNCTIONS[name].reduce);
	const formula = (depth, names) => {
		if (depth === 0 || random() < 0.12) return pick([...names, ...names, ...names, '2', '0.5', '1e-3', '0']);
		const part = () => formula(depth - 1, names);
		switch (Math.floor(random() * 6)) {
			case 0: case 1: return `(${part()} ${pick(['+', '-', '*', '/'])} ${part()})`;
			case 2: return `(${part()} ${pick(['<', '>', '<=', '>=', '==', '!=', '&&', '||'])} ${part()})`;
			case 3: return pick([`(-${part()})`, `(!${part()})`, `(${part()}) ** 2`]);
			case 4: return `${pick(['sum', 'mean', 'amin', 'amax'])}(${part()})`;
			default: {
				const fn = pick(functions);
				const count = fn === 'where' ? 3 : fn === 'min' || fn === 'max' ? 2 + Math.floor(random() * 2) : 1;
				return `${fn}(${Array.from({ length: count }, part).join(', ')})`;
			}
		}
	};
	for (let i = 0; i < 1500; i++) {
		const n = pick([1, 3, 4, 7, 100, 255, 258, 1000]);
		const wild = random() < 0.3;
		const array = () => Float64Array.from({ length: n }, () => (wild && random() < 0.2 ? pick([anyDouble(), pick(SPECIAL)]) : random() * 6 - 3));
		const scope = { a: array(), b: array(), k: random() * 4 - 2 };
		const names = ['a', 'b', 'k'];
		let text = '';
		for (let s = 0; s < Math.floor(random() * 3); s++) {
			text += `s${s} = ${formula(2, names)}; `;
			names.push(`s${s}`);
		}
		text += `${formula(3, names)} + a * 0`;
		allEngines(text, scope, `formula ${i}: ${text} (n=${n})`);
	}
});

test('long chains of steps stay quick to prepare', { skip }, () => {
	// Written out in full, this formula would have 2^40 terms.
	let formula = 's0 = x + 1; ';
	for (let i = 1; i <= 40; i++) formula += `s${i} = s${i - 1} * 0.5 + s${i - 1} * 0.25; `;
	allEngines(`${formula}s40 + x`, { x: Float64Array.from({ length: 300 }, random) });
});

// Two threads or more: the add-on's own threads. Counts above this machine's CPUs
// are tested by calling the add-on directly, since kazu caps them.
const NCDF_OF_X = buildProgram(parse('ncdf(x)'), ['x'], [true], [parse('ncdf(x)').result], true).code;
const skipThreads = skip || (!kazu.threads.supported && 'threads not supported');

test('results are identical at every thread count', { skip: skipThreads }, () => {
	const formulas = [
		'd = log(y / 2) / k; y * ncdf(d) - ncdf(d - k)', 'x * y + x', 'where(x > 0, exp(x), y)',
		'sum(x)', 'amin(x) + amax(y) * mean(x * y)', 'm = mean(x); (x - m) / sqrt(mean((x - m) ** 2)) + amax(y)',
	];
	const lengths = [0, 1, 2, 255, 256, 257, 1000, 4 * BLOCK - 1, 4 * BLOCK, 4 * BLOCK + 1, 9 * BLOCK + 77, 100_003];
	for (const n of lengths) {
		// wildly different sizes, so a sum in another order would show
		const x = Float64Array.from({ length: n }, () => (random() - 0.5) * 10 ** (random() * 30 - 15));
		const y = Float64Array.from({ length: n }, () => random() * 9);
		if (n > 300) { x[n - 1] = -0; y[7] = 1e-310; }
		for (const formula of formulas) {
			if (n === 0 && formula.includes('amax')) continue; // throws
			const run = kazu.compile(formula, { engine: 'native' });
			const js = run({ x, y, k: 0.4 }, undefined, { threads: 1, engine: 'js' });
			for (const threads of [...Array(kazu.threads.max).keys()].slice(0, 8).map((t) => t + 1).concat('auto')) {
				same(js, run({ x, y, k: 0.4 }, undefined, { threads }), `${formula}, n=${n}, threads=${threads}`);
				assert.equal(kazu.engine.last, 'native');
				assert.ok(kazu.threads.last <= (threads === 'auto' ? kazu.threads.max : threads));
			}
		}
	}
});

test('more threads than CPUs, over and over, with pauses and restarts', { skip }, async () => {
	const n = 20_000;
	const x = Float64Array.from({ length: n }, () => random() * 6 - 3);
	const none = new Float64Array(0);
	const js = kazu.eval('ncdf(x)', { x }, { threads: 1, engine: 'js' });
	const partials = new Float64Array(4 * Math.ceil(n / BLOCK)), expected = partials.slice();
	const reduce = (into, threads) => addon.reduce(new Int32Array(0), none, 0, [x], Int32Array.from([0, 0]), into, n, threads);
	reduce(expected, 1);
	for (let i = 0; i < 600; i++) {
		const threads = 1 + i % 13;
		const buffer = new Float64Array(n + 2).fill(7);
		const len = i % 3 ? n : i;
		addon.run(NCDF_OF_X, none, 0, [x.subarray(0, len)], buffer.subarray(1, 1 + len), threads);
		same(js.subarray(0, len), buffer.subarray(1, 1 + len), `call ${i}`);
		assert.ok(buffer[0] === 7 && buffer[len + 1] === 7, 'wrote outside out');
		partials.fill(7);
		assert.equal(reduce(partials, threads), Math.min(threads, 2), 'two parts of four blocks');
		same(expected, partials, `reduction ${i}`);
		if (i % 100 === 50) addon.stop();
		if (i % 100 === 99) await new Promise((resolve) => setTimeout(resolve, 2)); // the helpers fall asleep
	}
	addon.stop();
	addon.stop();
});

test('threads: auto, the cap, and what kazu.threads.last reports', { skip: skipThreads }, async () => {
	const x = Float64Array.from({ length: 300_000 }, random);
	const { max } = kazu.threads;
	kazu.eval('ncdf(x)', { x });
	assert.ok(kazu.threads.last > 1, 'a long call uses several threads at once, with nothing to wait for');
	kazu.eval('sum(exp(x))', { x });
	assert.ok(kazu.threads.last > 1, 'reductions too');
	kazu.eval('ncdf(x)', { x: x.subarray(0, 300) });
	assert.equal(kazu.threads.last, 1, 'a short call uses one');
	kazu.eval('ncdf(x)', { x }, { threads: max * 50 });
	assert.equal(kazu.threads.last, max);
	kazu.eval('ncdf(x)', { x }, { threads: 1 });
	assert.equal(kazu.threads.last, 1);
	kazu.eval('ncdf(x)', { x: x.subarray(0, 100) }, { threads: 2, engine: 'native' });
	assert.equal(kazu.threads.last, 1, 'too short to divide');
	assert.throws(() => kazu.eval('sum(x)', { x }, { threads: 0 }), RangeError);
	await kazu.threads.close();
	kazu.eval('ncdf(x)', { x }, { threads: 2 });
	assert.equal(kazu.threads.last, 2, 'the threads start again after close()');
	await kazu.threads.close();
});

test("several Node workers can share the add-on's threads", { skip: skipThreads }, async () => {
	// kazu itself uses one thread inside a worker; here workers call the add-on directly.
	const script = `
		const { workerData: { x, js, code, addon: path }, parentPort } = require('node:worker_threads');
		const addon = require(path);
		const out = new Float64Array(x.length);
		let wrong = 0;
		for (let i = 0; i < 200; i++) {
			addon.run(code, new Float64Array(0), 0, [x], out.fill(0), 4);
			for (let k = 0; k < out.length; k++) if (out[k] !== js[k]) wrong++;
			if (i % 50 === 0) addon.stop();
		}
		parentPort.postMessage(wrong);
	`;
	const x = Float64Array.from({ length: 5000 }, random);
	const workerData = {
		x, js: kazu.eval('ncdf(x)', { x }, { engine: 'js', threads: 1 }), code: NCDF_OF_X,
		addon: addonPath(),
	};
	const wrong = await Promise.all([1, 2, 3].map(() => new Promise((resolve, reject) => {
		new Worker(script, { eval: true, workerData }).once('message', resolve).once('error', reject);
	})));
	assert.deepEqual(wrong, [0, 0, 0]);
});

test("the add-on's threads never keep a program from exiting", { skip: skipThreads }, () => {
	for (const wait of ['', 'await new Promise((resolve) => setTimeout(resolve, 5));', 'process.exit(0);']) {
		const script = `
			import kazu from './src/index.js';
			const y = kazu.eval('ncdf(x)', { x: new Float64Array(500000).fill(2) }, { threads: 4 });
			console.log(kazu.engine.last + ' ' + kazu.threads.last); // one string: numbers can be printed in color
			${wait}
		`;
		const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 20_000 });
		assert.match(output, /^native [2-4]/);
	}
});

test('the add-on refuses bad arguments instead of crashing', { skip }, () => {
	const x = new Float64Array(8), out = new Float64Array(8), none = new Float64Array(0);
	const code = (...numbers) => Int32Array.from(numbers);
	const copy = code(0, -1, 0, 0, 0);
	addon.run(copy, none, 0, [x], out, 1); // valid
	const bad = [
		[], [copy], [copy, none, 0, [x]], // too few arguments
		[copy, none, 0, [x], out, 1], // too many
		[null, none, 0, [x], out], [[0, -1, 0, 0, 0], none, 0, [x], out], [new Float64Array(5), none, 0, [x], out],
		[copy, null, 0, [x], out], [copy, none, -1, [x], out], [copy, none, 0.5, [x], out], [copy, none, NaN, [x], out], [copy, none, 1e15, [x], out], [copy, none, '0', [x], out],
		[copy, none, 0, x, out], [copy, none, 0, [[1, 2]], out], [copy, none, 0, [new Float32Array(8)], out], [copy, none, 0, [undefined], out],
		[copy, none, 0, [new Float64Array(7)], out], [copy, none, 0, [x], new Float64Array(9)], [copy, none, 0, [x], {}],
		[code(0, -1, 0, 0), none, 0, [x], out], // half a step
		[code(26, -1, 0, 0, 0), none, 0, [x], out], [code(-1, -1, 0, 0, 0), none, 0, [x], out], // no such operation
		[code(0, 0, 0, 0, 0), none, 0, [x], out], // writes to an input
		[code(0, 1, 0, 0, 0), none, 0, [x], out], [code(0, -2, 0, 0, 0), none, 0, [x], out], // no such target
		[code(0, -1, 1, 0, 0), none, 0, [x], out], [code(0, -1, 0, -1, 0), none, 0, [x], out], [code(0, -1, 0, 0, 99), none, 0, [x], out], // no such source
	];
	for (const [i, args] of bad.entries()) assert.throws(() => addon.run(...args, 1), TypeError, `run, case ${i}`);
	const badThreads = [-1, 1.5, NaN, '2', undefined, null];
	for (const threads of badThreads) assert.throws(() => addon.run(copy, none, 0, [x], out, threads), TypeError, `run, ${threads} threads`);

	const partials = new Float64Array(4), sumOfX = code(0, 0), nothing = code();
	addon.reduce(nothing, none, 0, [x], sumOfX, partials, 8, 1); // valid
	for (const [i, args] of [
		[], [nothing, none, 0, [x], sumOfX, partials],
		[nothing, none, 0, [x], sumOfX, partials, 9], [nothing, none, 0, [x], sumOfX, partials, -1], [nothing, none, 0, [], sumOfX, partials, 8], // wrong length, no such register
		[nothing, none, 0, [x], code(0), partials, 8], [nothing, none, 0, [x], code(3, 0), partials, 8], [nothing, none, 0, [x], code(0, 1), partials, 8],
		[nothing, none, 0, [x], sumOfX, new Float64Array(3), 8], [nothing, none, 0, [x], sumOfX, none, 8], // no room
		[copy, none, 0, [x], sumOfX, partials, 8], // a pass has no output array
	].entries()) assert.throws(() => addon.reduce(...args, 1), TypeError, `reduce, case ${i}`);
	for (const threads of badThreads) assert.throws(() => addon.reduce(nothing, none, 0, [x], sumOfX, partials, 8, threads), TypeError, `reduce, ${threads} threads`);
});

test('the native source is not part of the npm package', () => {
	const { files } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	assert.deepEqual(files, ['src/', 'types/']);
	assert.ok(existsSync(new URL('../src/native/load.js', import.meta.url)));
});

test('kazu.js lists exactly the native packages that exist, each at one exact version', () => {
	const kazuPackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	const names = Object.keys(PLATFORMS).map((platform) => `@kazujs/native-${platform}`);
	assert.deepEqual(Object.keys(kazuPackage.optionalDependencies).sort(), names.sort());
	for (const version of Object.values(kazuPackage.optionalDependencies)) assert.match(version, /^\d+\.\d+\.\d+$/);
	assert.equal(kazuPackage.dependencies, undefined);
	for (const platform of Object.keys(PLATFORMS)) {
		const json = manifest(platform, kazuPackage);
		assert.equal(json.version, kazuPackage.optionalDependencies[json.name]);
		assert.equal(`${json.os}-${json.cpu}`, platform);
		assert.equal(json.scripts, undefined, 'nothing runs at install time');
	}
});

test('a built add-on is recognised by its first bytes', () => {
	const linux = Buffer.alloc(64), windows = Buffer.alloc(256);
	linux.write('\x7fELF', 'latin1');
	linux.writeUInt16LE(62, 18);
	windows.write('MZ', 'latin1');
	windows.writeUInt32LE(128, 60);
	windows.write('PE', 128, 'latin1');
	windows.writeUInt16LE(0x8664, 132);
	assert.equal(platformOf(linux), 'linux-x64');
	assert.equal(platformOf(windows), 'win32-x64');
	linux.writeUInt16LE(183, 18); // ARM
	windows.writeUInt16LE(0xaa64, 132); // ARM
	assert.equal(platformOf(linux), 'another Linux');
	assert.equal(platformOf(windows), 'another Windows');
	for (const bytes of [[], [0x7f, 0x45, 0x4c, 0x46], [0x4d, 0x5a], [0xcf, 0xfa, 0xed, 0xfe]]) assert.equal(platformOf(Buffer.from(bytes)), 'another system');
});

test('kazu finds the add-on in its package, and works when the package is missing or broken', () => {
	const platform = `${process.platform}-${process.arch}`;
	const folder = mkdtempSync(join(tmpdir(), 'kazu-'));
	try {
		// The same folders that `npm install kazu.js` makes.
		const installed = join(folder, 'node_modules', 'kazu.js');
		const native = join(folder, 'node_modules', '@kazujs', `native-${platform}`);
		const file = `kazu-native-${platform}.node`;
		cpSync(new URL('../src', import.meta.url), join(installed, 'src'), { recursive: true });
		cpSync(new URL('../package.json', import.meta.url), join(installed, 'package.json'));
		const script = `
			import kazu from 'kazu.js';
			let message = '';
			try { kazu.compile('a', { engine: 'native' }); } catch (err) { message = err.message; }
			console.log(JSON.stringify([kazu.engine.native, message, kazu.eval('sum(ncdf(x))', { x: new Float64Array(20000).fill(0.5) }), kazu.engine.last]));
		`;
		const run = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: folder, encoding: 'utf8' }));
		const expected = kazu.eval('sum(ncdf(x))', { x: new Float64Array(20000).fill(0.5) }, { engine: 'js', threads: 1 });
		const old = !process.getBuiltinModule; // Node before 20.16 can't use the add-on

		const missing = run();
		assert.equal(missing[0], false);
		assert.match(missing[1], old ? /needs Node 20\.16/ : /there is no add-on installed/);
		assert.equal(missing[2], expected);

		mkdirSync(native, { recursive: true });
		writeFileSync(join(native, 'package.json'), JSON.stringify({ name: `@kazujs/native-${platform}`, main: file }));
		writeFileSync(join(native, file), 'not an add-on');
		const broken = run();
		assert.equal(broken[0], false);
		assert.match(broken[1], old ? /needs Node 20\.16/ : /the add-on failed to load/);
		assert.equal(broken[2], expected);

		if (skip) return; // the rest needs a working add-on
		rmSync(join(native, file));
		cpSync(addonPath(), join(native, file));
		assert.deepEqual(run(), [true, '', expected, 'native']);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});
