import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicError, createAppleMusicClient } from '../../src/apple-music/index';
import type { AppleMusicRateLimitError } from '../../src/apple-music/index';
import { ConfigError, NetworkError, RateLimitError, TimeoutError } from '../../src/core/index';
import { fakeResponse, flush, heldFetch } from '../core/helpers';
import { BASE, album, errorBody, fakeFetch, page, testClient } from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('apple-music transport: URL', () => {
	it('builds {baseUrl}/v1/catalog/{storefront}{path} with the default storefront us', async () => {
		const fake = fakeFetch([{ body: page([album()]) }]);
		await testClient(fake.fetch).getAlbum('5001');
		expect(fake.calls[0]?.url).toBe(`${BASE}/us/albums/5001`);
	});

	it('uses the client storefront, a per-call override and a custom base URL', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch, { storefront: 'de', baseUrl: 'https://proxy.example.test/' });
		await client.getAlbum('5001');
		await client.getAlbum('5001', { storefront: 'jp' });
		expect(fake.calls.map((call) => call.url)).toEqual([
			'https://proxy.example.test/v1/catalog/de/albums/5001',
			'https://proxy.example.test/v1/catalog/jp/albums/5001',
		]);
	});

	it('sends no l without a language, l=<tag> with one, and none for language: null', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		await testClient(fake.fetch).getAlbum('5001');
		const german = testClient(fake.fetch, { language: 'de-DE' });
		await german.getAlbum('5001');
		await german.getAlbum('5001', { language: 'en-GB' });
		await german.getAlbum('5001', { language: null });
		expect(fake.paths()).toEqual([
			'/us/albums/5001',
			'/us/albums/5001?l=de-DE',
			'/us/albums/5001?l=en-GB',
			'/us/albums/5001',
		]);
	});

	it('sends only the Authorization header and an abort signal with every call', async () => {
		const fake = fakeFetch([{ body: page([album()]) }]);
		await testClient(fake.fetch, { token: 'token-xyz' }).getAlbum('5001');
		expect(fake.calls[0]?.headers).toEqual({ Authorization: 'Bearer token-xyz' });
		expect(fake.calls[0]?.signal).toBeInstanceOf(AbortSignal);
	});
});

describe('apple-music transport: input hygiene', () => {
	it('rejects an invalid storefront, language or id before any fetch', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbum('5001', { storefront: 'USA' })).rejects.toBeInstanceOf(TypeError);
		await expect(client.getAlbum('5001', { storefront: '../' })).rejects.toBeInstanceOf(TypeError);
		await expect(client.getAlbum('5001', { language: 'en GB?x=1' })).rejects.toBeInstanceOf(TypeError);
		await expect(client.getAlbum('')).rejects.toBeInstanceOf(TypeError);
		await expect(client.getAlbum('   ')).rejects.toBeInstanceOf(TypeError);
		await expect(client.getArtistAlbums('')).rejects.toBeInstanceOf(TypeError);
		await expect(client.getSongs(['1', ''])).rejects.toBeInstanceOf(TypeError);
		expect(fake.calls).toHaveLength(0);
	});

	it('refuses an invalid configuration synchronously with ConfigError', () => {
		const fetch = fakeFetch([]).fetch;
		const invalid: Record<string, unknown>[] = [
			{},
			{ token: 'a', getToken: () => 'b' },
			{ token: '' },
			{ getToken: 'not a function' },
			{ token: 'a', storefront: 'US' },
			{ token: 'a', language: 'not a tag' },
			{ token: 'a', concurrency: 0 },
			{ token: 'a', timeoutMs: 0 },
			{ token: 'a', timeoutMs: Number.NaN },
			{ token: 'a', tokenTimeoutMs: 0 },
			{ token: 'a', tokenRefreshMarginSeconds: -1 },
			{ token: 'a', baseUrl: '' },
			{ token: 'a', baseUrl: 5 },
			{ token: 'a', retry: { maxAttempts: 0 } },
			{ token: 'a', retry: { maxDelayMs: -1 } },
			{ token: 'a', retry: { retryStatuses: 429 } },
			{ token: 'a', ttl: { albumMs: -1 } },
			// The field names end in `Ms`: one without it must not pass as "default kept".
			{ token: 'a', ttl: { album: 1000 } },
		];
		for (const config of invalid) {
			let failure: unknown;
			try {
				createAppleMusicClient({ fetch, ...config });
			} catch (error) {
				failure = error;
			}
			expect(failure, JSON.stringify(config)).toBeInstanceOf(ConfigError);
			expect(failure, JSON.stringify(config)).toMatchObject({ provider: 'apple-music' });
		}
		expect(() => createAppleMusicClient(null as never)).toThrow(ConfigError);
	});

	it('rejects a priority outside high, normal and low, inherited names included', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		for (const priority of ['urgent', 'toString', 'constructor', 0]) {
			await expect(client.getAlbum('1', { priority: priority as never })).rejects.toBeInstanceOf(
				TypeError,
			);
		}
		expect(fake.calls).toHaveLength(0);
	});

	it('url-encodes an id', async () => {
		const fake = fakeFetch([{ body: page([]) }]);
		await testClient(fake.fetch).getAlbum('a/b?c');
		expect(fake.paths()).toEqual(['/us/albums/a%2Fb%3Fc']);
	});
});

