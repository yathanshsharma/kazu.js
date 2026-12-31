// Checks kazu.js against NumPy/SciPy reference values in test/fixtures/.
// Regenerate them with: python tools/fixtures/generate.py

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import kazu from '../src/index.js';

const dir = new URL('./fixtures/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'));

function readF64(rel) {
	const buf = readFileSync(new URL(rel, dir));
	// copy into an aligned buffer; the files are little-endian float64
	return new Float64Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

for (const c of manifest.cases) {
	test(`${c.name} matches ${c.reference} (${c.count} values, rtol ${c.rtol}, atol ${c.atol})`, (t) => {
		const scope = { ...c.scalars };
		for (const [name, rel] of Object.entries(c.inputs)) scope[name] = readF64(rel);
		const expected = readF64(c.expected);
		let got = kazu.eval(c.formula, scope);
		if (typeof got === 'number') got = Float64Array.of(got); // reductions give one number
		assert.equal(got.length, expected.length);

		// Relative error is reported only where the reference is larger than atol;
		// smaller values (zeros, subnormals) are checked in absolute terms.
		let maxRel = 0, maxRelAt = -1, absolute = 0;
		const failures = [];
		for (let i = 0; i < expected.length; i++) {
			const e = expected[i], g = got[i];
			if (Object.is(e, g) || (Number.isNaN(e) && Number.isNaN(g))) continue;
			const diff = Math.abs(g - e);
			if (!(diff <= c.atol + c.rtol * Math.abs(e))) failures.push(i);
			if (Math.abs(e) > c.atol && e !== 0) {
				const rel = diff / Math.abs(e);
				if (rel > maxRel) { maxRel = rel; maxRelAt = i; }
			} else absolute++;
		}
		t.diagnostic(maxRelAt < 0 && absolute === 0
			? 'all values bit-identical'
			: `max relative error ${maxRel.toExponential(2)} (${(maxRel / Number.EPSILON).toFixed(2)} eps)` +
				(absolute ? `; ${absolute} tiny values compared to atol` : ''));
		if (failures.length) {
			const show = failures.slice(0, 5).map((i) => {
				const inputs = Object.keys(c.inputs).map((k) => `${k}=${scope[k][i]}`).join(', ');
				return `  [${i}] ${inputs}: kazu ${got[i]}, reference ${expected[i]}`;
			}).join('\n');
			assert.fail(`${failures.length} of ${c.count} values outside tolerance:\n${show}`);
		}
	});
}
