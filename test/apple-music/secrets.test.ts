import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
	AppleMusicError,
	AppleMusicRateLimitError,
	createAppleMusicClient,
	isAppleMusicError,
} from '../../src/apple-music/index';
import type { AppleMusicClientConfig, AppleMusicTokenRequest } from '../../src/apple-music/index';
import { NetworkError, ParseError } from '../../src/core/index';
import type { FetchLike } from '../../src/core/index';
import { fakeResponse, unhandledRejectionsOf } from '../core/helpers';
import { album, apiResponse, errorBody, fakeFetch, page, recordingLogger, testClient } from './fixtures';

const TOKEN = 'TOKEN-SECRET-abc123.payload-ZZZ.sig-QQQ';
const OLD_TOKEN = 'TOKEN-OLDER-def456.payload-YYY.sig-PPP';

/** Every string reachable from `value` (own properties of any kind, the cause chain, the
 *  stack) plus what a logger or a crash reporter would print of it. */
function everyString(value: unknown): string[] {
	const found: string[] = [];
	const seen = new Set<unknown>();
	function walk(entry: unknown): void {
		if (typeof entry === 'string') {
			found.push(entry);
			return;
		}
		if (entry === null || typeof entry !== 'object' || seen.has(entry)) return;
		seen.add(entry);
		for (const name of Reflect.ownKeys(entry)) {
			found.push(String(name));
			walk((entry as Record<string | symbol, unknown>)[name]);
		}
	}
	walk(value);
	found.push(String(value), inspect(value, { depth: Infinity, showHidden: true }));
	try {
		found.push(JSON.stringify(value) ?? '');
	} catch {
		// Not serialisable: nothing to read there.
	}
	return found;
}

function expectNoToken(value: unknown, ...tokens: string[]): void {
	for (const text of everyString(value)) {
		for (const token of tokens) expect(text).not.toContain(token);
	}
}

/** A server (a gateway, a debugging proxy) that quotes the `Authorization` header back. */
function echoing(status: number, headers?: Record<string, string>): FetchLike {
	return async (_url, init) => {
		const sent = init?.headers?.Authorization ?? '';
		return fakeResponse({
			status,
			headers,
			body: { errors: [{ code: `x-${sent}`, title: `Bad token ${sent}`, detail: `you sent ${sent}` }] },
		});
	};
}

/** What a fetch built on an HTTP library may throw: the request headers quoted in the message
 *  and down the cause chain. */
function leakyFailure(token: string): Error {
	const inner = new Error(`connect failed, Authorization: Bearer ${token}`);
	const middle = new Error(`request aborted ${token}`, { cause: inner });
	return new TypeError(`fetch failed with Bearer ${token}`, { cause: middle });
}

const CREDENTIALS: [string, Partial<AppleMusicClientConfig>][] = [
	['a static token', { token: TOKEN }],
	['a supplied token', { getToken: async () => TOKEN }],
];

