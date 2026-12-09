import { describe, expect, it } from 'vitest';
import { album, fakeFetch, page, testClient } from './fixtures';

const albums = (from: number, count: number): ReturnType<typeof album>[] =>
	Array.from({ length: count }, (_, index) => album({ id: String(from + index) }));

describe('apple-music paging', () => {
	it('re-appends limit and language to a next href that dropped them', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 20), '/v1/catalog/de/artists/1/view/singles?offset=20') },
			{ body: page(albums(21, 3)) },
		]);
		const client = testClient(fake.fetch, { storefront: 'de', language: 'de-DE' });
		const result = await client.getArtistView('1', 'singles', { limit: 20, maxPages: 2 });
		expect(fake.paths()).toEqual([
			'/de/artists/1/view/singles?l=de-DE&limit=20',
			'/de/artists/1/view/singles?l=de-DE&limit=20&offset=20',
		]);
		expect(result.data).toHaveLength(23);
		expect(result.next).toBeUndefined();
	});

	it('carries sort, and every other parameter of the first page, onto a next href that dropped them', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2') },
			{ body: page(albums(3, 2), '/v1/catalog/us/artists/1/albums?offset=4&l=en-GB') },
			{ body: page(albums(5, 1)) },
		]);
		const client = testClient(fake.fetch, { language: 'en-GB' });
		const result = await client.getArtistAlbums('1', {
			limit: 2,
			offset: 0,
			sort: '-releaseDate',
			maxPages: 5,
		});
		expect(fake.paths()).toEqual([
			'/us/artists/1/albums?l=en-GB&limit=2&offset=0&sort=-releaseDate',
			'/us/artists/1/albums?l=en-GB&limit=2&offset=2&sort=-releaseDate',
			'/us/artists/1/albums?l=en-GB&limit=2&offset=4&sort=-releaseDate',
		]);
		expect(result.data.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5']);
	});

	it('never sends a parameter twice when the next href carries it, and lets the href win', async () => {
		const fake = fakeFetch([
			{
				body: page(
					albums(1, 2),
					'/v1/catalog/us/artists/1/music-videos?offset=2&sort=releaseDate&limit=2',
				),
			},
			{ body: page([]) },
		]);
		await testClient(fake.fetch).getArtistMusicVideos('1', {
			limit: 50,
			sort: '-releaseDate',
			maxPages: 2,
		});
		expect(fake.paths()[1]).toBe('/us/artists/1/music-videos?limit=2&offset=2&sort=releaseDate');
		expect(fake.paths()[1]?.match(/sort=/g)).toHaveLength(1);
		expect(fake.paths()[1]?.match(/limit=/g)).toHaveLength(1);
	});

	it('keeps a limit the next href does carry', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2&limit=2') },
			{ body: page([]) },
		]);
		await testClient(fake.fetch).getArtistAlbums('1', { limit: 50, maxPages: 2 });
		expect(fake.paths()[1]).toBe('/us/artists/1/albums?limit=2&offset=2');
	});

	it('fetches one page by default and hands back the unfollowed next', async () => {
		const fake = fakeFetch([{ body: page(albums(1, 5), '/v1/catalog/us/artists/1/albums?offset=5') }]);
		const result = await testClient(fake.fetch).getArtistAlbums('1', { limit: 5, offset: 0 });
		expect(fake.calls).toHaveLength(1);
		expect(result.next).toBe('/v1/catalog/us/artists/1/albums?offset=5');
	});

	it('follows maxPages pages of five and returns the next of the last one fetched', async () => {
		const fake = fakeFetch(
			[0, 1, 2, 3, 4].map((index) => ({
				match: index === 0 ? /albums\?limit=2$/ : `offset=${index * 2}`,
				body: page(
					albums(index * 2 + 1, 2),
					index < 4 ? `/v1/catalog/us/artists/1/albums?offset=${(index + 1) * 2}` : undefined,
				),
			})),
		);
		const result = await testClient(fake.fetch).getArtistAlbums('1', { limit: 2, maxPages: 3 });
		expect(fake.calls).toHaveLength(3);
		expect(result.data.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5', '6']);
		expect(result.next).toBe('/v1/catalog/us/artists/1/albums?offset=6');
	});

	it('stops on an empty page', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2') },
			{ body: page([], '/v1/catalog/us/artists/1/albums?offset=4') },
		]);
		const result = await testClient(fake.fetch).getArtistAlbums('1', { maxPages: 10 });
		expect(fake.calls).toHaveLength(2);
		expect(result.data).toHaveLength(2);
	});

	it('refuses a next href for another storefront', async () => {
		const fake = fakeFetch([{ body: page(albums(1, 2), '/v1/catalog/fr/artists/1/albums?offset=2') }]);
		await expect(testClient(fake.fetch).getArtistAlbums('1', { maxPages: 2 })).rejects.toBeInstanceOf(
			TypeError,
		);
		expect(fake.calls).toHaveLength(1);
	});

	it('caches every page as its own entry', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2') },
			{ body: page(albums(3, 2)) },
		]);
		const client = testClient(fake.fetch);
		await client.getArtistAlbums('1', { limit: 2 });
		await client.getArtistAlbums('1', { limit: 2, maxPages: 2 });
		await client.getArtistAlbums('1', { limit: 2, maxPages: 2 });
		expect(fake.calls).toHaveLength(2);
	});

	it('rejects a limit, offset or maxPages that is not a count', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		await expect(client.getArtistAlbums('1', { limit: 0 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.getArtistAlbums('1', { offset: -1 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.getArtistAlbums('1', { maxPages: 0 })).rejects.toBeInstanceOf(RangeError);
		expect(fake.calls).toHaveLength(0);
	});
});
