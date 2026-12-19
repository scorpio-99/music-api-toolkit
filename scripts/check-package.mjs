// Checks the package the way a consumer installs it, from the tarball `npm pack` writes:
// 1. the tarball holds the manifest, README, LICENSE, CHANGELOG and the build, nothing else;
// 2. unpacked as `node_modules/music-api-toolkit` of a scratch project, every entry point of
//    `exports` loads with `require()` and with `import()`, both formats export the same names, no
//    entry has a default export, a path outside `exports` is refused, core's classes and
//    functions are the same objects through the root and through `/core`, and the error guards
//    recognise an error made by the other format;
// 3. TypeScript resolves every entry point the three ways a consumer's compiler does (`node16`
//    from a CommonJS file, which reads the `.d.cts`; `node16` from an ES module; `bundler`), strict,
//    with `exactOptionalPropertyTypes` and without skipping library checks, and the consumer
//    fixture compiles against the tarball in each of them;
// 4. the platform's `crypto.subtle` (DOM lib) is accepted where a token signer takes one;
// 5. every script in examples/ loads against the tarball and, given no arguments, prints its usage
//    and exits with 2, without a request (the platform `fetch` throws).
// Run after `npm run build`; it packs without running `prepack`. No network, no shell.
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const NAME = pkg.name;

function fail(message) {
	console.error(`check:package: ${message}`);
	process.exitCode = 1;
}

function run(step, command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: 'utf8', ...options });
	if (result.error) {
		console.error(`check:package: ${step}: could not run ${command}: ${result.error.message}`);
		process.exit(1);
	}
	if (result.status !== 0) {
		console.error(`check:package: ${step} failed.`);
		if (result.stdout) console.error(result.stdout);
		if (result.stderr) console.error(result.stderr);
		process.exit(result.status ?? 1);
	}
	return result.stdout;
}

/** A NUL-terminated text field of a tar header. */
function text(header, start, length) {
	return header
		.subarray(start, start + length)
		.toString('utf8')
		.replace(/\0[\s\S]*$/, '');
}

/** The files of a gzipped tar archive (ustar, as npm writes it): name → contents. */
function untar(gzipped) {
	const archive = gunzipSync(gzipped);
	const files = new Map();
	let offset = 0;
	while (offset + 512 <= archive.length) {
		const header = archive.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const field = text.bind(null, header);
		const prefix = field(345, 155);
		const name = prefix === '' ? field(0, 100) : `${prefix}/${field(0, 100)}`;
		const size = Number.parseInt(field(124, 12).trim() || '0', 8);
		const type = field(156, 1);
		offset += 512;
		if (type === '0' || type === '') files.set(name, archive.subarray(offset, offset + size));
		offset += Math.ceil(size / 512) * 512;
	}
	return files;
}

/** What the tarball may hold: the manifest, README, LICENSE, CHANGELOG and the build without
 *  source maps. */
function shipped(path) {
	return (
		['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md'].includes(path) ||
		/^dist\/[\w-]+\.(?:js|cjs|d\.ts|d\.cts)$/.test(path)
	);
}

const scratch = mkdtempSync(join(tmpdir(), 'check-package-'));
// On exit, not in a `finally`: `run` ends the process, which skips one.
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

// 1. Pack. `npm_execpath` is npm's own entry script when this runs as an npm script.
const npm = process.env.npm_execpath;
// `npm publish --dry-run` hands its flag down to this process; the tarball is needed even then.
const packArgs = ['pack', '--ignore-scripts', '--json', '--dry-run=false', '--pack-destination', scratch];
const packed = JSON.parse(
	npm !== undefined && npm.endsWith('.js')
		? run('npm pack', process.execPath, [npm, ...packArgs], { cwd: root })
		: run('npm pack', 'npm', packArgs, { cwd: root, shell: process.platform === 'win32' }),
)[0];
const listed = packed.files.map((file) => file.path).sort();
for (const path of listed.filter((path) => !shipped(path))) fail(`unexpected file in the tarball: ${path}`);
for (const required of ['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md']) {
	if (!listed.includes(required)) fail(`the tarball lacks ${required}`);
}

