// Writes native/src/constants.rs from the constants in src/special/, so the
// add-on uses exactly the same doubles as the JavaScript and WebAssembly engines.
//     node native/tools/constants.mjs
// test/native.test.js fails if the file is out of date.

import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ERF_CONSTANTS } from '../../src/special/erf.js';
import { NCDF_CONSTANTS } from '../../src/special/ncdf.js';

// Constants the Rust code has no use for: it writes these simple ones out.
const UNUSED = new Set(['half', 'one', 'two', 'tiny']);

// Each number is written as its exact 64 bits, with the decimal value beside it.
const view = new DataView(new ArrayBuffer(8));
function exact(value) {
	view.setFloat64(0, value);
	return `f64::from_bits(0x${view.getBigUint64(0).toString(16).padStart(16, '0')})`;
}

export function constantsFile() {
	let text = '// Written by native/tools/constants.mjs from src/special/. Do not edit by hand.\n' +
		'// from_bits gives the double with exactly these 64 bits.\n\n';
	for (const [name, value] of [...Object.entries(ERF_CONSTANTS), ...Object.entries(NCDF_CONSTANTS)]) {
		if (UNUSED.has(name)) continue;
		if (Array.isArray(value)) {
			text += `pub const ${name.toUpperCase()}: [f64; ${value.length}] = [\n${value.map((v) => `\t${exact(v)}, // ${v}\n`).join('')}];\n`;
		} else {
			text += `pub const ${name.toUpperCase()}: f64 = ${exact(value)}; // ${value}\n`;
		}
	}
	return text;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	writeFileSync(new URL('../src/constants.rs', import.meta.url), constantsFile());
	console.log('Wrote native/src/constants.rs');
}
