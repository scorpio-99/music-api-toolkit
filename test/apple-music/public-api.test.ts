import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
	APPLE_MUSIC_DEFAULT_RETRY,
	APPLE_MUSIC_DEFAULT_TTL,
	AppleMusicError,
	appleMusicArtworkUrl,
	isAppleMusicEmptyRelationship,
	isAppleMusicError,
	isAppleMusicRateLimitError,
} from '../../src/apple-music/index';
import type {
	AppleMusicAlbumMethods,
	AppleMusicAlbumResource,
	AppleMusicArtistMethods,
	AppleMusicChartsMethods,
	AppleMusicClient,
	AppleMusicGenreMethods,
	AppleMusicMusicVideoMethods,
	AppleMusicPlaylistMethods,
	AppleMusicPreviewMethods,
	AppleMusicSearchMethods,
	AppleMusicSongMethods,
	AppleMusicStorefrontMethods,
} from '../../src/apple-music/index';
import {
	ConfigError,
	createMemoryCache,
	type Cache,
	type FetchLike,
	type StaleAnswerEvent,
} from '../../src/core/index';
import { fakeResponse, flush } from '../core/helpers';
import {
	ARTWORK,
	NO_RELATED,
	album,
	apiResponse,
	chart,
	errorBody,
	fakeFetch,
	page,
	song,
	testClient,
} from './fixtures';

const HOUR = 60 * 60_000;
const BRAND = Symbol.for('music-api-toolkit.error-kinds');

/** An error as another copy of the package (ESM next to CommonJS) builds it: no class of this
 *  copy, only the shared brand. */
function foreignError(kinds: string[], fields: Record<string, unknown>): Error {
	const error = Object.assign(new Error('foreign'), fields);
	Object.defineProperty(error, BRAND, { value: kinds, enumerable: false });
	return error;
}

describe('apple-music guards across copies of the package', () => {
	it('tell its errors by the brand, not by instanceof', () => {
		const empty = foreignError(['MusicApiError', 'HttpError', 'AppleMusicError'], {
			status: 404,
			code: '40403',
		});
		const missing = foreignError(['MusicApiError', 'HttpError', 'AppleMusicError'], {
			status: 404,
			code: '40400',
		});
		const throttled = foreignError(['MusicApiError', 'RateLimitError', 'AppleMusicRateLimitError'], {
			status: 429,
		});
		expect(empty).not.toBeInstanceOf(AppleMusicError);
		expect(isAppleMusicError(empty)).toBe(true);
		expect(isAppleMusicEmptyRelationship(empty)).toBe(true);
		expect(isAppleMusicEmptyRelationship(missing)).toBe(false);
		expect(isAppleMusicRateLimitError(empty)).toBe(false);
		expect(isAppleMusicError(throttled)).toBe(true);
		expect(isAppleMusicRateLimitError(throttled)).toBe(true);
		expect(isAppleMusicEmptyRelationship(throttled)).toBe(false);
		// Status and code alone are no brand.
		expect(isAppleMusicEmptyRelationship({ status: 404, code: '40403' })).toBe(false);
		expect(isAppleMusicRateLimitError({ status: 429, provider: 'apple-music' })).toBe(false);
	});

	it('hold for what the client throws', async () => {
		const fake = fakeFetch([
			{ status: 404, body: NO_RELATED },
			{ status: 429, body: errorBody('42900', 'Too Many Requests') },
		]);
		const client = testClient(fake.fetch, { retry: { attempts: 1 } });
		const empty: unknown = await client.request('/albums/1/tracks').catch((caught: unknown) => caught);
		const throttled: unknown = await client.request('/albums/2').catch((caught: unknown) => caught);
		expect(isAppleMusicEmptyRelationship(empty)).toBe(true);
		expect(isAppleMusicRateLimitError(empty)).toBe(false);
		expect(isAppleMusicRateLimitError(throttled)).toBe(true);
		expect(isAppleMusicEmptyRelationship(throttled)).toBe(false);
	});
});