describe('apple-music transport: queue', () => {
	it('keeps at most `concurrency` fetches open', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 6 });
		const all = Promise.all(Array.from({ length: 8 }, (_, index) => client.getAlbum(String(index + 1))));
		await flush();
		expect(held.calls).toHaveLength(6);
		held.calls[0]?.respond(fakeResponse({ body: page([album()]) }));
		await flush();
		expect(held.calls).toHaveLength(7);
		for (const call of held.calls.slice(1)) call.respond(fakeResponse({ body: page([album()]) }));
		await flush();
		for (const call of held.calls.slice(7)) call.respond(fakeResponse({ body: page([album()]) }));
		await expect(all).resolves.toHaveLength(8);
		expect(held.calls).toHaveLength(8);
	});

	it('serves high before normal before low, first come first served within a lane', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1 });
		const pending = [
			client.getAlbum('1'),
			client.getAlbum('2', { priority: 'normal' }),
			client.getAlbum('3', { priority: 'low' }),
			client.getAlbum('4', { priority: 'high' }),
			client.getAlbum('5'),
			client.getAlbum('6', { priority: 'high' }),
		];
		for (let index = 0; index < pending.length; index++) {
			await flush();
			held.calls[index]?.respond(fakeResponse({ body: page([album()]) }));
		}
		await Promise.all(pending);
		expect(held.calls.map((call) => call.url.split('/').pop())).toEqual(['1', '4', '6', '2', '5', '3']);
	});
});

