import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicError, createAppleMusicClient } from '../../src/apple-music/index';
import type { AppleMusicClientConfig, AppleMusicRateLimitError } from '../../src/apple-music/index';
import {
	ConfigError,
	NetworkError,
	ParseError,
	RateLimitError,
	TimeoutError,
	createMemoryCache,
} from '../../src/core/index';
import type { Cache } from '../../src/core/index';
import { fakeResponse, flush, heldFetch } from '../core/helpers';
import {
	BASE,
	album,
	artist,
	chart,
	errorBody,
	fakeFetch,
	page,
	recordingLogger,
	song,
	testClient,
} from './fixtures';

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
			{ token: 'a', tokenRefreshMarginMs: -1 },
			{ token: 'a', baseUrl: '' },
			{ token: 'a', baseUrl: 5 },
			{ token: 'a', retry: { attempts: 0 } },
			{ token: 'a', retry: { maxDelayMs: -1 } },
			{ token: 'a', retry: { retryStatuses: 429 } },
			// A status as a string would never match a response: silently never retried.
			{ token: 'a', retry: { retryStatuses: ['429'] } },
			{ token: 'a', retry: { retryStatuses: [42.5] } },
			{ token: 'a', allowLoopbackHttp: 'yes' },
			// Refused at creation, not as a bare TypeError at the first read.
			{ token: 'a', cache: true },
			{ token: 'a', cache: {} },
			{ token: 'a', ttl: { albumMs: -1 } },
			// The field names end in `Ms`: one without it must not pass as "default kept".
			{ token: 'a', ttl: { album: 1000 } },
		];
		for (const config of invalid) {
			let failure: unknown;
			try {
				createAppleMusicClient({ fetch, ...config } as AppleMusicClientConfig);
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

	it('refuses an id that a fetch would resolve as a dot segment, and one with a lone surrogate', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		for (const id of ['.', '..', ' .. ']) {
			await expect(client.getAlbum(id)).rejects.toBeInstanceOf(TypeError);
			await expect(client.getArtistAlbums(id)).rejects.toBeInstanceOf(TypeError);
			await expect(client.getSongs([id])).rejects.toBeInstanceOf(TypeError);
		}
		await expect(client.getAlbum('\uD800')).rejects.toBeInstanceOf(TypeError);
		await expect(client.getSongs(['\uD800'])).rejects.toBeInstanceOf(TypeError);
		expect(fake.calls).toHaveLength(0);
	});

	it('refuses a query value with a lone surrogate, without quoting it', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		const cut = 'private \uD83D';
		for (const read of [
			() => client.search(cut),
			() => client.searchSuggestions(cut),
			() => client.getCharts({ types: ['songs'], genre: cut }),
			() => client.request('/albums', { query: { 'filter[x]': cut } }),
			() => client.request('/albums', { query: { ids: ['1', cut] } }),
		]) {
			const error: unknown = await read().catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(TypeError);
			expect((error as TypeError).message).not.toContain('private');
		}
		expect(fake.calls).toHaveLength(0);
	});
});

