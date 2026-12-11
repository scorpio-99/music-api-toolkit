// Keeps the documentation true to the built package, in two steps:
// 1. every ```ts block of README.md and docs/*.md compiles, each block as a module of its own,
//    against the package as a consumer installs it (resolved through its `exports`), strict, with
//    `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`; the blocks may use Node's types
//    and the DOM lib, as an application does;
// 2. the `## Exports` section of each module page (`docs/<entry>.md`, one per entry point) lists
//    exactly the names that entry exports, as `- \`Name\`, \`Other\`: …` lines.
// Run after `npm run build`. No network, no shell.
import { spawnSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const require = createRequire(import.meta.url);
const ts = require('typescript');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

let failed = false;
function fail(message) {
	console.error(`check:docs: ${message}`);
	failed = true;
}

const pages = [
	join(root, 'README.md'),
	...readdirSync(join(root, 'docs'))
		.filter((name) => name.endsWith('.md'))
		.sort()
		.map((name) => join(root, 'docs', name)),
];

// Step 1. The code blocks.
const scratch = mkdtempSync(join(tmpdir(), 'check-docs-'));
try {
	const blocks = join(scratch, 'blocks');
	mkdirSync(blocks);
	mkdirSync(join(scratch, 'node_modules'));
	// A junction needs no privilege on Windows; elsewhere it is an ordinary symlink.
	symlinkSync(root, join(scratch, 'node_modules', pkg.name), 'junction');
	let count = 0;
	for (const page of pages) {
		const lines = readFileSync(page, 'utf8').split('\n');
		let open = null;
		let start = 0;
		let body = [];
		lines.forEach((line, index) => {
			const fence = /^\s*```(\S*)\s*$/.exec(line);
			if (fence === null) {
				if (open !== null) body.push(line);
				return;
			}
			if (open === null) {
				open = fence[1];
				start = index + 1;
				body = [];
				return;
			}
			if (open === 'ts' || open === 'typescript') {
				count += 1;
				const name = `${basename(page, '.md')}_L${String(start)}.ts`;
				const origin = relative(root, page).replaceAll('\\', '/');
				writeFileSync(
					join(blocks, name),
					`// ${origin}:${String(start)}\nexport {};\n${body.join('\n')}\n`,
				);
			}
			open = null;
		});
		if (open !== null)
			fail(`${relative(root, page)}: a code fence opened at line ${String(start)} is never closed`);
	}
	if (count === 0) fail('no ```ts block found; the extraction is broken');

	const project = {
		compilerOptions: {
			strict: true,
			exactOptionalPropertyTypes: true,
			noUncheckedIndexedAccess: true,
			noEmit: true,
			skipLibCheck: true,
			target: 'es2022',
			module: 'esnext',
			moduleResolution: 'bundler',
			lib: ['es2022', 'dom'],
			types: ['node'],
			typeRoots: [join(root, 'node_modules', '@types')],
		},
		include: ['blocks/*.ts'],
	};
	writeFileSync(join(scratch, 'tsconfig.json'), JSON.stringify(project, null, '\t'));
	const result = spawnSync(
		process.execPath,
		[require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'],
		{
			cwd: scratch,
			encoding: 'utf8',
		},
	);
	if (result.error) fail(`could not run tsc: ${result.error.message}`);
	else if (result.status !== 0) {
		// Each block file starts with its origin, so a diagnostic names the page and line.
		const origins = new Map(
			readdirSync(blocks).map((name) => [
				name,
				readFileSync(join(blocks, name), 'utf8').split('\n')[0].slice(3),
			]),
		);
		const report = result.stdout.replace(
			/blocks\/([\w.-]+\.ts)\((\d+),(\d+)\)/g,
			(_, name, line, column) => {
				const [file, first] = (origins.get(name) ?? `${name}:2`).split(':');
				return `${file}:${String(Number(first) + Number(line) - 2)}:${column}`;
			},
		);
		fail(`a code block does not compile:\n${report}`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

// Step 2. The export lists.
const entries = Object.entries(pkg.exports)
	.filter(([key]) => key !== '.' && key !== './package.json')
	.map(([key, target]) => [key.slice(2), join(root, target.import.types)]);
const program = ts.createProgram(
	entries.map(([, file]) => file),
	{
		strict: true,
		noEmit: true,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		types: [],
	},
);
const checker = program.getTypeChecker();
for (const [entry, file] of entries) {
	const source = program.getSourceFile(file);
	const moduleSymbol = source === undefined ? undefined : checker.getSymbolAtLocation(source);
	if (moduleSymbol === undefined) {
		fail(`cannot read the exports of ${relative(root, file)}; run \`npm run build\` first`);
		continue;
	}
	const exported = checker.getExportsOfModule(moduleSymbol).map((symbol) => symbol.name);
	const pagePath = join('docs', `${entry}.md`);
	let page;
	try {
		page = readFileSync(join(root, pagePath), 'utf8');
	} catch {
		fail(`the entry point ./${entry} has no page ${pagePath}`);
		continue;
	}
	const at = page.search(/^## Exports\s*$/m);
	if (at < 0) {
		fail(`${pagePath} has no "## Exports" section`);
		continue;
	}
	const section = page.slice(at).split(/\n## /)[0];
	const listed = new Set();
	for (const line of section.split('\n')) {
		const names = /^- ((?:`[A-Za-z_$][\w$]*`(?:, )?)+):/.exec(line)?.[1];
		if (names !== undefined) for (const name of names.matchAll(/`([^`]+)`/g)) listed.add(name[1]);
	}
	const missing = exported.filter((name) => !listed.has(name)).sort();
	const extra = [...listed].filter((name) => !exported.includes(name)).sort();
	if (missing.length > 0) fail(`${pagePath}: exported but not listed under Exports: ${missing.join(', ')}`);
	if (extra.length > 0) fail(`${pagePath}: listed under Exports but not exported: ${extra.join(', ')}`);
}

if (failed) {
	console.error('check:docs: failed.');
	process.exit(1);
}
