import { describe, expect, it, vi } from 'vitest';
import { fakeResponse } from '../core/helpers';
import { album, fakeFetch, musicVideo, page, song, testClient, withoutType } from './fixtures';

describe('apple-music albums', () => {
	it('passes include and extend through, on the single and on the ids route', async () => {
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getAlbum('5001', { include: ['tracks', 'artists'], extend: ['editorialNotes'] });
		await client.getAlbums(['5001'], { include: ['artists'], extend: ['editorialNotes'] });
		await client.getAlbum('5002');
		expect(fake.paths()).toEqual([
			'/us/albums/5001?extend=editorialNotes&include=artists,tracks',
			'/us/albums?extend=editorialNotes&ids=5001&include=artists',
			'/us/albums/5002',
		]);
	});

	it('unwraps the envelope and stamps the type; the result is frozen, so the cached answer cannot change', async () => {
		const untyped = withoutType(album());
		const fake = fakeFetch([{ body: page([untyped]) }]);
		const client = testClient(fake.fetch);
		const first = await client.getAlbum('5001');
		expect(first).toEqual(album());
		expect(() => {
			(first as { attributes: { name: string } }).attributes = { name: 'Changed By Caller' };
		}).toThrow(TypeError);
		expect((await client.getAlbum('5001'))?.attributes.name).toBe('Test Album');
	});

	it('answers null for a 404 and for an ok answer without an entry', async () => {
		const fake = fakeFetch([
			{ status: 404 },
			{ body: page([]) },
			{ body: page([{ id: '3', attributes: {} }]) },
		]);
		const client = testClient(fake.fetch);
		await expect(client.getAlbum('1')).resolves.toBeNull();
		await expect(client.getAlbum('2')).resolves.toBeNull();
		await expect(client.getAlbum('3')).resolves.toBeNull();
	});

	it('returns the mixed tracks with their wire type and shares the include=tracks entry', async () => {
		const untypedSong = withoutType(song({ id: '2' }));
		const tracks = [
			song({ id: '1' }),
			musicVideo({ id: '7' }),
			untypedSong,
			{ id: '4', type: 'songs', attributes: {} },
		];
		const fake = fakeFetch([
			{ body: page([{ ...album(), relationships: { tracks: { data: tracks } } }]) },
		]);
		const client = testClient(fake.fetch);
		const result = await client.getAlbumTracks('5001');
		expect(result.truncated).toBe(false);
		expect(result.next).toBeUndefined();
		expect(result.data.map((track) => [track.id, track.type])).toEqual([
			['1', 'songs'],
			['7', 'music-videos'],
			['2', 'songs'],
		]);
		const whole = await client.getAlbum('5001', { include: ['tracks'] });
		expect(whole?.relationships?.tracks?.data).toHaveLength(4);
		expect(fake.paths()).toEqual(['/us/albums/5001?include=tracks']);
	});

	it('answers an empty, whole list for the tracks of an unknown album', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		await expect(testClient(fake.fetch).getAlbumTracks('404404')).resolves.toEqual({
			data: [],
			truncated: false,
			missing: true,
		});
	});

	it('follows the next of the tracks relationship so a long album comes back whole', async () => {
		const fake = fakeFetch([
			{
				body: page([
					{
						...album(),
						relationships: {
							tracks: {
								data: [song({ id: '1' }), song({ id: '2' })],
								next: '/v1/catalog/us/albums/5001/tracks?offset=2',
							},
						},
					},
				]),
			},
			{
				body: page(
					[musicVideo({ id: '7' }), withoutType(song({ id: '3' }))],
					'/v1/catalog/us/albums/5001/tracks?offset=4',
				),
			},
			{ body: page([song({ id: '5' })]) },
		]);
		const client = testClient(fake.fetch, { language: 'en-GB' });
		const result = await client.getAlbumTracks('5001');
		expect(result.data.map((track) => [track.id, track.type])).toEqual([
			['1', 'songs'],
			['2', 'songs'],
			['7', 'music-videos'],
			['3', 'songs'],
			['5', 'songs'],
		]);
		expect(result).toMatchObject({ truncated: false });
		expect(result.next).toBeUndefined();
		// The first request's `include` does not travel to the relationship route.
		expect(fake.paths()).toEqual([
			'/us/albums/5001?include=tracks&l=en-GB',
			'/us/albums/5001/tracks?l=en-GB&offset=2',
			'/us/albums/5001/tracks?l=en-GB&offset=4',
		]);
		// Every page is a cache entry: the repeat sends nothing.
		await client.getAlbumTracks('5001');
		expect(fake.calls).toHaveLength(3);
	});

	it('stops at the page cap and says so: truncated, with the next that was not followed', async () => {
		const { APPLE_MUSIC_DEFAULT_TRACK_PAGES } = await import('../../src/apple-music/index');
		expect(APPLE_MUSIC_DEFAULT_TRACK_PAGES).toBe(10);
		let offset = 0;
		const endless = (): { data: unknown[]; next: string } => {
			offset += 1;
			return {
				data: [song({ id: String(offset) })],
				next: `/v1/catalog/us/albums/5001/tracks?offset=${String(offset)}`,
			};
		};
		const fetch = vi.fn(async (url: string) => {
			const body = url.includes('/tracks')
				? endless()
				: page([{ ...album(), relationships: { tracks: endless() } }]);
			return fakeResponse({ body });
		});
		const client = testClient(fetch);
		const capped = await client.getAlbumTracks('5001');
		expect(fetch).toHaveBeenCalledTimes(APPLE_MUSIC_DEFAULT_TRACK_PAGES);
		expect(capped.data).toHaveLength(APPLE_MUSIC_DEFAULT_TRACK_PAGES);
		expect(capped.truncated).toBe(true);
		expect(capped.next).toBe('/v1/catalog/us/albums/5001/tracks?offset=10');

		const two = await client.getAlbumTracks('5001', { maxPages: 2, cache: false });
		expect(two.data).toHaveLength(2);
		expect(two.truncated).toBe(true);
		await expect(client.getAlbumTracks('5001', { maxPages: 0 })).rejects.toBeInstanceOf(RangeError);
	});

	it('keeps an album for six hours by default', async () => {
		const { APPLE_MUSIC_DEFAULT_TTL } = await import('../../src/apple-music/index');
		expect(APPLE_MUSIC_DEFAULT_TTL.albumMs).toBe(6 * 60 * 60 * 1000);
	});
});
