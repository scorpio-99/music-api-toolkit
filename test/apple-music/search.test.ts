import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import type { Cache } from '../../src/core/index';
import { album, artist, fakeFetch, musicVideo, playlist, song, testClient, withoutType } from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('apple-music search', () => {
	it('asks for all five types by default and passes limit and offset', async () => {
		const fake = fakeFetch([{ body: { results: {} }, repeat: true }]);
		const client = testClient(fake.fetch);
		await client.search('  test artist ');
		await client.search('tëst & co', { types: ['albums'], limit: 25, offset: 50 });
		expect(fake.paths()).toEqual([
			'/us/search?term=test+artist&types=albums,artists,music-videos,playlists,songs',
			'/us/search?limit=25&offset=50&term=t%C3%ABst+%26+co&types=albums',
		]);
	});

	it('answers an empty or blank term with the empty shape and no fetch', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		const empty = {
			artists: { data: [] },
			albums: { data: [] },
			songs: { data: [] },
			playlists: { data: [] },
			musicVideos: { data: [] },
		};
		await expect(client.search('')).resolves.toEqual(empty);
		await expect(client.search('   ')).resolves.toEqual(empty);
		await expect(client.searchSuggestions(' ')).resolves.toEqual([]);
		expect(fake.calls).toHaveLength(0);
	});

	it('unwraps the envelope into camel-cased pages, stamps the type and keeps next', async () => {
		const untyped = withoutType(song({ id: '1' }));
		const fake = fakeFetch([
			{
				body: {
					results: {
						songs: {
							data: [untyped],
							next: '/v1/catalog/us/search?offset=1&term=test&types=songs',
						},
						artists: { data: [artist()] },
						'music-videos': { data: [musicVideo()] },
					},
				},
			},
		]);
		const results = await testClient(fake.fetch).search('test');
		expect(results.songs).toEqual({
			data: [song({ id: '1' })],
			next: '/v1/catalog/us/search?offset=1&term=test&types=songs',
		});
		expect(results.artists.data).toEqual([artist()]);
		expect(results.musicVideos.data).toEqual([musicVideo()]);
		// Not requested or without hits.
		expect(results.albums).toEqual({ data: [] });
		expect(results.playlists).toEqual({ data: [] });
	});

	it('drops an entry without a name', async () => {
		const fake = fakeFetch([
			{
				body: {
					results: {
						albums: {
							data: [album({ id: '1' }), { id: '2', attributes: {} }, { id: '3' }, null],
						},
					},
				},
			},
		]);
		const results = await testClient(fake.fetch).search('test', { types: ['albums'] });
		expect(results.albums.data.map((entry) => entry.id)).toEqual(['1']);
	});

	it('keeps a search for 60 seconds', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
		const fake = fakeFetch([{ body: { results: {} }, repeat: true }]);
		const client = testClient(fake.fetch);
		await client.search('test');
		vi.setSystemTime(Date.now() + 59_999);
		await client.search('test');
		expect(fake.calls).toHaveLength(1);
		vi.setSystemTime(Date.now() + 2);
		await client.search('test');
		expect(fake.calls).toHaveLength(2);
	});
});

describe('apple-music search: arguments', () => {
	it.each([[{ limit: Number.NaN }], [{ limit: 0 }], [{ limit: 2.5 }], [{ offset: -3 }], [{ offset: 1.5 }]])(
		'throws RangeError for %j before a request',
		async (options) => {
			const fake = fakeFetch([]);
			await expect(testClient(fake.fetch).search('term', options)).rejects.toBeInstanceOf(RangeError);
			expect(fake.calls).toHaveLength(0);
		},
	);
});

describe('apple-music search suggestions', () => {
	it('rejects a limit above 10 before any fetch', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		await expect(client.searchSuggestions('test', { limit: 11 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.searchSuggestions('test', { limit: 0 })).rejects.toBeInstanceOf(RangeError);
		expect(fake.calls).toHaveLength(0);
	});

	it('puts kinds, types and limit into the query', async () => {
		const fake = fakeFetch([{ body: { results: { suggestions: [] } }, repeat: true }]);
		const client = testClient(fake.fetch);
		await client.searchSuggestions('cig');
		await client.searchSuggestions('cig', {
			kinds: ['topResults'],
			types: ['artists', 'songs'],
			limit: 10,
		});
		await client.searchSuggestions('cig', { kinds: ['terms'], types: ['artists'] });
		expect(fake.paths()).toEqual([
			'/us/search/suggestions?kinds=terms,topResults&term=cig&types=albums,artists,music-videos,playlists,songs',
			'/us/search/suggestions?kinds=topResults&limit=10&term=cig&types=artists,songs',
			'/us/search/suggestions?kinds=terms&term=cig',
		]);
	});

	it('parses both kinds in order and skips entries without usable content', async () => {
		const fake = fakeFetch([
			{
				body: {
					results: {
						suggestions: [
							{ kind: 'terms', searchTerm: 'test artist', displayTerm: 'Test Artist' },
							{ kind: 'topResults', content: artist() },
							{ kind: 'topResults' },
							{ kind: 'topResults', content: { id: '8', type: 'songs', attributes: {} } },
							{
								kind: 'topResults',
								content: { id: '9', type: 'stations', attributes: { name: 'Test Station' } },
							},
							{ kind: 'terms' },
							{ kind: 'topResults', content: playlist() },
							{ kind: 'something-new', content: song() },
						],
					},
				},
			},
		]);
		const suggestions = await testClient(fake.fetch).searchSuggestions('test');
		expect(suggestions).toEqual([
			{ kind: 'terms', searchTerm: 'test artist', displayTerm: 'Test Artist' },
			{ kind: 'topResults', content: artist() },
			{ kind: 'topResults', content: playlist() },
		]);
	});
});

describe('apple-music search: storage', () => {
	it('keeps typed terms out of durable storage (persist: false), unlike a resource', async () => {
		const inner = createMemoryCache();
		const seen: { key: string; persist: boolean | undefined }[] = [];
		const cache: Cache = {
			wrap: (key, ttlMs, fetcher, options) => {
				seen.push({ key, persist: options?.persist });
				return inner.wrap(key, ttlMs, fetcher, options);
			},
			peek: (key) => inner.peek(key),
			clear: (prefixes) => inner.clear(prefixes),
		};
		const fake = fakeFetch([
			{ match: '/search/suggestions', body: { results: { suggestions: [] } } },
			{ match: '/search', body: { results: {} } },
			{ body: { data: [album()] } },
		]);
		const client = testClient(fake.fetch, { cache });
		await client.search('test');
		await client.searchSuggestions('te');
		await client.getAlbum('5001');
		expect(seen.map((entry) => entry.persist)).toEqual([false, false, undefined]);
		expect(seen[0]?.key).toContain('/search?');
		expect(seen[1]?.key).toContain('/search/suggestions?');
	});
});
