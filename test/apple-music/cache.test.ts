import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppleMusicError, isAppleMusicEmptyRelationship } from '../../src/apple-music/index';
import { createMemoryCache } from '../../src/core/index';
import type { Cache } from '../../src/core/index';
import { deferred, fakeResponse, flush, heldFetch } from '../core/helpers';
import { NO_RELATED, album, artist, chart, errorBody, fakeFetch, page, song, testClient } from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

/** A memory cache that records every key it is asked for. */
function recordingCache(): { cache: Cache; keys: string[] } {
	const inner = createMemoryCache();
	const keys: string[] = [];
	const cache: Cache = {
		wrap: (key, ttlMs, fetcher, options) => {
			keys.push(key);
			return inner.wrap(key, ttlMs, fetcher, options);
		},
		peek: (key) => inner.peek(key),
		clear: (prefixes) => inner.clear(prefixes),
	};
	return { cache, keys };
}

describe('apple-music cache: keys', () => {
	it('answers a second identical call without a fetch', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch, { cache: createMemoryCache() });
		const first = await client.getAlbum('5001');
		const second = await client.getAlbum(5001);
		expect(second).toEqual(first);
		expect(fake.calls).toHaveLength(1);
	});

	it('caches in a memory cache of its own when none is configured', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001');
		await client.getAlbum('5001');
		expect(fake.calls).toHaveLength(1);
		// Not shared between clients.
		await testClient(fake.fetch).getAlbum('5001');
		expect(fake.calls).toHaveLength(2);
	});

	it('fetches again for another storefront and for another language', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001');
		await client.getAlbum('5001', { storefront: 'de' });
		await client.getAlbum('5001', { language: 'de-DE' });
		await client.getAlbum('5001', { language: 'en-GB' });
		await client.getAlbum('5001', { storefront: 'de' });
		await client.getAlbum('5001', { language: 'en-GB' });
		expect(fake.paths()).toEqual([
			'/us/albums/5001',
			'/de/albums/5001',
			'/us/albums/5001?l=de-DE',
			'/us/albums/5001?l=en-GB',
		]);
	});

	it('carries module prefix, version, storefront and language in every key, and never the token', async () => {
		const { cache, keys } = recordingCache();
		const fake = fakeFetch([
			{ match: '/genres', body: page([{ id: '34', attributes: { name: 'Music' } }]) },
			{ body: page([album()]), repeat: true },
		]);
		const client = testClient(fake.fetch, {
			cache,
			token: 'token-secret-value',
			storefront: 'de',
			language: 'de-DE',
		});
		await client.getAlbum('5001', { include: ['tracks'] });
		await client.getGenres({ language: null });
		await client.listStorefronts();
		expect(keys).toEqual([
			'apple-music:catalog:v1:de:de-DE:/albums/5001?include=tracks',
			'apple-music:catalog:v1:de:-:/genres?',
			'apple-music:catalog:v1:-:de-DE:/storefronts?',
		]);
		expect(keys.join('\n')).not.toContain('token-secret-value');
	});

	it('files request() under a key of its own, apart from the typed methods', async () => {
		const { cache, keys } = recordingCache();
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch, { cache });
		await client.getAlbum('5001');
		await client.request('/albums/5001', { cache: { ttlMs: 1000 } });
		await client.request('/v1/storefronts', { cache: { ttlMs: 1000 } });
		expect(keys).toEqual([
			'apple-music:catalog:v1:us:-:/albums/5001?',
			'apple-music:raw:v1:us:-:/albums/5001?',
			'apple-music:raw:v1:-:-:/storefronts?',
		]);
		expect(fake.calls).toHaveLength(3);
	});

	it('ignores the order of types, include and ids', async () => {
		const fake = fakeFetch([
			{ match: '/search', body: { results: {} }, repeat: true },
			{ match: '/songs', body: page([song({ id: '1' }), song({ id: '2' })]), repeat: true },
			{ body: page([album()]), repeat: true },
		]);
		const client = testClient(fake.fetch);
		await client.search('test', { types: ['songs', 'artists'] });
		await client.search('test', { types: ['artists', 'songs', 'artists'] });
		await client.getAlbum('5001', { include: ['tracks', 'artists'] });
		await client.getAlbum('5001', { include: ['artists', 'tracks'] });
		await client.getSongs(['2', '1']);
		await client.getSongs(['1', '2']);
		expect(fake.paths()).toEqual([
			'/us/search?term=test&types=artists,songs',
			'/us/albums/5001?include=artists,tracks',
			'/us/songs?ids=1,2',
		]);
	});
});