describe('apple-music secrets: a token quoted in an error body', () => {
	it.each(
		CREDENTIALS.flatMap(([label, credentials]) =>
			[400, 401, 403, 429, 500].map((status) => [status, label, credentials] as const),
		),
	)('never reaches the error of an HTTP %i with %s', async (status, _label, credentials) => {
		const logger = recordingLogger();
		const client = testClient(echoing(status, { 'retry-after': '99999' }), {
			...credentials,
			logger,
			retry: { attempts: 1 },
		});
		const error: unknown = await client.getAlbum('1').catch((caught: unknown) => caught);
		expect(isAppleMusicError(error)).toBe(true);
		expectNoToken(error, TOKEN);
		expect(error).toMatchObject({
			message: `apple-music: HTTP ${String(status)} (x-Bearer [redacted]) Bad token Bearer [redacted] on /albums/1`,
			code: 'x-Bearer [redacted]',
			title: 'Bad token Bearer [redacted]',
			detail: 'you sent Bearer [redacted]',
		});
		// The log line carries the code the body named.
		expect(logger.warn).toHaveBeenCalled();
		expectNoToken([logger.warn.mock.calls, logger.debug.mock.calls], TOKEN);
	});

	it('removes the token from code, title and detail in the spellings redactText knows', async () => {
		const base64 = Buffer.from(TOKEN).toString('base64');
		const fake = fakeFetch([
			{
				status: 400,
				body: errorBody(
					`C-${encodeURIComponent(TOKEN)}`,
					`Header was Authorization: Bearer ${TOKEN}`,
					`echo ${base64} end`,
				),
			},
		]);
		const error = (await testClient(fake.fetch, { token: TOKEN })
			.getAlbum('1')
			.catch((caught: unknown) => caught)) as AppleMusicError;
		expect(error).toBeInstanceOf(AppleMusicError);
		expect(error.detail).toBe('echo [redacted] end');
		expect(error.detail).not.toContain(base64);
		expect(error.code).not.toContain(encodeURIComponent(TOKEN));
		expectNoToken(error, TOKEN, base64, encodeURIComponent(TOKEN));
	});

	it('cuts code, title and detail to 200 characters, after the redaction', async () => {
		const logger = recordingLogger();
		// The token straddles the limit: cut first, its front half would be left in the text.
		const long = `${'x'.repeat(190)}${TOKEN}${'y'.repeat(5000)}`;
		const fake = fakeFetch([{ status: 400, body: errorBody(long, long, long, '400') }]);
		const error = (await testClient(fake.fetch, { token: TOKEN, logger })
			.getAlbum('1')
			.catch((caught: unknown) => caught)) as AppleMusicError;
		const cut = `${'x'.repeat(190)}[redacted]`;
		expect(error).toMatchObject({
			code: cut,
			title: cut,
			detail: cut,
			message: `apple-music: HTTP 400 (${cut}) ${cut} on /albums/1`,
		});
		expect(logger.warn).toHaveBeenCalledWith('apple-music: request failed', {
			status: 400,
			code: cut,
			path: '/albums/1',
		});
	});

	it('still removes a token the client has replaced since', async () => {
		let sent = 0;
		const fetch: FetchLike = async (_url, init) => {
			sent++;
			// The first answer rejects the old token; the second, to the renewed request, is a
			// late complaint that quotes the OLD one.
			if (sent === 1) return apiResponse({ status: 401 });
			expect(init?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
			return fakeResponse({
				status: 400,
				body: errorBody('40000', `Earlier token ${OLD_TOKEN} and ${TOKEN}`, 'none'),
			});
		};
		const getToken = (request: AppleMusicTokenRequest): string =>
			request.reason === 'unauthorized' ? TOKEN : OLD_TOKEN;
		const error: unknown = await testClient(fetch, { getToken })
			.getAlbum('1')
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AppleMusicError);
		expect((error as AppleMusicError).title).toBe('Earlier token [redacted] and [redacted]');
		expectNoToken(error, TOKEN, OLD_TOKEN);
	});

	it('keeps a bounded number of earlier tokens', async () => {
		const tokens = Array.from(
			{ length: 12 },
			(_, index) => `TOKEN-NUMBER-${String(index).padStart(4, '0')}`,
		);
		let asked = 0;
		let quoted = '';
		const fetch: FetchLike = async () =>
			quoted === ''
				? apiResponse({ status: 401 })
				: fakeResponse({ status: 400, body: errorBody('40000', quoted, 'none') });
		const client = testClient(fetch, { getToken: () => tokens[asked++] as string });
		// Eleven rejected tokens later the twelfth is held.
		for (let round = 0; round < 11; round++) await client.getAlbum(String(round)).catch(() => {});
		expect(asked).toBe(12);
		quoted = tokens.join(' ');
		const error = (await client.getAlbum('last').catch((caught: unknown) => caught)) as AppleMusicError;
		// The newest eight are replaced; the four oldest have aged out of the record.
		expect(error.title).toBe([...tokens.slice(0, 4), ...Array<string>(8).fill('[redacted]')].join(' '));
	});
});

