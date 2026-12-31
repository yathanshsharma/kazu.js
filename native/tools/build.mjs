// Builds the add-on for this machine and puts it where kazu looks for it:
//     npm run build:native        (needs Rust, https://rustup.rs)
// Result: native/build/kazu-native-<platform>-<arch>.node

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const native = fileURLToPath(new URL('..', import.meta.url));
execFileSync('cargo', ['build', '--release'], { cwd: native, stdio: 'inherit' });

const built = { win32: 'kazu_native.dll', darwin: 'libkazu_native.dylib' }[process.platform] ?? 'libkazu_native.so';
const name = `kazu-native-${process.platform}-${process.arch}.node`;
mkdirSync(`${native}/build`, { recursive: true });
copyFileSync(`${native}/target/release/${built}`, `${native}/build/${name}`);
console.log(`Built native/build/${name}`);