describe('apple-music cache: what is stored', () => {
	it('stores nothing for a request that throws', async () => {
		const fake = fakeFetch([{ status: 403 }, { body: page([album()]) }]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbum('5001')).rejects.toMatchObject({ status: 403 });
		await expect(client.getAlbum('5001')).resolves.toMatchObject({ id: '5001' });
		expect(fake.calls).toHaveLength(2);
	});

	it('remembers a single-resource 404 as null for ttl.notFoundMs only', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([{ status: 404 }, { body: page([album()]) }]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbum('5001')).resolves.toBeNull();
		vi.setSystemTime(Date.now() + 10 * 60_000 - 1);
		await expect(client.getAlbum('5001')).resolves.toBeNull();
		expect(fake.calls).toHaveLength(1);
		vi.setSystemTime(Date.now() + 1);
		await expect(client.getAlbum('5001')).resolves.toMatchObject({ id: '5001' });
		expect(fake.calls).toHaveLength(2);
	});

	it('never hands request() a remembered miss or an empty page a typed method stored', async () => {
		const fake = fakeFetch([
			{ match: '/albums/9', status: 404, repeat: true },
			{ match: '/music-videos', status: 404, body: NO_RELATED, repeat: true },
		]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbum('9')).resolves.toBeNull();
		await expect(client.getArtistMusicVideos('5')).resolves.toEqual({ data: [] });
		// The raw document was asked for: what Apple answered is a 404, and that throws.
		const missing = await client
			.request('/albums/9', { cache: { ttlMs: 60_000 } })
			.catch((error: unknown) => error);
		expect(missing).toBeInstanceOf(AppleMusicError);
		expect(missing).toMatchObject({ status: 404 });
		const none = await client
			.request('/artists/5/music-videos', { cache: { ttlMs: 60_000 } })
			.catch((error: unknown) => error);
		expect(isAppleMusicEmptyRelationship(none)).toBe(true);
		expect(fake.calls).toHaveLength(4);
	});

	it('returns an empty chart and an empty genre list without storing them', async () => {
		const fake = fakeFetch([
			{ match: '/charts', body: { results: { songs: [chart([])], albums: [] } } },
			{ match: '/charts', body: { results: { songs: [chart([song()])], albums: [] } } },
			{ match: '/genres', body: page([]) },
			{ match: '/genres', body: page([{ id: '34', attributes: { name: 'Music' } }]) },
		]);
		const client = testClient(fake.fetch);
		const empty = await client.getCharts({ types: ['songs', 'albums'] });
		expect(empty.songs[0]?.data).toEqual([]);
		expect((await client.getCharts({ types: ['songs', 'albums'] })).songs[0]?.data).toHaveLength(1);
		await client.getCharts({ types: ['albums', 'songs'] });
		expect(await client.getGenres()).toEqual([]);
		expect(await client.getGenres()).toHaveLength(1);
		await client.getGenres();
		expect(fake.calls).toHaveLength(4);
	});

	it('never answers a failure with an older copy', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([{ body: page([album()]) }, { status: 403, repeat: true }]);
		const client = testClient(fake.fetch, { ttl: { albumMs: 1000 } });
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + 1001);
		await expect(client.getAlbum('5001')).rejects.toMatchObject({ status: 403 });
	});
});