describe('apple-music secrets: a token quoted by the fetch implementation', () => {
	it.each(CREDENTIALS)(
		'never reaches a NetworkError or its causes with %s',
		async (_label, credentials) => {
			const fetch: FetchLike = async () => {
				throw leakyFailure(TOKEN);
			};
			const error: unknown = await testClient(fetch, credentials)
				.getAlbum('1')
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(NetworkError);
			expectNoToken(error, TOKEN);
			const cause = (error as NetworkError).cause as Error & { cause: Error & { cause: Error } };
			// What is not the secret stays readable, down the chain.
			expect(cause.message).toMatch(/^fetch failed with .*\[redacted\]$/);
			expect(cause.name).toBe('TypeError');
			expect(cause.cause.message).toBe('request aborted [redacted]');
			expect(cause.cause.cause.message).toMatch(/^connect failed, Authorization: .*\[redacted\]$/);
		},
	);

	it('never reaches it through a rejection that is a bare string', async () => {
		const fetch: FetchLike = async (_url, init) => {
			// eslint-disable-next-line @typescript-eslint/only-throw-error
			throw `refused ${init?.headers?.Authorization ?? ''}`;
		};
		const error: unknown = await testClient(fetch, { token: TOKEN })
			.getAlbum('1')
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(NetworkError);
		expect((error as NetworkError).cause).toMatch(/^refused .*\[redacted\]$/);
		expectNoToken(error, TOKEN);
	});

	it('never reaches it through a body read that fails, nor through a body that is not JSON', async () => {
		const failing: FetchLike = async () => ({
			...fakeResponse(),
			text: async () => {
				throw leakyFailure(TOKEN);
			},
		});
		const broken: unknown = await testClient(failing, { token: TOKEN })
			.getAlbum('1')
			.catch((caught: unknown) => caught);
		expect(broken).toBeInstanceOf(NetworkError);
		expectNoToken(broken, TOKEN);

		const echo: FetchLike = async (_url, init) =>
			fakeResponse({ text: `${init?.headers?.Authorization ?? ''} is not JSON` });
		const unparsed: unknown = await testClient(echo, { token: TOKEN })
			.getAlbum('1')
			.catch((caught: unknown) => caught);
		expect(unparsed).toBeInstanceOf(ParseError);
		expectNoToken(unparsed, TOKEN);
	});

	it('reads a header bag that throws as "no Retry-After" instead of passing its error on', async () => {
		const fetch: FetchLike = async () => ({
			...fakeResponse({ status: 500, body: errorBody('50000', 'Server Error') }),
			headers: {
				get: () => {
					throw leakyFailure(TOKEN);
				},
			},
		});
		const error: unknown = await testClient(fetch, { token: TOKEN, retry: { attempts: 1 } })
			.getAlbum('1')
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AppleMusicError);
		expect(error).toMatchObject({ status: 500, retryAfterMs: undefined });
		expectNoToken(error, TOKEN);
	});
});

describe('apple-music: its two error classes', () => {
	it('isAppleMusicError accepts both and nothing else', async () => {
		const fake = fakeFetch([
			{ status: 400, body: errorBody('40000', 'Bad Request') },
			{ status: 429, body: errorBody('42900', 'Too Many Requests') },
			{ error: new Error('offline') },
		]);
		const client = testClient(fake.fetch, { retry: { attempts: 1 } });
		const plain: unknown = await client.getAlbum('1').catch((caught: unknown) => caught);
		const throttled: unknown = await client.getAlbum('2').catch((caught: unknown) => caught);
		const offline: unknown = await client.getAlbum('3').catch((caught: unknown) => caught);
		expect(plain).toBeInstanceOf(AppleMusicError);
		expect(throttled).toBeInstanceOf(AppleMusicRateLimitError);
		expect(throttled).not.toBeInstanceOf(AppleMusicError);
		expect(isAppleMusicError(plain)).toBe(true);
		expect(isAppleMusicError(throttled)).toBe(true);
		if (isAppleMusicError(throttled)) {
			// The fields both classes share are readable after the one check.
			expect([throttled.provider, throttled.path, throttled.storefront, throttled.title]).toEqual([
				'apple-music',
				'/albums/2',
				'us',
				'Too Many Requests',
			]);
		}
		expect((plain as AppleMusicError).provider).toBe('apple-music');
		// A core error of this provider is not an answer of the API.
		expect(offline).toBeInstanceOf(NetworkError);
		expect((offline as NetworkError).provider).toBe('apple-music');
		expect(isAppleMusicError(offline)).toBe(false);
		for (const other of [null, undefined, 'apple-music', { provider: 'apple-music' }, new Error('x')]) {
			expect(isAppleMusicError(other)).toBe(false);
		}
	});
});