describe('apple-music transport: failures', () => {
	it('rejects with TimeoutError after timeoutMs, without a retry, and frees the slot', async () => {
		vi.useFakeTimers();
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1, timeoutMs: 1000 });
		const first = expect(client.getAlbum('1')).rejects.toBeInstanceOf(TimeoutError);
		const second = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(999);
		expect(held.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		await first;
		expect(held.calls).toHaveLength(2);
		expect(held.calls[0]?.init?.signal?.aborted).toBe(true);
		held.calls[1]?.respond(fakeResponse({ body: page([album({ id: '2' })]) }));
		await expect(second).resolves.toMatchObject({ id: '2' });
		expect(held.calls).toHaveLength(2);
	});

	it('does not retry a network error and keeps a redacted summary of it as cause', async () => {
		const original = Object.assign(
			new TypeError(
				'socket hang up for https://api.music.apple.com/v1/catalog/us/search?term=secret+words',
			),
			{
				code: 'ECONNRESET',
				input: 'https://api.music.apple.com/v1/catalog/us/search?term=secret+words',
				headers: { Authorization: 'Bearer token-secret-value' },
			},
		);
		const fake = fakeFetch([{ error: original }]);
		const failure = await testClient(fake.fetch, { token: 'token-secret-value' })
			.search('secret words')
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(NetworkError);
		const cause = (failure as NetworkError).cause as Error & { code?: unknown };
		// A summary, never the object the fetch implementation threw.
		expect(cause).not.toBe(original);
		expect(cause).toBeInstanceOf(Error);
		expect(cause.name).toBe('TypeError');
		expect(cause.message).toContain('socket hang up');
		expect(cause.code).toBe('ECONNRESET');
		// Nothing else of the original travels along.
		expect(cause).not.toHaveProperty('input');
		expect(cause).not.toHaveProperty('headers');
		const everything = JSON.stringify([
			(failure as Error).message,
			(failure as Error).stack,
			cause.message,
			cause.stack,
			{ ...cause },
			{ ...(failure as object) },
		]);
		expect(everything).not.toContain('term=');
		expect(everything).not.toContain('secret');
		expect(everything).not.toContain('token-secret-value');
		expect(fake.calls).toHaveLength(1);
	});

	it('keeps a search term out of error messages and log lines', async () => {
		const logger = { debug: vi.fn(), warn: vi.fn() };
		vi.useFakeTimers();
		const fake = fakeFetch([
			{ status: 400, body: errorBody('40005', 'Invalid Parameter Value', 'no', '400') },
			{ status: 503 },
			{ status: 429, headers: { 'Retry-After': '3600' } },
		]);
		const client = testClient(fake.fetch, { logger, retry: { maxAttempts: 2, baseDelayMs: 1 } });
		const failure = (await client
			.search('private words')
			.catch((error: unknown) => error)) as AppleMusicError;
		expect(failure).toBeInstanceOf(AppleMusicError);
		expect(failure.message).toBe('apple-music: HTTP 400 (40005) Invalid Parameter Value on /search');
		// Nor in a field: an error travels to logs and crash reporters whole.
		expect(failure.path).toBe('/search');
		expect(JSON.stringify({ ...failure })).not.toContain('private');
		const limited = client.searchSuggestions('private words').catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(10);
		const rateLimit = (await limited) as AppleMusicRateLimitError;
		expect(rateLimit).toBeInstanceOf(RateLimitError);
		expect(rateLimit.path).toBe('/search/suggestions');
		expect(JSON.stringify({ ...rateLimit })).not.toContain('private');
		expect(rateLimit.message).toBe('apple-music: HTTP 429 on /search/suggestions');
		expect(rateLimit.url).not.toContain('private');
		const lines = JSON.stringify([...logger.warn.mock.calls, ...logger.debug.mock.calls]);
		expect(logger.warn).toHaveBeenCalledTimes(2);
		expect(logger.debug).toHaveBeenCalledWith('apple-music: retrying', expect.anything());
		expect(lines).toContain('/search');
		expect(lines).not.toContain('private');
		expect(lines).not.toContain('term');
	});

	it('maps a non-ok answer to AppleMusicError with status, path and the parsed error body', async () => {
		const fake = fakeFetch([
			{ status: 400, body: errorBody('40005', 'Invalid Parameter Value', 'limit is too large', '400') },
		]);
		const failure = await testClient(fake.fetch, {
			token: 'token-secret-value',
			storefront: 'de',
			language: 'de-DE',
		})
			.getArtists(['3', '1'])
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AppleMusicError);
		const error = failure as AppleMusicError;
		expect(error).toMatchObject({
			name: 'AppleMusicError',
			provider: 'apple-music',
			status: 400,
			path: '/artists',
			storefront: 'de',
			code: '40005',
			title: 'Invalid Parameter Value',
			detail: 'limit is too large',
			url: `${BASE}/de/artists`,
		});
		expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain(
			'token-secret-value',
		);
	});

	it('still carries status and path when the error body does not parse', async () => {
		const fake = fakeFetch([{ status: 403, text: '<html>Forbidden</html>' }]);
		const failure = (await testClient(fake.fetch)
			.getArtists(['1'])
			.catch((error: unknown) => error)) as AppleMusicError;
		expect(failure).toBeInstanceOf(AppleMusicError);
		expect(failure.status).toBe(403);
		expect(failure.path).toBe('/artists');
		expect(failure.code).toBeUndefined();
		expect(failure.title).toBeUndefined();
	});

	it('logs a final failure at warn and an empty relationship at debug', async () => {
		const logger = { debug: vi.fn(), warn: vi.fn() };
		const fake = fakeFetch([
			{ status: 403, body: errorBody('40300', 'Forbidden', 'no', '403') },
			{ status: 404, body: errorBody('40403', 'No related resources') },
		]);
		const client = testClient(fake.fetch, { logger });
		await expect(client.request('/albums/1')).rejects.toBeInstanceOf(AppleMusicError);
		expect(logger.warn).toHaveBeenCalledTimes(1);
		await expect(client.request('/artists/1/music-videos')).rejects.toBeInstanceOf(AppleMusicError);
		expect(logger.warn).toHaveBeenCalledTimes(1);
		expect(logger.debug).toHaveBeenCalledWith(
			'apple-music: empty relationship',
			expect.objectContaining({ code: '40403' }),
		);
	});
});

