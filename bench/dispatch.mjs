// Thread dispatch overhead: how long a threaded call takes when there is almost
// no work, so nearly all of the time is handing out and collecting the job.
//   node bench/dispatch.mjs
import kazu, { compile, shared } from '../src/index.js';

await kazu.threads.ready();
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
function time(fn, reps = 400) {
	for (let i = 0; i < 50; i++) fn();
	const t = [];
	for (let b = 0; b < 9; b++) { const a = performance.now(); for (let i = 0; i < reps; i++) fn(); t.push((performance.now() - a) / reps); }
	return median(t) * 1000; // µs
}
const max = kazu.threads.max;
const f = compile('a * 2 + b');
console.log(`dispatch overhead | node ${process.version} | ${process.platform} | max ${max} threads`);
for (const n of [64, 1000, 10_000]) {
	const a = shared(n), b = shared(n), out = shared(n);
	const one = time(() => f({ a, b }, out, { threads: 1 }));
	const rows = [];
	for (const t of [...new Set([2, 4, 8, max])].filter((t) => t <= max)) {
		const us = time(() => f({ a, b }, out, { threads: t }));
		rows.push(`${t} threads ${us.toFixed(1)} µs (+${(us - one).toFixed(1)})`);
	}
	const plainA = new Float64Array(n), plainB = new Float64Array(n);
	const fresh = time(() => f({ a: plainA, b: plainB }, undefined, { threads: max }));
	console.log(`n=${String(n).padEnd(6)} 1 thread ${one.toFixed(1)} µs | ${rows.join(' | ')} | ordinary arrays, new result, ${max} threads ${fresh.toFixed(1)} µs`);
}