describe('apple-music cache: per-call control', () => {
	it('refresh fetches despite a fresh entry and overwrites it', async () => {
		const fake = fakeFetch([
			{ body: page([album({ name: 'Old Name' })]) },
			{ body: page([album({ name: 'New Name' })]) },
		]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001');
		await expect(client.getAlbum('5001', { refresh: true })).resolves.toMatchObject({
			attributes: { name: 'New Name' },
		});
		await expect(client.getAlbum('5001')).resolves.toMatchObject({ attributes: { name: 'New Name' } });
		expect(fake.calls).toHaveLength(2);
	});

	it('a failing refresh throws and leaves the old entry in place', async () => {
		const fake = fakeFetch([{ body: page([album({ name: 'Old Name' })]) }, { status: 403 }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001');
		await expect(client.getAlbum('5001', { refresh: true })).rejects.toMatchObject({ status: 403 });
		await expect(client.getAlbum('5001')).resolves.toMatchObject({ attributes: { name: 'Old Name' } });
		expect(fake.calls).toHaveLength(2);
	});

	it('cache: false neither reads nor writes, per call and per client', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001', { cache: false });
		await client.getAlbum('5001');
		await client.getAlbum('5001', { cache: false });
		expect(fake.calls).toHaveLength(3);

		const off = fakeFetch([{ body: page([album()]), repeat: true }]);
		const uncached = testClient(off.fetch, { cache: false });
		await uncached.getAlbum('5001');
		await uncached.getAlbum('5001');
		expect(off.calls).toHaveLength(2);
	});

	it('applies ttl overrides from the configuration and from the call', async () => {
		vi.useFakeTimers();
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch, { ttl: { albumMs: 1000 } });
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + 999);
		await client.getAlbum('5001');
		expect(fake.calls).toHaveLength(1);
		vi.setSystemTime(Date.now() + 2);
		await client.getAlbum('5001');
		expect(fake.calls).toHaveLength(2);

		await client.getAlbum('7', { cache: { ttlMs: 50 } });
		vi.setSystemTime(Date.now() + 51);
		await client.getAlbum('7', { cache: { ttlMs: 50 } });
		expect(fake.calls).toHaveLength(4);
	});

	it('keeps default TTLs at or below 24 hours', async () => {
		const { APPLE_MUSIC_DEFAULT_TTL } = await import('../../src/apple-music/index');
		for (const ttl of Object.values(APPLE_MUSIC_DEFAULT_TTL))
			expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
	});
});