describe('apple-music transport: request()', () => {
	it('sends any catalog path with a query and returns the envelope untouched, uncached', async () => {
		const envelope = { data: [{ id: 'x1' }], meta: { total: 1 } };
		const fake = fakeFetch([{ body: envelope, repeat: true }]);
		const client = testClient(fake.fetch, { storefront: 'gb' });
		await expect(
			client.request('/stations', { query: { ids: ['b', 'a'], limit: 5, skip: undefined } }),
		).resolves.toEqual(envelope);
		await client.request('/stations', { query: { ids: ['b', 'a'], limit: 5 } });
		expect(fake.paths()).toEqual(['/gb/stations?ids=a,b&limit=5', '/gb/stations?ids=a,b&limit=5']);
	});

	it('caches when the call names a ttl', async () => {
		const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
		const client = testClient(fake.fetch);
		await client.request('/stations', { cache: { ttlMs: 1000 } });
		await client.request('/stations', { cache: { ttlMs: 1000 } });
		expect(fake.calls).toHaveLength(1);
	});

	it('sends a path written from the API root as it stands, not under the storefront', async () => {
		const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
		const client = testClient(fake.fetch, { storefront: 'de', language: 'de-DE' });
		await client.request('/v1/storefronts');
		await client.request('/v1/storefronts/jp?include=x', { language: null });
		await client.request('https://api.music.apple.com/v1/me/library/songs', { query: { limit: 5 } });
		// Without the root it is a catalog path, as documented.
		await client.request('/storefronts');
		expect(fake.calls.map((call) => call.url)).toEqual([
			'https://api.music.apple.com/v1/storefronts?l=de-DE',
			'https://api.music.apple.com/v1/storefronts/jp?include=x',
			'https://api.music.apple.com/v1/me/library/songs?l=de-DE&limit=5',
			'https://api.music.apple.com/v1/catalog/de/storefronts?l=de-DE',
		]);
	});

	it('accepts a next href as Apple returns it and refuses one for another storefront', async () => {
		const fake = fakeFetch([{ body: { data: [] } }]);
		const client = testClient(fake.fetch, { storefront: 'de', language: 'de-DE' });
		await client.request('/v1/catalog/de/artists/1/albums?offset=25');
		expect(fake.paths()).toEqual(['/de/artists/1/albums?l=de-DE&offset=25']);
		await expect(client.request('/v1/catalog/fr/artists/1/albums?offset=25')).rejects.toBeInstanceOf(
			TypeError,
		);
		expect(fake.calls).toHaveLength(1);
	});
});
