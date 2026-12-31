import { readFileSync } from 'node:fs';
import wabtInit from 'wabt';
const wabt = await wabtInit();
const bin = wabt.parseWat('ml.wat', readFileSync(new URL('ml.wat', import.meta.url), 'utf8'), { simd: true }).toBinary({}).buffer;
const { instance } = await WebAssembly.instantiate(bin, { m: { exp: Math.exp, log: Math.log } });
const { expArray, logArray, mem } = instance.exports;
const heap = new Float64Array(mem.buffer);
let seed = 3; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
function check(name, f, ref, gen, m) {
	const xs = new Float64Array(m); for (let i = 0; i < m; i++) xs[i] = gen(i);
	const IN = 0, OUT = m * 8;
	heap.set(xs, 0); f(IN, OUT, m);
	let diff = 0, first = null; for (let i = 0; i < m; i++) { const r = ref(xs[i]); if (!Object.is(heap[m + i], r)) { diff++; if (!first) first = [xs[i], heap[m + i], r]; } }
	console.log(`${name}: ${m} values, differ from Math: ${diff}`, first ?? '');
}
const edgesE = [0, -0, 1e-300, -1e-300, 3e-9, 4e-9, 0.34657359027997264, -0.34657359027997264, 0.3465735902799726, 1.0397, 1.0398, 707.9, -707.9, 708, -708, 709.78, 710, -745, -746, Infinity, -Infinity, NaN];
check('exp', expArray, Math.exp, (i) => i < edgesE.length ? edgesE[i] : i % 4 === 0 ? -745 + 1455 * rnd() : i % 4 === 1 ? -1 + 2 * rnd() : i % 4 === 2 ? (rnd() - 0.5) * 1e-6 : -40 + 45 * rnd(), 2_000_000);
const edgesL = [1, 2, 0.5, 1 + 2 ** -21, 1 - 2 ** -21, 1 + 2 ** -52, 1 - 2 ** -53, Math.SQRT2, Math.SQRT1_2, 1.4142, 0.7071, 2.2250738585072014e-308, 1e-310, 0, -0, -1, Infinity, NaN, 1e308, 3.5];
check('log', logArray, Math.log, (i) => i < edgesL.length ? edgesL[i] : i % 4 === 0 ? Math.exp(-700 + 1400 * rnd()) : i % 4 === 1 ? 0.5 + rnd() : i % 4 === 2 ? 1 + (rnd() - 0.5) * 1e-5 : 0.3 + 3 * rnd(), 2_000_000);
// speed
const n = 100_000; const xs = new Float64Array(n), ls = new Float64Array(n), out = new Float64Array(n);
for (let i = 0; i < n; i++) { xs[i] = -40 + 45 * rnd(); ls[i] = 0.3 + 3 * rnd(); }
const jsE = new Function('a', 'out', 'for (let i = 0; i < a.length; i++) out[i] = Math.exp(a[i]);');
const jsL = new Function('a', 'out', 'for (let i = 0; i < a.length; i++) out[i] = Math.log(a[i]);');
const t = (f) => { for (let i = 0; i < 30; i++) f(); const r = []; for (let b = 0; b < 15; b++) { const a = performance.now(); for (let k = 0; k < 10; k++) f(); r.push((performance.now() - a) / 10 / n * 1e6); } r.sort((x, y) => x - y); return r[7].toFixed(2); };
heap.set(xs, 0); heap.set(ls, 2 * n);
console.log('exp: Math.exp', t(() => jsE(xs, out)), 'ns | wasm fdlibm f64x2', t(() => expArray(0, 8 * n, n)), 'ns');
console.log('log: Math.log', t(() => jsL(ls, out)), 'ns | wasm fdlibm f64x2', t(() => logArray(16 * n, 8 * n, n)), 'ns');