describe('apple-music cache: requests in flight', () => {
	it.each([
		['the default cache', undefined],
		['caching switched off', false as const],
	])('shares one fetch between simultaneous identical calls with %s', async (_label, cache) => {
		const held = heldFetch();
		const client = testClient(held.fetch, { cache });
		const both = Promise.all([client.getArtist('9001'), client.getArtist('9001')]);
		await flush();
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ body: page([artist()]) }));
		const [first, second] = await both;
		expect(first).toEqual(second);
		expect(held.calls).toHaveLength(1);
	});

	it('does not share a call that opted out with cache: false', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch);
		const all = Promise.all([client.getArtist('9001'), client.getArtist('9001', { cache: false })]);
		await flush();
		expect(held.calls).toHaveLength(2);
		for (const call of held.calls) call.respond(fakeResponse({ body: page([artist()]) }));
		await all;
	});

	it('joins a request that already holds a slot, whatever the priorities', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1 });
		const low = client.getArtist('9001', { priority: 'low' });
		await flush();
		const high = client.getArtist('9001', { priority: 'high' });
		await flush();
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ body: page([artist()]) }));
		await Promise.all([low, high]);
	});

	it('joins a lower-priority request that is still queued and moves it up to its own priority', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1 });
		const blocker = client.getAlbum('1');
		await flush();
		const low = client.getArtist('9001', { priority: 'low' });
		const normal = client.getAlbum('2');
		await flush();
		const high = client.getArtist('9001', { priority: 'high' });
		const lowAgain = client.getArtist('9001', { priority: 'low' });
		await flush();
		for (let index = 0; index < 3; index++) {
			held.calls[index]?.respond(fakeResponse({ body: page([index === 1 ? artist() : album()]) }));
			await flush();
		}
		await Promise.all([blocker, low, normal, high, lowAgain]);
		// One request for the artist, and it went ahead of the normal one: the high reader
		// brought its place in the queue to the flight it joined.
		expect(held.calls.map((call) => call.url.split('/us')[1])).toEqual([
			'/albums/1',
			'/artists/9001',
			'/albums/2',
		]);
	});

	it('sends ONE request for one key however many readers outrank the first', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 6 });
		const readers = [client.getArtist('9001')];
		for (let index = 0; index < 20; index++) readers.push(client.getArtist('9001', { priority: 'high' }));
		await flush();
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ body: page([artist()]) }));
		const answers = await Promise.all(readers);
		expect(answers.every((answer) => answer?.id === answers[0]?.id)).toBe(true);
		expect(held.calls).toHaveLength(1);
	});

	it('sends ONE request when better-ranked readers arrive while the token supplier is still asked', async () => {
		const held = heldFetch();
		const gate = deferred<string>();
		const client = testClient(held.fetch, { getToken: () => gate.promise });
		const prefetch = client.getArtist('9001', { priority: 'low' });
		await flush();
		const readers = Array.from({ length: 20 }, () => client.getArtist('9001'));
		await flush();
		gate.resolve('token-from-supplier');
		await flush();
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ body: page([artist()]) }));
		await Promise.all([prefetch, ...readers]);
		expect(held.calls).toHaveLength(1);
	});

	it('shares one failure between the readers of a key, whatever their priorities', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1 });
		const blocker = client.getAlbum('1');
		await flush();
		const readers = (['low', 'high', 'normal', 'high'] as const).map((priority) =>
			client.getArtist('9001', { priority }).catch((error: unknown) => error),
		);
		await flush();
		held.calls[0]?.respond(fakeResponse({ body: page([album()]) }));
		await flush();
		held.calls[1]?.respond(fakeResponse({ status: 400, body: errorBody('40000', 'Bad Request') }));
		const outcomes = await Promise.all(readers);
		await blocker;
		expect(held.calls).toHaveLength(2);
		expect(outcomes.every((outcome) => outcome instanceof AppleMusicError)).toBe(true);
	});

	it('repeats a promoted request at the promoted priority after a back-off', async () => {
		vi.useFakeTimers();
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1, retry: { attempts: 2, baseDelayMs: 10 } });
		const low = client.getArtist('9001', { priority: 'low' });
		await flush();
		const high = client.getArtist('9001', { priority: 'high' });
		await flush();
		// A 500 backs off this request alone (a 429 or 503 would pause every request).
		held.calls[0]?.respond(fakeResponse({ status: 500 }));
		await flush();
		// While the artist request sleeps, the slot is taken and a normal request queues.
		const blocker = client.getAlbum('1');
		await flush();
		const normal = client.getAlbum('2');
		await vi.advanceTimersByTimeAsync(10);
		held.calls[1]?.respond(fakeResponse({ body: page([album()]) }));
		await flush();
		held.calls[2]?.respond(fakeResponse({ body: page([artist()]) }));
		await flush();
		held.calls[3]?.respond(fakeResponse({ body: page([album()]) }));
		await Promise.all([low, high, blocker, normal]);
		expect(held.calls.map((call) => call.url.split('/us')[1])).toEqual([
			'/artists/9001',
			'/albums/1',
			'/artists/9001',
			'/albums/2',
		]);
	});
});

describe('apple-music cache: a queued refresh and a reader that outranks it', () => {
	it('answers the reader from the fresh entry instead of sending it to the network', async () => {
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1 });
		const warm = client.getArtist('9001');
		await flush();
		held.calls[0]?.respond(fakeResponse({ body: page([artist({ name: 'Stored Name' })]) }));
		await warm;

		const blocker = client.getAlbum('1');
		await flush();
		const refresh = client.getArtist('9001', { priority: 'low', refresh: true });
		await flush();
		// Settles while the only slot is still taken: it never queued.
		await expect(client.getArtist('9001', { priority: 'high' })).resolves.toMatchObject({
			attributes: { name: 'Stored Name' },
		});
		expect(held.calls).toHaveLength(2);

		held.calls[1]?.respond(fakeResponse({ body: page([album()]) }));
		await flush();
		held.calls[2]?.respond(fakeResponse({ body: page([artist({ name: 'New Name' })]) }));
		await Promise.all([blocker, refresh]);
		expect(held.calls.map((call) => call.url.split('/us')[1])).toEqual([
			'/artists/9001',
			'/albums/1',
			'/artists/9001',
		]);
	});

	it('joins a reader that asks for the network itself, and one whose entry has aged out, to the queued refresh', async () => {
		vi.useFakeTimers();
		const held = heldFetch();
		const client = testClient(held.fetch, { concurrency: 1, ttl: { artistMs: 1000 } });
		const warm = client.getArtist('9001');
		await flush();
		held.calls[0]?.respond(fakeResponse({ body: page([artist()]) }));
		await warm;

		const blocker = client.getAlbum('1');
		await flush();
		const low = client.getArtist('9001', { priority: 'low', refresh: true });
		const normal = client.getAlbum('2');
		await flush();
		const highRefresh = client.getArtist('9001', { priority: 'high', refresh: true });
		vi.setSystemTime(Date.now() + 1001);
		const highStale = client.getArtist('9001', { priority: 'high' });
		for (let index = 1; index < 4; index++) {
			await flush();
			held.calls[index]?.respond(
				fakeResponse({ body: page([index === 2 ? artist({ name: 'New Name' }) : album()]) }),
			);
		}
		const [, first, second, third] = await Promise.all([blocker, low, highRefresh, highStale, normal]);
		expect([first, second, third].map((answer) => answer?.attributes.name)).toEqual([
			'New Name',
			'New Name',
			'New Name',
		]);
		// One refresh for the three of them, sent at the best of their priorities.
		expect(held.calls.map((call) => call.url.split('/us')[1])).toEqual([
			'/artists/9001',
			'/albums/1',
			'/artists/9001',
			'/albums/2',
		]);
	});
});