describe('apple-music transport: baseUrl', () => {
	it.each([
		['plain http', 'http://api.music.apple.com'],
		['a scheme-relative host', '//evil.example.test'],
		['another scheme', 'javascript:alert(1)'],
		['ftp', 'ftp://files.example.test'],
		['whitespace', '   '],
		['a query', 'https://ok.example.test/?q=1'],
		['a fragment', 'https://ok.example.test/#x'],
		['userinfo', 'https://user:SECRETPW@proxy.example.test'],
		['no scheme', 'api.music.apple.com'],
		['a dot segment', 'https://proxy.example.test/a/../b'],
		['http to loopback without the opt-in', 'http://localhost:8080'],
	])('refuses %s with ConfigError, never quoting a password', (_label, baseUrl) => {
		let failure: unknown;
		try {
			createAppleMusicClient({ token: 'token-static', fetch: fakeFetch([]).fetch, baseUrl });
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(ConfigError);
		expect((failure as Error).message).not.toContain('SECRETPW');
	});

	it('sends to plain http only on a loopback host, and only with allowLoopbackHttp', async () => {
		const fake = fakeFetch([{ body: page([album()]) }]);
		const client = testClient(fake.fetch, {
			baseUrl: 'http://127.0.0.1:8080/apple/',
			allowLoopbackHttp: true,
		});
		await client.getAlbum('5001');
		expect(fake.calls[0]?.url).toBe('http://127.0.0.1:8080/apple/v1/catalog/us/albums/5001');
		expect(() =>
			testClient(fake.fetch, { baseUrl: 'http://proxy.example.test', allowLoopbackHttp: true }),
		).toThrow(ConfigError);
	});
});

describe('apple-music transport: an ok answer of the wrong shape', () => {
	const WRONG = { body: { unexpected: true }, repeat: true };

	it('is a ParseError on every typed route, and nothing is remembered', async () => {
		const fake = fakeFetch([WRONG]);
		const client = testClient(fake.fetch);
		await expect(client.getSong('1')).rejects.toBeInstanceOf(ParseError);
		await expect(client.getSong('1')).rejects.toBeInstanceOf(ParseError);
		await expect(client.getAlbums(['1', '2'])).rejects.toBeInstanceOf(ParseError);
		await expect(client.search('term')).rejects.toBeInstanceOf(ParseError);
		await expect(client.searchSuggestions('term')).rejects.toBeInstanceOf(ParseError);
		await expect(client.getCharts({ types: ['songs'] })).rejects.toBeInstanceOf(ParseError);
		await expect(client.getGenres()).rejects.toBeInstanceOf(ParseError);
		await expect(client.listStorefronts()).rejects.toBeInstanceOf(ParseError);
		await expect(client.getArtistAlbums('1')).rejects.toBeInstanceOf(ParseError);
		// Two reads of one song, two requests: the first failure was not stored as "not there".
		expect(fake.calls.filter((call) => call.url.endsWith('/songs/1'))).toHaveLength(2);
	});

	it('takes a JSON null for no answer rather than for a 404', async () => {
		const fake = fakeFetch([{ body: null, repeat: true }]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbum('1')).rejects.toBeInstanceOf(ParseError);
		await expect(client.getArtistAlbums('1')).rejects.toBeInstanceOf(ParseError);
		await expect(client.getAlbumTracks('1')).rejects.toBeInstanceOf(ParseError);
	});

	it('is a ParseError on a follow-up page too', async () => {
		const fake = fakeFetch([
			{ body: page([album({ id: '1' })], '/v1/catalog/us/artists/1/albums?offset=1') },
			WRONG,
		]);
		await expect(testClient(fake.fetch).getArtistAlbums('1', { maxPages: 2 })).rejects.toBeInstanceOf(
			ParseError,
		);
	});

	it('leaves the escape hatch alone: request() answers with the document as sent', async () => {
		const fake = fakeFetch([WRONG]);
		await expect(testClient(fake.fetch).request('/albums/1')).resolves.toEqual({ unexpected: true });
	});

	it('still accepts the real shapes, empty ones included', async () => {
		const fake = fakeFetch([
			{ match: '/search', body: { results: {} } },
			{ match: '/charts', body: { results: { songs: [chart([song()])] } } },
			{ body: page([]), repeat: true },
		]);
		const client = testClient(fake.fetch);
		await expect(client.search('none')).resolves.toMatchObject({ artists: { data: [] } });
		await expect(client.getCharts({ types: ['songs'] })).resolves.toMatchObject({
			songs: [{ chart: 'most-played' }],
		});
		await expect(client.getArtist('1')).resolves.toBeNull();
		await expect(client.getArtists(['1'])).resolves.toEqual([]);
	});
});

describe('apple-music transport: results are frozen', () => {
	it('a typed result cannot be changed, so the next reader gets what Apple sent', async () => {
		const fake = fakeFetch([{ body: page([album({ genreNames: ['Pop'] })]) }]);
		const client = testClient(fake.fetch);
		const first = await client.getAlbum('5001');
		expect(Object.isFrozen(first)).toBe(true);
		expect(() => {
			(first as { attributes: { name: string } }).attributes.name = 'MUTATED';
		}).toThrow(TypeError);
		expect(() => {
			(first as unknown as { attributes: { genreNames: string[] } }).attributes.genreNames.push('X');
		}).toThrow(TypeError);
		const second = await client.getAlbum('5001');
		expect(second?.attributes.name).toBe('Test Album');
		expect(second?.attributes.genreNames).toEqual(['Pop']);
		expect(fake.calls).toHaveLength(1);
	});

	it('so are lists, pages, search results and the escape hatch', async () => {
		const fake = fakeFetch([
			{ match: '/search', body: { results: { artists: { data: [artist()] } } } },
			{ match: '/stations', body: { data: [{ id: 'x' }] } },
			{ body: page([album()]), repeat: true },
		]);
		const client = testClient(fake.fetch);
		const deepFrozen = (value: unknown): boolean =>
			typeof value !== 'object' ||
			value === null ||
			(Object.isFrozen(value) && Object.values(value).every(deepFrozen));
		expect(deepFrozen(await client.getAlbums(['5001']))).toBe(true);
		expect(deepFrozen(await client.getArtistAlbums('1'))).toBe(true);
		expect(deepFrozen(await client.search('term'))).toBe(true);
		expect(deepFrozen(await client.request('/stations', { cache: { ttlMs: 1000 } }))).toBe(true);
	});

	it('also when an injected cache hands back a copy of its own', async () => {
		const inner = createMemoryCache();
		const copying: Cache = {
			async wrap(key, ttlMs, fetcher, options) {
				const value = await inner.wrap(key, ttlMs, fetcher, options);
				return JSON.parse(JSON.stringify(value)) as typeof value;
			},
			peek: (key) => inner.peek(key),
			clear: (prefixes) => inner.clear(prefixes),
		};
		const fake = fakeFetch([{ body: page([album()]) }]);
		const client = testClient(fake.fetch, { cache: copying });
		await client.getAlbum('5001');
		const cached = await client.getAlbum('5001');
		expect(Object.isFrozen(cached?.attributes)).toBe(true);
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
		const logger = recordingLogger();
		vi.useFakeTimers();
		const fake = fakeFetch([
			{ status: 400, body: errorBody('40005', 'Invalid Parameter Value', 'no', '400') },
			{ status: 503 },
			{ status: 429, headers: { 'Retry-After': '3600' } },
		]);
		const client = testClient(fake.fetch, { logger, retry: { attempts: 2, baseDelayMs: 1 } });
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
		expect(rateLimit.message).toBe(
			'apple-music: HTTP 429 (42900) Too Many Requests on /search/suggestions',
		);
		expect(rateLimit.url).not.toContain('private');
		const lines = JSON.stringify([...logger.warn.mock.calls, ...logger.debug.mock.calls]);
		// The 400, the two pauses the 503 and the 429 started, the final 429.
		expect(logger.warn).toHaveBeenCalledTimes(4);
		expect(logger.warn).toHaveBeenCalledWith(
			'apple-music: throttled, every request of the client paused',
			expect.objectContaining({ path: '/search/suggestions' }),
		);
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
		const logger = recordingLogger();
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

	it('refuses an absolute URL that is not under baseUrl, and a dot segment, before a request', async () => {
		const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
		const client = testClient(fake.fetch);
		for (const path of [
			'https://evil.example.test/v1/catalog/us/albums/1',
			'https://api.music.apple.com.evil.example.test/v1/catalog/us/albums/1',
			'//evil.example.test/v1/catalog/us/albums/1',
			'https://user:pw@api.music.apple.com/v1/catalog/us/albums/1',
			'https://api.music.apple.com@evil.example.test/v1/catalog/us/albums/1',
			'https://api.music.apple.com:8443/v1/catalog/us/albums/1',
			'http://api.music.apple.com/v1/catalog/us/albums/1',
			'https:\\\\evil.example.test/v1/catalog/us/albums/1',
			'/albums/../../../../v2/x',
			'/albums/%2e%2E/x',
			'/v1/../admin',
		]) {
			await expect(client.request(path), path).rejects.toBeInstanceOf(TypeError);
		}
		expect(fake.calls).toHaveLength(0);
	});

	it('refuses a dot segment in every spelling a URL parser resolves', async () => {
		const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
		const client = testClient(fake.fetch);
		for (const path of [
			'/albums/x\\..\\..\\..\\..\\me\\library',
			'/v1/storefronts\\..\\me',
			'/albums/.\t./songs',
			'/albums/.\n./.\r./me',
			'/albums/.. ',
			'/albums/..\u0000',
			'/albums/%2e\t%2E',
		]) {
			await expect(client.request(path), JSON.stringify(path)).rejects.toBeInstanceOf(TypeError);
		}
		expect(fake.calls).toHaveLength(0);
		await client.request('/albums/a b');
		await client.request('/albums/1.2');
		await client.request('/albums/...');
		await client.request('/albums?x=..\\y');
		expect(fake.paths()).toEqual([
			'/us/albums/a b',
			'/us/albums/1.2',
			'/us/albums/...',
			'/us/albums?x=..%5Cy',
		]);
	});

	it("takes an absolute URL on the client's own base URL, path prefix included", async () => {
		const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
		const client = testClient(fake.fetch, { baseUrl: 'https://proxy.example.test/apple' });
		await client.request('https://proxy.example.test/apple/v1/catalog/us/albums/1');
		expect(fake.calls[0]?.url).toBe('https://proxy.example.test/apple/v1/catalog/us/albums/1');
		await expect(
			client.request('https://proxy.example.test/v1/catalog/us/albums/1'),
		).rejects.toBeInstanceOf(TypeError);
	});

	it('lets a query name win over the same name in the path', async () => {
		const fake = fakeFetch([{ body: { data: [] } }]);
		await testClient(fake.fetch).request('/albums?limit=5&offset=10', { query: { limit: 9 } });
		expect(fake.paths()).toEqual(['/us/albums?limit=9&offset=10']);
	});

	it('uses the l of a query only when neither the call nor the client names a language', async () => {
		const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
		const plain = testClient(fake.fetch);
		await plain.request('/albums?l=fr-FR');
		await plain.request('/albums', { query: { l: 'fr-FR' } });
		await plain.request('/albums?l=fr-FR', { language: 'de-DE' });
		await testClient(fake.fetch, { language: 'en-GB' }).request('/albums', { query: { l: 'fr-FR' } });
		expect(fake.paths()).toEqual([
			'/us/albums?l=fr-FR',
			'/us/albums?l=fr-FR',
			'/us/albums?l=de-DE',
			'/us/albums?l=en-GB',
		]);
	});

	it('sends a list held in one string with literal commas, as a list is sent', async () => {
		const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
		const client = testClient(fake.fetch);
		await client.request('/albums?ids=3,1,2&include=tracks,artists');
		expect(fake.paths()).toEqual(['/us/albums?ids=3,1,2&include=tracks,artists']);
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
