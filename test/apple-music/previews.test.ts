import { describe, expect, it } from 'vitest';
import { ARTWORK, fakeFetch, musicVideo, page, song, testClient } from './fixtures';

describe('apple-music previews', () => {
	it('returns the preview of a song with its link back to Apple Music', async () => {
		const fake = fakeFetch([{ body: page([song()]) }]);
		const preview = await testClient(fake.fetch).getSongPreview('1001');
		expect(fake.paths()).toEqual(['/us/songs/1001']);
		expect(preview).toEqual({
			id: '1001',
			type: 'songs',
			url: 'https://audio.example.test/1001.m4a',
			appleMusicUrl: 'https://music.example.test/us/album/test-album/5001?i=1001',
			name: 'Test Song A',
			artistName: 'Test Artist',
			artwork: ARTWORK,
		});
	});

	it('answers null for a song without a preview, from the cached resource', async () => {
		const fake = fakeFetch([
			{ match: '/songs/1', body: page([song({ id: '1', previews: [] })]) },
			{ match: '/songs/2', body: page([song({ id: '2', previews: undefined })]) },
			{ status: 404 },
		]);
		const client = testClient(fake.fetch);
		await expect(client.getSongPreview('1')).resolves.toBeNull();
		await expect(client.getSongPreview('1')).resolves.toBeNull();
		await expect(client.getSongPreview('2')).resolves.toBeNull();
		await expect(client.getSongPreview('3')).resolves.toBeNull();
		// Shares the entry of the plain resource fetch.
		await expect(client.getSong('1')).resolves.toMatchObject({ id: '1' });
		expect(fake.calls).toHaveLength(3);
	});

	it('carries the hlsUrl of a music video preview', async () => {
		const fake = fakeFetch([{ body: page([musicVideo()]) }]);
		const preview = await testClient(fake.fetch).getMusicVideoPreview(7001);
		expect(fake.paths()).toEqual(['/us/music-videos/7001']);
		expect(preview).toMatchObject({
			id: '7001',
			type: 'music-videos',
			url: 'https://video.example.test/7001.m4v',
			hlsUrl: 'https://video.example.test/7001.m3u8',
			appleMusicUrl: 'https://music.example.test/us/music-video/test-video/7001',
		});
	});
});