describe('apple-music configuration: undefined is the default, null is refused', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('applies the default for a ttl or retry field passed as undefined', async () => {
		const fake = fakeFetch([
			{ match: '/albums/', body: page([album()]), repeat: true },
			{ status: 500, repeat: true },
		]);
		const client = testClient(fake.fetch, {
			ttl: { albumMs: undefined, notFoundMs: undefined },
			retry: { attempts: undefined, retryStatuses: undefined, baseDelayMs: 0 },
		});
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + APPLE_MUSIC_DEFAULT_TTL.albumMs - 1);
		await client.getAlbum('5001');
		expect(fake.calls).toHaveLength(1);
		const failed = client.getSong('1').catch((caught: unknown) => caught);
		await vi.runAllTimersAsync();
		expect(await failed).toMatchObject({ status: 500 });
		expect(fake.calls).toHaveLength(1 + APPLE_MUSIC_DEFAULT_RETRY.attempts);
	});

	it('refuses null for an option as a ConfigError', () => {
		const { fetch } = fakeFetch([]);
		for (const config of [
			{ concurrency: null },
			{ timeoutMs: null },
			{ tokenTimeoutMs: null },
			{ storefront: null },
			{ language: null },
			{ logger: null },
			{ maxQueueMs: null },
			{ baseUrl: null },
			{ ttl: null },
			{ ttl: { albumMs: null } },
			{ retry: { attempts: null } },
			{ retry: { onLongRetryAfter: null } },
			{ onStale: null },
		]) {
			expect(() => testClient(fetch, config as never), JSON.stringify(config)).toThrow(ConfigError);
		}
	});

	it('refuses an option it does not read', () => {
		const { fetch } = fakeFetch([]);
		expect(() => testClient(fetch, { retries: 3 } as never)).toThrow(
			/apple-music: .*unknown .*`retries`/,
		);
		expect(() => testClient(fetch, { retry: { attempt: 3 } } as never)).toThrow(ConfigError);
	});

	it('refuses a null priority as a call-argument error', async () => {
		const client = testClient(fakeFetch([]).fetch);
		await expect(client.getAlbum('1', { priority: null as never })).rejects.toBeInstanceOf(TypeError);
	});

	it('publishes its defaults frozen', () => {
		expect(Object.isFrozen(APPLE_MUSIC_DEFAULT_TTL)).toBe(true);
		expect(Object.isFrozen(APPLE_MUSIC_DEFAULT_RETRY)).toBe(true);
		expect(Object.isFrozen(APPLE_MUSIC_DEFAULT_RETRY.retryStatuses)).toBe(true);
		expect(APPLE_MUSIC_DEFAULT_RETRY).toMatchObject({ attempts: 3, onLongRetryAfter: 'fail' });
	});
});

// A search is not kept past its lifetime (`persist: false`: its key carries what the user typed),
// so no stale copy answers it here.
describe('apple-music onStale names the provider and the kind of read', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		['albums', (client: AppleMusicClient) => client.getAlbum('5001')],
		['songs', (client: AppleMusicClient) => client.getSong('1001')],
		['artists', (client: AppleMusicClient) => client.getArtistAlbums('9001')],
		['playlists', (client: AppleMusicClient) => client.getPlaylistTracks('pl.test0001')],
		['genres', (client: AppleMusicClient) => client.getGenres()],
		['storefronts', (client: AppleMusicClient) => client.listStorefronts()],
		['charts', (client: AppleMusicClient) => client.getCharts({ types: ['albums'] })],
	] as const)('%s', async (kind, read) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		let down = false;
		const fetch: FetchLike = async (url) => {
			if (down) return apiResponse({ status: 500 });
			if (url.includes('/charts')) {
				return fakeResponse({ body: { results: { albums: [chart([album()], 'Top Albums')] } } });
			}
			if (url.includes('/songs')) return fakeResponse({ body: page([song()]) });
			if (url.includes('/genres')) {
				return fakeResponse({
					body: page([{ id: '34', type: 'genres', attributes: { name: 'Music' } }]),
				});
			}
			if (url.includes('/storefronts')) {
				return fakeResponse({
					body: page([{ id: 'us', type: 'storefronts', attributes: { name: 'US' } }]),
				});
			}
			return fakeResponse({ body: page([album()]) });
		};
		const events: StaleAnswerEvent[] = [];
		const client = testClient(fetch, {
			retry: { attempts: 1 },
			ttl: { maxStaleMs: 48 * HOUR },
			staleOnError: 'reads',
			onStale: (event) => events.push(event),
		});
		await read(client);
		down = true;
		// Past every family's lifetime (at most 24 h), inside `maxStaleMs`.
		vi.setSystemTime(Date.now() + 25 * HOUR);
		await expect(read(client)).resolves.toBeDefined();
		expect(events.map((event) => [event.provider, event.kind])).toEqual([['apple-music', kind]]);
	});
});

