import { describe, expect, it } from 'vitest';
import { fakeFetch, musicVideo, page, playlist, song, testClient, withoutType } from './fixtures';

describe('apple-music playlists', () => {
	it('url-encodes the id and passes include and extend', async () => {
		const fake = fakeFetch([{ body: page([playlist({ id: 'pl.test/0001' })]), repeat: true }]);
		const client = testClient(fake.fetch);
		await client.getPlaylist('pl.test/0001', { include: ['tracks'], extend: ['editorialNotes'] });
		await client.getPlaylists(['pl.b', 'pl.a'], { include: ['curator'] });
		expect(fake.paths()).toEqual([
			'/us/playlists/pl.test%2F0001?extend=editorialNotes&include=tracks',
			'/us/playlists?ids=pl.a,pl.b&include=curator',
		]);
	});

	it('returns the mixed tracks of include=tracks and stamps the playlist type', async () => {
		const untyped = withoutType(playlist());
		const fake = fakeFetch([
			{ body: page([{ ...untyped, relationships: { tracks: { data: [song(), musicVideo()] } } }]) },
		]);
		const result = await testClient(fake.fetch).getPlaylist('pl.test0001', { include: ['tracks'] });
		expect(result?.type).toBe('playlists');
		expect(result?.relationships?.tracks?.data.map((track) => track.type)).toEqual([
			'songs',
			'music-videos',
		]);
		expect(result?.attributes.lastModifiedDate).toBe('2026-03-14T08:00:00Z');
	});

	it('answers null for an unknown playlist', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		await expect(testClient(fake.fetch).getPlaylist('pl.none')).resolves.toBeNull();
	});
});
