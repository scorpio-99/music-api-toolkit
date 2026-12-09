import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import type { Cache } from '../../src/core/index';
import { fakeResponse, flush, heldFetch } from '../core/helpers';
import { album, artist, chart, fakeFetch, page, song, testClient } from './fixtures';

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
			'apple-music:v1:de:de-DE:/albums/5001?include=tracks',
			'apple-music:v1:de:-:/genres?',
			'apple-music:v1:-:de-DE:/storefronts?',
		]);
		expect(keys.join('\n')).not.toContain('token-secret-value');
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

	it('remembers a single-resource 404 as null for ttl.notFound only', async () => {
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
		const client = testClient(fake.fetch, { ttl: { album: 1000 } });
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
		const client = testClient(fake.fetch, { ttl: { album: 1000 } });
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

	it('does not inherit the place of a lower-priority request that is still queued', async () => {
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
		for (let index = 0; index < 4; index++) {
			held.calls[index]?.respond(
				fakeResponse({ body: page([index === 0 || index === 2 ? album() : artist()]) }),
			);
			await flush();
		}
		await Promise.all([blocker, low, normal, high, lowAgain]);
		// The high caller went ahead of the normal one instead of waiting behind it with the
		// queued low request; the second low caller joined the first.
		expect(held.calls.map((call) => call.url.split('/us')[1])).toEqual([
			'/albums/1',
			'/artists/9001',
			'/albums/2',
			'/artists/9001',
		]);
	});
});
