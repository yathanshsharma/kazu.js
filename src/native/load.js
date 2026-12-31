// Finds and loads the native add-on, if there is one for this machine.
//
// kazu looks in two places:
//   1. native/build/, where `npm run build:native` puts it (for working on kazu itself)
//   2. the optional package for this platform, e.g. @kazujs/native-linux-x64
// Finding nothing is normal, not an error: kazu then uses WebAssembly or
// JavaScript. Set the environment variable KAZU_NATIVE=0 to skip the add-on.

// Changes whenever the lists passed to the add-on change meaning (FORMAT in
// native/src/lib.rs). An add-on with another number is left alone.
const FORMAT = 2;

function load() {
	const proc = typeof process === 'object' && process !== null ? process : null;
	if (proc?.env?.KAZU_NATIVE === '0') return { addon: null, reason: 'it is turned off by KAZU_NATIVE=0' };
	if (typeof proc?.getBuiltinModule !== 'function') return { addon: null, reason: 'it needs Node 20.16 or newer' };
	const platform = `${proc.platform}-${proc.arch}`;
	const require = proc.getBuiltinModule('node:module').createRequire(import.meta.url);
	let reason = `there is no add-on installed for ${platform}`;
	for (const path of [`../../native/build/kazu-native-${platform}.node`, `@kazujs/native-${platform}`]) {
		let addon;
		try {
			addon = require(path);
		} catch (err) {
			if (err?.code !== 'MODULE_NOT_FOUND') reason = `the add-on failed to load: ${err?.message ?? err}`;
			continue;
		}
		if (addon.format === FORMAT) return { addon, reason: '' };
		// The add-on offers nothing at all on a CPU without AVX2.
		reason = addon.format === undefined ? "this CPU doesn't have AVX2" : 'the add-on is for another version of kazu.js';
	}
	return { addon: null, reason };
}

// addon: { run, reduce, stop }, or null; reason: why it's null, for error messages.
export const { addon, reason } = load();
export const SUPPORTED = addon !== null;
