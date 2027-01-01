// Makes the npm packages that hold the native add-on, one per platform:
//     npm run pack:native
// It takes the built add-ons from native/build/ and writes a folder per package
// in native/packages/, ready for `npm publish`. It publishes nothing itself.
//
// The packages' version is the one in kazu's own package.json, under
// optionalDependencies. It only changes when the add-on does.

import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

// npm installs a package only where `os`, `cpu` and `libc` fit. glibc is the C
// library of most Linux systems; Alpine has another one, and uses WebAssembly.
export const PLATFORMS = {
	'win32-x64': { title: 'Windows on Intel and AMD', npm: { os: ['win32'], cpu: ['x64'] } },
	'linux-x64': { title: 'Linux on Intel and AMD', npm: { os: ['linux'], cpu: ['x64'], libc: ['glibc'] } },
};

/** Which platform a built add-on is for, from the first bytes of the file. */
export function platformOf(file) {
	// Linux: 0x7f "ELF", and at byte 18 the kind of CPU (62 is x64).
	if (file.length > 20 && file.readUInt32BE(0) === 0x7f454c46) return file.readUInt16LE(18) === 62 ? 'linux-x64' : 'another Linux';
	// Windows: "MZ", at byte 60 the place of the "PE" header, and in it the kind of CPU.
	if (file.length > 64 && file.toString('latin1', 0, 2) === 'MZ') {
		const header = file.readUInt32LE(60);
		if (header + 6 <= file.length && file.readUInt16LE(header + 4) === 0x8664) return 'win32-x64';
		return 'another Windows';
	}
	return 'another system';
}

/** The package.json of one platform's package. */
export function manifest(platform, kazu) {
	const name = `@kazujs/native-${platform}`;
	const main = `kazu-native-${platform}.node`;
	return {
		name,
		version: kazu.optionalDependencies[name],
		description: `The native engine of kazu.js for ${PLATFORMS[platform].title}. Installed by kazu.js itself where it fits.`,
		main,
		files: [main],
		...PLATFORMS[platform].npm,
		publishConfig: { access: 'public' },
		author: kazu.author,
		license: kazu.license,
		repository: { ...kazu.repository, directory: 'native' },
	};
}

const readme = (platform) => `# @kazujs/native-${platform}

The native engine of [kazu.js](https://www.npmjs.com/package/kazu.js) for ${PLATFORMS[platform].title}: a small add-on written in Rust.

You don't need to install this yourself. \`npm install kazu.js\` adds it where it fits, and kazu.js works without it.
The source is in [kazu.js's repository](https://github.com/yathanshsharma/kazu.js/tree/main/native).
`;

/** Writes every package from the add-ons in `build` to `packages`, and returns what it wrote. */
export function writePackages(build, packages) {
	const root = fileURLToPath(new URL('../..', import.meta.url));
	const kazu = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
	// Check them all first, so that a problem leaves no half-finished set.
	const addons = Object.keys(PLATFORMS).map((platform) => {
		const path = `${build}/kazu-native-${platform}.node`;
		let file;
		try {
			file = readFileSync(path);
		} catch {
			throw new Error(`${path} is missing. Download it from the Native workflow's page on GitHub.`);
		}
		if (platformOf(file) !== platform) throw new Error(`${path} is for ${platformOf(file)}, not ${platform}.`);
		return { platform, path, sha256: createHash('sha256').update(file).digest('hex') };
	});
	rmSync(packages, { recursive: true, force: true });
	return addons.map(({ platform, path, sha256 }) => {
		const folder = `${packages}/native-${platform}`;
		const json = manifest(platform, kazu);
		mkdirSync(folder, { recursive: true });
		copyFileSync(path, `${folder}/${json.main}`);
		copyFileSync(`${root}/LICENSE`, `${folder}/LICENSE`);
		writeFileSync(`${folder}/README.md`, readme(platform));
		writeFileSync(`${folder}/package.json`, `${JSON.stringify(json, null, 2)}\n`);
		return { name: json.name, version: json.version, folder, sha256 };
	});
}

// Only when started as a program, not when a test imports it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const native = fileURLToPath(new URL('..', import.meta.url)).replaceAll('\\', '/');
	try {
		for (const { name, version, folder, sha256 } of writePackages(`${native}build`, `${native}packages`)) {
			console.log(`${name} ${version}\n  ${folder}\n  add-on's SHA-256: ${sha256}`);
		}
	} catch (err) {
		console.error(err.message);
		process.exitCode = 1;
	}
}