// The entry points and every file `exports` names.
const entries = Object.entries(pkg.exports).filter(([key]) => key !== './package.json');
const targets = new Set(['package.json']);
for (const [, target] of entries) {
	for (const condition of ['import', 'require']) {
		targets.add(target[condition].types.replace(/^\.\//, ''));
		targets.add(target[condition].default.replace(/^\.\//, ''));
	}
}
for (const target of targets)
	if (!listed.includes(target)) fail(`exports names ${target}, not in the tarball`);

// 2. Unpack into a scratch project.
const consumer = join(scratch, 'consumer');
const installed = join(consumer, 'node_modules', NAME);
for (const [name, contents] of untar(readFileSync(join(scratch, packed.filename)))) {
	const path = join(installed, name.replace(/^package\//, ''));
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}
writeFileSync(join(consumer, 'package.json'), '{ "private": true, "type": "module" }\n');

const specifiers = entries.map(([key]) => (key === '.' ? NAME : `${NAME}/${key.slice(2)}`));
const probe = `
	import { createRequire } from 'node:module';
	const require = createRequire(import.meta.url);
	const problems = [];
	for (const id of ${JSON.stringify(specifiers)}) {
		const esm = await import(id);
		const cjs = require(id);
		const esmNames = Object.keys(esm).sort();
		const cjsNames = Object.keys(cjs).filter((name) => name !== '__esModule').sort();
		if (esmNames.length === 0) problems.push(id + ': exports nothing');
		if (JSON.stringify(esmNames) !== JSON.stringify(cjsNames)) problems.push(id + ': ESM and CommonJS export different names');
		if ('default' in esm || 'default' in cjs) problems.push(id + ': has a default export');
	}
	// Two copies of the package in one process (an ES module app, a CommonJS dependency): the
	// classes differ, the guards must not.
	const esmRoot = await import(${JSON.stringify(NAME)});
	const cjsRoot = require(${JSON.stringify(NAME)});
	for (const [made, guards] of [[new cjsRoot.ConfigError('x'), esmRoot], [new esmRoot.ConfigError('x'), cjsRoot]]) {
		if (!guards.isConfigError(made) || !guards.isMusicApiError(made)) problems.push('an error guard fails across the two formats');
	}
	for (const format of ['import', 'require']) {
		const load = format === 'import' ? (id) => import(id) : async (id) => require(id);
		const root = await load(${JSON.stringify(NAME)});
		const core = await load(${JSON.stringify(`${NAME}/core`)});
		for (const name of Object.keys(core)) {
			if (name in root && root[name] !== core[name]) problems.push(format + ': ' + name + ' differs between the root and /core');
		}
		try {
			await load(${JSON.stringify(`${NAME}/dist/index.js`)});
			problems.push(format + ': a path outside exports loads');
		} catch (error) {
			if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') problems.push(format + ': a path outside exports fails with ' + error.code);
		}
	}
	if (require(${JSON.stringify(`${NAME}/package.json`)}).version !== ${JSON.stringify(pkg.version)}) problems.push('package.json: wrong version');
	if (problems.length > 0) { console.error(problems.join('\\n')); process.exit(1); }
`;
writeFileSync(join(consumer, 'probe.mjs'), probe);
run('loading every entry point', process.execPath, ['probe.mjs'], { cwd: consumer });

// 3. Types, the three ways a consumer's compiler resolves them.
const imports = specifiers.map((id, index) => `import * as entry${index} from '${id}';`).join('\n');
const uses = `export const entries = [${specifiers.map((_, index) => `entry${index}`).join(', ')}];\n`;
const errorCheck = `export function messageOf(error: unknown): string {\n\treturn entry0.isMusicApiError(error) ? error.message : '';\n}\n`;
writeFileSync(
	join(consumer, 'entries.cts'),
	`${imports}\n${uses}${errorCheck}import manifest = require('${NAME}/package.json');\nexport const version: string = manifest.version;\n`,
);
writeFileSync(join(consumer, 'entries.mts'), `${imports}\n${uses}${errorCheck}`);
writeFileSync(join(consumer, 'entries.ts'), `${imports}\n${uses}${errorCheck}`);
const fixture = join(root, 'scripts', 'fixtures', 'consumer.ts');
copyFileSync(fixture, join(consumer, 'fixture.cts'));
copyFileSync(fixture, join(consumer, 'fixture.mts'));
copyFileSync(fixture, join(consumer, 'fixture.ts'));
writeFileSync(
	join(consumer, 'subtle.ts'),
	`import { signAppleMusicDeveloperToken, type AppleMusicSubtleCrypto } from '${NAME}/apple-music';\n` +
		'export const subtle: AppleMusicSubtleCrypto = crypto.subtle;\n' +
		"export const token = signAppleMusicDeveloperToken({ teamId: 'TEAM000001', keyId: 'KEY0000001', privateKeyPem: '', expiresInMs: 60_000, subtle: crypto.subtle });\n",
);

// One project file per resolution mode: `types: []` keeps every ambient type out, so the
// declarations must stand on the ES2022 library alone.
const tsc = require.resolve('typescript/bin/tsc');
function compile(step, name, options, files) {
	const project = {
		compilerOptions: {
			strict: true,
			exactOptionalPropertyTypes: true,
			noUncheckedIndexedAccess: true,
			skipLibCheck: false,
			noEmit: true,
			target: 'es2022',
			lib: ['es2022'],
			types: [],
			...options,
		},
		files,
	};
	writeFileSync(join(consumer, `tsconfig.${name}.json`), JSON.stringify(project, null, '\t'));
	run(step, process.execPath, [tsc, '-p', `tsconfig.${name}.json`], { cwd: consumer });
}
const node16 = { module: 'node16', moduleResolution: 'node16' };
compile('types under node16 from CommonJS (.d.cts)', 'cjs', { ...node16, resolveJsonModule: true }, [
	'entries.cts',
	'fixture.cts',
]);
compile('types under node16 from an ES module (.d.ts)', 'esm', node16, ['entries.mts', 'fixture.mts']);
const bundler = { module: 'esnext', moduleResolution: 'bundler' };
compile('types under bundler resolution', 'bundler', bundler, ['entries.ts', 'fixture.ts']);
compile('the platform crypto.subtle (DOM lib)', 'dom', { ...bundler, lib: ['es2022', 'dom'] }, ['subtle.ts']);

// 5. The examples.
writeFileSync(
	join(consumer, 'no-network.mjs'),
	"globalThis.fetch = () => { throw new Error('an example sent a request while printing its usage'); };\n",
);
const examples = readdirSync(join(root, 'examples')).filter((name) => name.endsWith('.mjs'));
if (examples.length === 0) fail('no example found in examples/');
for (const example of examples) {
	copyFileSync(join(root, 'examples', example), join(consumer, example));
	const result = spawnSync(process.execPath, ['--import', './no-network.mjs', example], {
		cwd: consumer,
		encoding: 'utf8',
	});
	const output = `${result.stdout}${result.stderr}`;
	if (result.status !== 2 || !/^Usage: /m.test(output)) {
		fail(
			`examples/${example} without arguments: exit ${String(result.status)}, expected 2 and its usage:\n${output}`,
		);
	}
}

if (process.exitCode === 1) console.error('check:package: failed.');
