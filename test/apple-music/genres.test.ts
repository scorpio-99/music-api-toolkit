import { describe, expect, it } from 'vitest';
import { APPLE_MUSIC_ROOT_GENRE_ID } from '../../src/apple-music/index';
import { fakeFetch, page, testClient } from './fixtures';

const GENRES = [
	{ id: '34', attributes: { name: 'Music' } },
	{ id: '14', attributes: { name: 'Pop', parentId: '34', parentName: 'Music' } },
	{ id: '21', attributes: { name: 'Rock', parentId: '34', parentName: 'Music' } },
	{ id: '99', attributes: {} },
];

describe('apple-music genres', () => {
	it('keeps the root node, stamps the type and drops a nameless entry', async () => {
		const fake = fakeFetch([{ body: page(GENRES) }]);
		const genres = await testClient(fake.fetch, { storefront: 'de', language: 'de-DE' }).getGenres();
		expect(fake.paths()).toEqual(['/de/genres?l=de-DE']);
		expect(genres.map((genre) => genre.id)).toEqual([APPLE_MUSIC_ROOT_GENRE_ID, '14', '21']);
		expect(genres[1]).toEqual({
			id: '14',
			type: 'genres',
			attributes: { name: 'Pop', parentId: '34', parentName: 'Music' },
		});
	});

	it('caches per storefront', async () => {
		const fake = fakeFetch([{ body: page(GENRES), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getGenres();
		await client.getGenres();
		await client.getGenres({ storefront: 'jp' });
		expect(fake.paths()).toEqual(['/us/genres', '/jp/genres']);
	});

	it('does not store an empty list', async () => {
		const fake = fakeFetch([{ body: page([]) }, { body: page(GENRES) }]);
		const client = testClient(fake.fetch);
		await expect(client.getGenres()).resolves.toEqual([]);
		await expect(client.getGenres()).resolves.toHaveLength(3);
		expect(fake.calls).toHaveLength(2);
	});

	it('throws when the request fails', async () => {
		const fake = fakeFetch([{ status: 403 }]);
		await expect(testClient(fake.fetch).getGenres()).rejects.toMatchObject({ status: 403 });
	});
});