describe('apple-music: user callbacks never break a read', () => {
	it('a logger that throws fails neither a retried request nor a failing one', async () => {
		const logger = {
			debug: vi.fn(() => {
				throw new Error('debug sink broke');
			}),
			warn: vi.fn(() => {
				throw new Error('warn sink broke');
			}),
		};
		const fake = fakeFetch([
			{ status: 503 },
			{ body: page([album()]) },
			{ status: 400, body: errorBody('40000', 'Bad Request') },
		]);
		const client = testClient(fake.fetch, { logger, retry: { attempts: 2, baseDelayMs: 0 } });
		await expect(client.getAlbum('5001')).resolves.toMatchObject({ id: '5001' });
		expect(logger.debug).toHaveBeenCalled();
		await expect(client.getAlbum('2')).rejects.toBeInstanceOf(AppleMusicError);
		expect(logger.warn).toHaveBeenCalled();
	});

	it('an async logger and an async onUnauthorized that reject leave no unhandled rejection', async () => {
		// Plain functions, not `vi.fn`: a mock attaches its own handlers to a returned promise,
		// and the rejection would never be unhandled whatever the client does.
		const counts = { warn: 0, observer: 0 };
		const logger = {
			async debug(): Promise<void> {
				throw new Error('debug sink rejected');
			},
			async warn(): Promise<void> {
				counts.warn++;
				throw new Error('warn sink rejected');
			},
		};
		async function onUnauthorized(): Promise<void> {
			counts.observer++;
			throw new Error('observer rejected');
		}
		const fake = fakeFetch([{ status: 401, body: errorBody('40100', 'Unauthorized') }]);
		const unhandled = await unhandledRejectionsOf(async () => {
			const client = createAppleMusicClient({
				token: TOKEN,
				fetch: fake.fetch,
				logger,
				onUnauthorized,
			});
			await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 401 });
		});
		expect(counts.observer).toBe(1);
		expect(counts.warn).toBeGreaterThan(0);
		expect(unhandled).toEqual([]);
	});

	it('an onUnauthorized that throws does not replace the 401 it observed', async () => {
		const fake = fakeFetch([{ status: 401, body: errorBody('40100', 'Unauthorized') }]);
		const onUnauthorized = vi.fn(() => {
			throw new Error('observer broke');
		});
		const client = testClient(fake.fetch, { onUnauthorized });
		await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 401, code: '40100' });
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
	});

	it('a token supplier that throws or rejects fails only the requests that need its answer', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		let mode: 'throw' | 'reject' | 'ok' = 'throw';
		// A plain function, for the reason given above.
		function getToken(): string | Promise<string> {
			if (mode === 'throw') throw new Error('supplier threw');
			if (mode === 'reject') return Promise.reject(new Error('supplier rejected'));
			return TOKEN;
		}
		const unhandled = await unhandledRejectionsOf(async () => {
			const client = testClient(fake.fetch, { getToken });
			await expect(client.getAlbum('5001')).rejects.toThrow('supplier threw');
			mode = 'reject';
			await expect(client.getAlbum('5001')).rejects.toThrow('supplier rejected');
			mode = 'ok';
			// Neither failure was remembered: the next read asks again and succeeds.
			await expect(client.getAlbum('5001')).resolves.toMatchObject({ id: '5001' });
		});
		expect(unhandled).toEqual([]);
		expect(fake.calls).toHaveLength(1);
	});

	it('rejects an onUnauthorized that is not a function when the client is created', () => {
		expect(() =>
			createAppleMusicClient({ token: TOKEN, onUnauthorized: 'log' as unknown as () => void }),
		).toThrow(/onUnauthorized/);
	});
});
