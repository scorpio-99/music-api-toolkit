import { describe, expect, it } from 'vitest';
import { fakeFetch, musicVideo, page, testClient, withoutType } from './fixtures';

describe('apple-music music videos', () => {
	it('sends include=albums,songs and returns the inline attributes', async () => {
		const video = {
			...musicVideo({ has4K: true, hasHDR: false }),
			relationships: {
				albums: {
					data: [
						{
							id: '5001',
							type: 'albums',
							attributes: {
								name: 'Test Album',
								recordLabel: 'Test Records',
								copyright: '℗ 2026 Test Records',
							},
						},
					],
				},
				songs: {
					data: [
						{
							id: '1001',
							type: 'songs',
							attributes: { name: 'Test Song A', composerName: 'Test Composer' },
						},
					],
				},
			},
		};
		const fake = fakeFetch([{ body: page([video]) }]);
		const result = await testClient(fake.fetch).getMusicVideo('7001', { include: ['songs', 'albums'] });
		expect(fake.paths()).toEqual(['/us/music-videos/7001?include=albums,songs']);
		expect(result?.relationships?.albums?.data[0]?.attributes?.recordLabel).toBe('Test Records');
		expect(result?.relationships?.songs?.data[0]?.attributes?.composerName).toBe('Test Composer');
		expect(result?.attributes.has4K).toBe(true);
	});

	it('carries the video preview with its hlsUrl and stamps the type on a batch', async () => {
		const untyped = withoutType(musicVideo({ id: '7002' }));
		const fake = fakeFetch([{ body: page([untyped, musicVideo({ id: '7001' })]) }]);
		const result = await testClient(fake.fetch).getMusicVideos(['7001', '7002']);
		expect(fake.paths()).toEqual(['/us/music-videos?ids=7001,7002']);
		expect(result.map((entry) => [entry.id, entry.type])).toEqual([
			['7001', 'music-videos'],
			['7002', 'music-videos'],
		]);
		expect(result[0]?.attributes.previews?.[0]).toEqual({
			url: 'https://video.example.test/7001.m4v',
			hlsUrl: 'https://video.example.test/7001.m3u8',
		});
	});

	it('answers null for an unknown video', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		await expect(testClient(fake.fetch).getMusicVideo('404404')).resolves.toBeNull();
	});
});
