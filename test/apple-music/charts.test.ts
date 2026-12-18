import { describe, expect, it } from 'vitest';
import type { AppleMusicChartsOptions } from '../../src/apple-music/index';
import { album, chart, fakeFetch, musicVideo, playlist, song, testClient, withoutType } from './fixtures';

describe('apple-music charts: arguments and buckets', () => {
	it.each([[{ limit: Number.NaN }], [{ limit: 0 }], [{ offset: -1 }]])(
		'throws RangeError for %j before a request',
		async (options) => {
			const fake = fakeFetch([]);
			await expect(
				testClient(fake.fetch).getCharts({ types: ['songs'], ...options }),
			).rejects.toBeInstanceOf(RangeError);
			expect(fake.calls).toHaveLength(0);
		},
	);

	it('drops a bucket without a chart id instead of making one up', async () => {
		const fake = fakeFetch([
			{
				body: {
					results: {
						songs: [chart([song({ id: '1' })]), { name: 'No Id', data: [song({ id: '2' })] }],
					},
				},
			},
		]);
		const result = await testClient(fake.fetch).getCharts({ types: ['songs'] });
		expect(result.songs.map((entry) => entry.chart)).toEqual(['most-played']);
	});

	it('skips an entry of a chart list that is no object', async () => {
		const fake = fakeFetch([
			{ body: { results: { songs: [null, chart([song({ id: '1' })]), 7], albums: [null] } } },
		]);
		const client = testClient(fake.fetch);
		for (let read = 0; read < 2; read++) {
			const result = await client.getCharts({ types: ['songs', 'albums'] });
			expect(result.songs.map((entry) => entry.chart)).toEqual(['most-played']);
			expect(result.albums).toEqual([]);
		}
		expect(fake.calls).toHaveLength(1);
	});
});

describe('apple-music charts', () => {
	it('requires a non-empty types list', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		await expect(client.getCharts({ types: [] })).rejects.toBeInstanceOf(TypeError);
		await expect(client.getCharts({} as AppleMusicChartsOptions)).rejects.toBeInstanceOf(TypeError);
		expect(fake.calls).toHaveLength(0);
	});

	it('puts types, genre, chart, with, limit and offset into the query', async () => {
		const fake = fakeFetch([{ body: { results: { songs: [chart([song()])] } }, repeat: true }]);
		await testClient(fake.fetch, { storefront: 'de' }).getCharts({
			types: ['songs', 'albums'],
			genre: '14',
			chart: 'most-played',
			with: ['dailyGlobalTopCharts', 'cityCharts'],
			limit: 100,
			offset: 100,
		});
		expect(fake.paths()).toEqual([
			'/de/charts?chart=most-played&genre=14&limit=100&offset=100&types=albums,songs&with=cityCharts,dailyGlobalTopCharts',
		]);
	});

	it('unwraps every bucket, maps music-videos to musicVideos and stamps the types', async () => {
		const untyped = withoutType(album({ id: '2' }));
		const fake = fakeFetch([
			{
				body: {
					results: {
						songs: [{ ...chart([song()]), next: '/v1/catalog/us/charts?offset=1&types=songs' }],
						albums: [chart([untyped], 'Top Albums')],
						'music-videos': [chart([musicVideo()], 'Top Music Videos')],
						playlists: [chart([playlist()], 'Top Playlists')],
						dailyGlobalTopCharts: [
							chart(
								[playlist({ id: 'pl.daily01', name: 'Top 100: Testland' })],
								'Daily Top 100',
								'daily-global-top',
							),
						],
						cityCharts: [
							chart(
								[playlist({ id: 'pl.city01', name: 'Top 25: Test City' })],
								'City Charts',
								'city-top',
							),
						],
					},
				},
			},
		]);
		const results = await testClient(fake.fetch).getCharts({
			types: ['songs', 'albums', 'music-videos', 'playlists'],
			with: ['dailyGlobalTopCharts', 'cityCharts'],
		});
		expect(results.songs).toEqual([
			{
				chart: 'most-played',
				name: 'Top Songs',
				data: [song()],
				next: '/v1/catalog/us/charts?offset=1&types=songs',
			},
		]);
		expect(results.albums[0]?.data).toEqual([album({ id: '2' })]);
		expect(results.musicVideos[0]?.data).toEqual([musicVideo()]);
		expect(results.playlists[0]?.data).toEqual([playlist()]);
		expect(results.dailyGlobalTopCharts?.[0]?.data[0]?.attributes.name).toBe('Top 100: Testland');
		expect(results.cityCharts?.[0]?.chart).toBe('city-top');
	});

	it('answers empty lists for buckets that are missing and leaves the extras out unless asked', async () => {
		const fake = fakeFetch([{ body: { results: { songs: [chart([song(), { id: 'x' }])] } } }]);
		const results = await testClient(fake.fetch).getCharts({ types: ['songs'] });
		expect(results).toEqual({
			songs: [{ chart: 'most-played', name: 'Top Songs', data: [song()] }],
			albums: [],
			musicVideos: [],
			playlists: [],
		});
	});

	it('does not cache an answer in which every requested type is empty', async () => {
		const fake = fakeFetch([
			{ body: { results: { songs: [chart([])], playlists: [chart([playlist()])] } } },
			{ body: { results: { songs: [chart([song()])] } }, repeat: true },
		]);
		const client = testClient(fake.fetch);
		expect((await client.getCharts({ types: ['songs'] })).songs[0]?.data).toEqual([]);
		expect((await client.getCharts({ types: ['songs'] })).songs[0]?.data).toHaveLength(1);
		await client.getCharts({ types: ['songs'] });
		expect(fake.calls).toHaveLength(2);
	});

	it('throws for a genre the storefront does not carry', async () => {
		const fake = fakeFetch([
			{
				status: 400,
				body: { errors: [{ code: '40005', title: 'Invalid Parameter Value', status: '400' }] },
			},
		]);
		await expect(
			testClient(fake.fetch).getCharts({ types: ['songs'], genre: '9999' }),
		).rejects.toMatchObject({ status: 400, code: '40005' });
	});
});