describe('apple-music: an answer the route does not keep', () => {
	it('is returned without storing it, and a wrapping cache sees no failed fetch', async () => {
		const inner = createMemoryCache();
		const outcomes: string[] = [];
		const cache: Cache = {
			peek: (key) => inner.peek(key),
			clear: (prefixes) => inner.clear(prefixes),
			wrap: (key, ttlMs, fetcher, options) =>
				inner.wrap(
					key,
					ttlMs,
					async () => {
						try {
							const value = await fetcher();
							outcomes.push('ok');
							return value;
						} catch (error) {
							outcomes.push('failed');
							throw error;
						}
					},
					options,
				),
		};
		const genre = { id: '34', type: 'genres', attributes: { name: 'Music' } };
		const fake = fakeFetch([{ body: page([]) }, { body: page([genre]) }]);
		const client = testClient(fake.fetch, { cache });
		await expect(client.getGenres()).resolves.toEqual([]);
		await expect(client.getGenres()).resolves.toEqual([genre]);
		expect(fake.calls).toHaveLength(2);
		expect(outcomes).toEqual(['ok', 'ok']);
	});
});

describe('apple-music onUnauthorized', () => {
	it('logs a rejection of an async observer at warn', async () => {
		const warn = vi.fn();
		const fake = fakeFetch([{ status: 401, body: errorBody('40100', 'Unauthorized') }]);
		const client = testClient(fake.fetch, {
			logger: { debug: () => undefined, warn },
			onUnauthorized: () => Promise.reject(new Error('observer rejected')),
		});
		await expect(client.getAlbum('1')).rejects.toMatchObject({ status: 401 });
		await flush();
		expect(warn).toHaveBeenCalledWith('apple-music: onUnauthorized failed');
	});
});

describe('apple-music artwork size', () => {
	it('refuses an unknown field and a size that is no object as TypeError', () => {
		expect(() => appleMusicArtworkUrl(ARTWORK, { width: 100, heigth: 100 } as never)).toThrow(TypeError);
		expect(() => appleMusicArtworkUrl(ARTWORK, null as never)).toThrow(TypeError);
		expect(() => appleMusicArtworkUrl(ARTWORK, [] as never)).toThrow(TypeError);
		expect(appleMusicArtworkUrl(ARTWORK, { width: 100, height: undefined })).toContain('100x');
	});
});

describe('apple-music public types', () => {
	it('names every method group the client is made of', () => {
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicAlbumMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicArtistMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicChartsMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicGenreMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicMusicVideoMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicPlaylistMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicPreviewMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicSearchMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicSongMethods>();
		expectTypeOf<AppleMusicClient>().toExtend<AppleMusicStorefrontMethods>();
	});

	it('types a list result as readonly', () => {
		expectTypeOf<Awaited<ReturnType<AppleMusicClient['getAlbums']>>>().toEqualTypeOf<
			readonly AppleMusicAlbumResource[]
		>();
		expectTypeOf<AppleMusicAlbumResource['attributes']['genreNames']>().toEqualTypeOf<
			readonly string[] | undefined
		>();
	});
});
