import { describe, expect, it } from 'vitest';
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

	it('unwraps the envelope and stamps the type without changing the cached answer', async () => {
		const untyped = withoutType(album());
		const fake = fakeFetch([{ body: page([untyped]) }]);
		const client = testClient(fake.fetch);
		const first = await client.getAlbum('5001');
		expect(first).toEqual(album());
		(first as { attributes: { name: string } }).attributes = { name: 'Changed By Caller' };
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
		expect(result.map((track) => [track.id, track.type])).toEqual([
			['1', 'songs'],
			['7', 'music-videos'],
			['2', 'songs'],
		]);
		const whole = await client.getAlbum('5001', { include: ['tracks'] });
		expect(whole?.relationships?.tracks?.data).toHaveLength(4);
		expect(fake.paths()).toEqual(['/us/albums/5001?include=tracks']);
	});

	it('answers [] for the tracks of an unknown album', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		await expect(testClient(fake.fetch).getAlbumTracks('404404')).resolves.toEqual([]);
	});

	it('keeps an album for six hours by default', async () => {
		const { APPLE_MUSIC_DEFAULT_TTL } = await import('../../src/apple-music/index');
		expect(APPLE_MUSIC_DEFAULT_TTL.albumMs).toBe(6 * 60 * 60 * 1000);
	});
});
