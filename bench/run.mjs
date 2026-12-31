// npm run bench              run every benchmark
// npm run bench -- call      run only bench/call.bench.mjs
// npm run bench -- --save    also save UTF-8 results to bench/results/
import { readdirSync } from 'node:fs';

const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const files = readdirSync(new URL('.', import.meta.url))
	.filter((f) => f.endsWith('.bench.mjs'))
	.filter((f) => only.length === 0 || only.includes(f.replace('.bench.mjs', '')))
	.sort();
for (const f of files) await import(new URL(f, import.meta.url));
