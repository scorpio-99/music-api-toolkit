// Checks the built declaration files the way a consumer meets them, in three steps:
// 1. the declarations (the `.d.ts` an ES module meets and the `.d.cts` a CommonJS module meets)
//    compile strict, without skipping library checks, with neither the DOM lib nor Node's types;
// 2. a consumer project (`fixtures/consumer.ts`) compiles against the package with
//    `exactOptionalPropertyTypes`: a possibly-undefined value passes into every optional field;
// 3. every named type a public declaration refers to is exported from some entry point.
// The files are collected here, not by a shell glob, so the script runs the same without a
// POSIX shell.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const require = createRequire(import.meta.url);

let declarations;
try {
	declarations = readdirSync(dist)
		.filter((name) => name.endsWith('.d.ts') || name.endsWith('.d.cts'))
		.sort()
		.map((name) => join('dist', name));
} catch {
	declarations = [];
}
if (declarations.length === 0) {
	console.error('typecheck:dist: no dist/*.d.ts or *.d.cts found; run `npm run build` first.');
	process.exit(1);
}

// The installed compiler's entry script, run by this Node: no `.bin` shim, no shell.
const tsc = require.resolve('typescript/bin/tsc');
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

function compile(step, files, extra = []) {
	const result = spawnSync(process.execPath, [tsc, ...flags, ...extra, ...files], {
		cwd: root,
		stdio: 'inherit',
	});
	if (result.error) {
		console.error(`typecheck:dist: could not run tsc: ${result.error.message}`);
		process.exit(1);
	}
	if (result.status !== 0) {
		console.error(`typecheck:dist: ${step} failed.`);
		process.exit(result.status ?? 1);
	}
}

compile(
	'the ES module declarations',
	declarations.filter((name) => name.endsWith('.d.ts')),
);
// A `.d.cts` imports its chunks as `.cjs`, which only Node's resolution maps to a `.d.cts`.
compile(
	'the CommonJS declarations',
	declarations.filter((name) => name.endsWith('.d.cts')),
	['--module', 'node16', '--moduleResolution', 'node16'],
);
// Resolved through the package's own `exports`, as a consumer's import is.
compile(
	'the consumer fixture',
	[join('scripts', 'fixtures', 'consumer.ts')],
	['--exactOptionalPropertyTypes'],
);

// Step 3. Names a public declaration refers to that no entry point exports (every name is unique
// package-wide). Each one is a type a consumer can meet in a signature and cannot name. The list
// may only shrink: a leak not on it fails, and so does an entry that no longer leaks.
const KNOWN_LEAKS = new Set([]);

const ts = require('typescript');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
/** The ESM declaration file of every entry point, from the package's `exports`. */
const entries = Object.values(pkg.exports)
	.filter((target) => typeof target === 'object' && target?.import?.types !== undefined)
	.map((target) => join(root, target.import.types));

const program = ts.createProgram(entries, {
	strict: true,
	noEmit: true,
	target: ts.ScriptTarget.ES2022,
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	lib: ['lib.es2022.d.ts'],
	types: [],
});
const checker = program.getTypeChecker();

function resolved(symbol) {
	return symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias
		? checker.getAliasedSymbol(symbol)
		: symbol;
}

/** Every symbol some entry point exports, followed through re-exports. */
const exported = new Set();
for (const file of entries) {
	const source = program.getSourceFile(file);
	const moduleSymbol = source === undefined ? undefined : checker.getSymbolAtLocation(source);
	if (moduleSymbol === undefined) {
		console.error(`typecheck:dist: cannot read the exports of ${relative(root, file)}.`);
		process.exit(1);
	}
	for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
		exported.add(resolved(symbol));
	}
}

function isDistDeclaration(declaration) {
	const source = declaration.getSourceFile();
	// TypeScript spells file names with forward slashes on every platform, `dist` is the platform's.
	const inDist = source.fileName.startsWith(dist.replaceAll('\\', '/'));
	return !program.isSourceFileDefaultLibrary(source) && inDist;
}

const leaks = new Set();
/** Records a referenced symbol that is declared in the package and exported by no entry. */
function check(symbol) {
	const target = resolved(symbol);
	if (target === undefined || exported.has(target)) return;
	if (target.flags & ts.SymbolFlags.TypeParameter) return;
	const found = target.getDeclarations() ?? [];
	if (found.length === 0 || !found.every(isDistDeclaration)) return;
	// A member of an exported enum is reachable through its parent.
	if (found.some((declaration) => ts.isEnumMember(declaration))) return;
	leaks.add(target.getName());
}

function walk(node) {
	if (ts.isTypeReferenceNode(node)) {
		check(checker.getSymbolAtLocation(node.typeName));
	} else if (ts.isExpressionWithTypeArguments(node)) {
		check(checker.getSymbolAtLocation(node.expression));
	} else if (ts.isTypeQueryNode(node)) {
		check(checker.getSymbolAtLocation(node.exprName));
	}
	ts.forEachChild(node, walk);
}

const walked = new Set();
for (const symbol of exported) {
	for (const declaration of symbol.getDeclarations() ?? []) {
		if (!isDistDeclaration(declaration) || walked.has(declaration)) continue;
		walked.add(declaration);
		walk(declaration);
	}
}

const unexpected = [...leaks.keys()].filter((key) => !KNOWN_LEAKS.has(key)).sort();
const fixed = [...KNOWN_LEAKS].filter((key) => !leaks.has(key)).sort();
if (unexpected.length > 0) {
	console.error('typecheck:dist: public declarations refer to types no entry point exports:');
	for (const key of unexpected) console.error(`  ${key}`);
}
if (fixed.length > 0) {
	console.error('typecheck:dist: no longer leaking, take them off KNOWN_LEAKS:');
	for (const key of fixed) console.error(`  ${key}`);
}
process.exit(unexpected.length > 0 || fixed.length > 0 ? 1 : 0);
