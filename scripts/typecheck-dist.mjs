// Type-checks the built declaration files the way a consumer's compiler reads them: strict,
// without skipping library checks, with neither the DOM lib nor Node's types. The files are
// collected here, not by a shell glob, so the script runs the same without a POSIX shell.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

let declarations;
try {
	declarations = readdirSync(dist)
		.filter((name) => name.endsWith('.d.ts'))
		.sort()
		.map((name) => join('dist', name));
} catch {
	declarations = [];
}
if (declarations.length === 0) {
	console.error('typecheck:dist: no dist/*.d.ts found; run `npm run build` first.');
	process.exit(1);
}

// The installed compiler's entry script, run by this Node: no `.bin` shim, no shell.
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const flags = [
	'--ignoreConfig',
	'--noEmit',
	'--strict',
	'--target',
	'es2022',
	'--lib',
	'es2022',
	'--module',
	'esnext',
	'--moduleResolution',
	'bundler',
	'--skipLibCheck',
	'false',
];
const result = spawnSync(process.execPath, [tsc, ...flags, ...declarations], { cwd: root, stdio: 'inherit' });
if (result.error) {
	console.error(`typecheck:dist: could not run tsc: ${result.error.message}`);
	process.exit(1);
}
process.exit(result.status ?? 1);
