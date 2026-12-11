import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
	withTimeout,
	type AbortSignalLike,
	type FetchInitLike,
	type FetchLike,
	type FetchResponseLike,
	type PlatformAbortSignal,
} from '../../src/core/index';

// The published declarations must compile in a project with neither the DOM lib nor Node's
// types. The authority is `npm run typecheck:dist`, which compiles the built declarations
// without either. The `expectTypeOf` cases are checked by `npm run typecheck` (vitest run does
// not evaluate them); the scan below is the early warning vitest itself can enforce.

const SRC = join(import.meta.dirname, '..', '..', 'src');

/** Platform globals that exist as TYPES only where a platform lib declares them. */
const PLATFORM_TYPES = [
	'AbortSignal',
	'Response',
	'Headers',
	'Request',
	'RequestInit',
	'URL',
	'URLSearchParams',
	'CryptoKey',
	'SubtleCrypto',
	'Buffer',
	'NodeJS',
	'TextEncoder',
	'TextDecoder',
	'ReadableStream',
	'Blob',
	'FormData',
	'BufferSource',
	'DOMException',
	'EventTarget',
];

/** A type position: after `:`, `<`, `|`, `&`, `(`, `,`, `=`, `[`, or one of the type keywords. A
 *  call (`URL(`) is a value, not a type. */
const TYPE_POSITION = new RegExp(
	`(?:[:<|&(,=[]\\s*|\\b(?:as|extends|implements|satisfies|typeof|keyof|readonly)\\s+)(?:${PLATFORM_TYPES.join('|')})\\b(?!\\s*\\()`,
);

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
	});
}

/** Comments and string/template literals blanked: only code is left to match against. */
function codeOnly(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/.*$/gm, '')
		.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, "''");
}

describe('public types', () => {
	it('the scan finds a platform type in every type position it names, and no value use', () => {
		for (const line of [
			'let a: URL;',
			'type B = Map<string, Response>;',
			'type C = readonly URL[];',
			'const d = x satisfies Response;',
			'class E implements EventTarget {}',
			'type F = [URL, number];',
			'type G = string | ReadableStream;',
			'const h = y as Blob;',
		]) {
			expect(TYPE_POSITION.test(line), line).toBe(true);
		}
		for (const line of [
			'const a = new URL(base);',
			'const b = URL(base);',
			'new TextEncoder().encode(x);',
		]) {
			expect(TYPE_POSITION.test(line), line).toBe(false);
		}
	});

	it('names no platform-only global type in a type position of src/', () => {
		const pattern = TYPE_POSITION;
		const leaks = sourceFiles(SRC).flatMap((file) =>
			codeOnly(readFileSync(file, 'utf8'))
				.split('\n')
				.flatMap((line, index) =>
					pattern.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [],
				),
		);
		expect(leaks).toEqual([]);
	});

	it('accepts the platform fetch as FetchLike without a cast', () => {
		expectTypeOf(globalThis.fetch).toExtend<FetchLike>();
	});

	it('accepts a fetch written against the structural types alone', () => {
		const handWritten = async (
			_url: string,
			_init?: { headers?: Record<string, string>; signal?: AbortSignalLike },
		): Promise<FetchResponseLike> => ({
			ok: true,
			status: 200,
			headers: { get: () => null },
			json: async () => null,
			text: async () => '',
		});
		expectTypeOf(handWritten).toExtend<FetchLike>();
	});

	it('resolves the signal to the platform type, which satisfies the structural one', () => {
		expectTypeOf<PlatformAbortSignal>().toEqualTypeOf<AbortSignal>();
		expectTypeOf<PlatformAbortSignal>().toExtend<AbortSignalLike>();
		expectTypeOf<FetchInitLike['signal']>().toEqualTypeOf<PlatformAbortSignal | undefined>();
		expectTypeOf(withTimeout<void>)
			.parameter(1)
			.parameter(0)
			.toEqualTypeOf<PlatformAbortSignal>();
	});
});