describe('a per-call cache.ttlMs', () => {
	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '60' as unknown as number])(
		'throws RangeError for %s before any request',
		async (ttlMs) => {
			const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
			const client = testClient(fake.fetch);
			await expect(client.getAlbum('5001', { cache: { ttlMs } })).rejects.toBeInstanceOf(RangeError);
			await expect(client.request('/albums/5001', { cache: { ttlMs } })).rejects.toBeInstanceOf(
				RangeError,
			);
			expect(fake.calls).toHaveLength(0);
		},
	);

	it('accepts 0: the answer is fetched and not stored', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001', { cache: { ttlMs: 0 } });
		await client.getAlbum('5001', { cache: { ttlMs: 0 } });
		expect(fake.calls).toHaveLength(2);
	});

	it('governs the read too: an entry stored for longer is fetched again once older than ttlMs', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001');
		// 0: fetched although a six-hour entry was stored a moment ago.
		await client.getAlbum('5001', { cache: { ttlMs: 0 } });
		expect(fake.calls).toHaveLength(2);
		// Inside its own lifetime the stored entry answers.
		await client.getAlbum('5001', { cache: { ttlMs: 1000 } });
		expect(fake.calls).toHaveLength(2);
		vi.setSystemTime(Date.now() + 1000);
		await client.getAlbum('5001', { cache: { ttlMs: 1000 } });
		expect(fake.calls).toHaveLength(3);
		// The default read still trusts the entry it stored.
		await client.getAlbum('5001');
		expect(fake.calls).toHaveLength(3);
	});

	it("is still a plain read for staleOnError 'reads' when it forces the fetch", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const onStale = vi.fn();
		const fake = fakeFetch([{ body: page([album()]) }, { status: 500, repeat: true }]);
		const client = testClient(fake.fetch, { staleOnError: 'reads', onStale, retry: { attempts: 1 } });
		await client.getAlbum('5001');
		vi.setSystemTime(Date.now() + 2000);
		await expect(client.getAlbum('5001', { cache: { ttlMs: 1000 } })).resolves.toMatchObject({
			id: '5001',
		});
		expect(onStale).toHaveBeenCalledTimes(1);
		await expect(client.getAlbum('5001', { refresh: true })).rejects.toBeInstanceOf(AppleMusicError);
	});
});

describe('apple-music cache: a remembered miss', () => {
	it('lives no longer than the resource lifetime when that is shorter than notFoundMs', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const fake = fakeFetch([{ status: 404, repeat: true }]);
		const client = testClient(fake.fetch, { ttl: { albumMs: 1000 } });
		await expect(client.getAlbum('1')).resolves.toBeNull();
		vi.setSystemTime(Date.now() + 999);
		await client.getAlbum('1');
		expect(fake.calls).toHaveLength(1);
		vi.setSystemTime(Date.now() + 2);
		await client.getAlbum('1');
		expect(fake.calls).toHaveLength(2);
	});
});
