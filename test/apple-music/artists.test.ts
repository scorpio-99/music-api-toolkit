import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { AppleMusicError, isAppleMusicEmptyRelationship } from '../../src/apple-music/index';
import type {
	AppleMusicAlbumResource,
	AppleMusicArtistBatchOptions,
	AppleMusicArtistOptions,
	AppleMusicArtistResource,
	AppleMusicClient,
	AppleMusicMusicVideoResource,
	AppleMusicNested,
	AppleMusicRelationshipPage,
	AppleMusicPlaylistResource,
	AppleMusicSongResource,
} from '../../src/apple-music/index';
import {
	NO_RELATED,
	album,
	artist,
	errorBody,
	fakeFetch,
	musicVideo,
	page,
	recordingLogger,
	song,
	testClient,
	withoutType,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('apple-music artists', () => {
	it('sends views, include and extend on the single route', async () => {
		const views = {
			'top-songs': page([song()]),
			'full-albums': page([album()], '/v1/catalog/us/artists/9001/view/full-albums?offset=1'),
		};
		const fake = fakeFetch([{ body: page([{ ...artist(), views }]), repeat: true }]);
		const client = testClient(fake.fetch);
		const result = await client.getArtist('9001', {
			views: ['top-songs', 'full-albums'],
			include: ['genres'],
			extend: ['editorialNotes'],
		});
		expect(fake.paths()).toEqual([
			'/us/artists/9001?extend=editorialNotes&include=genres&views=full-albums,top-songs',
		]);
		expect(result?.type).toBe('artists');
		expect(result?.views?.['top-songs']?.data).toEqual([song()]);
		expect(result?.views?.['full-albums']?.next).toContain('offset=1');
	});

	it('types the entries inside views as unchecked and getArtistView entries as checked', async () => {
		const views = { 'full-albums': page([{ id: '5', attributes: {} }, { id: '6' }]) };
		const fake = fakeFetch([
			{ match: '/view/', body: page([withoutType(album()), { id: '6' }]) },
			{ body: page([{ ...artist(), views }]) },
		]);
		const client = testClient(fake.fetch);
		const result = await client.getArtist('9001', { views: ['full-albums'] });
		const nested = result?.views?.['full-albums']?.data ?? [];
		expectTypeOf(nested).toEqualTypeOf<readonly AppleMusicNested<AppleMusicAlbumResource>[]>();
		expectTypeOf<(typeof nested)[number]['attributes']>().toEqualTypeOf<
			Partial<AppleMusicAlbumResource['attributes']> | undefined
		>();
		expectTypeOf<(typeof nested)[number]['type']>().toEqualTypeOf<'albums' | undefined>();
		// Passed through as sent: the type says no more than that.
		expect(nested).toEqual([{ id: '5', attributes: {} }, { id: '6' }]);

		const checked = await client.getArtistView('9001', 'full-albums');
		expectTypeOf(checked.data).toEqualTypeOf<readonly AppleMusicAlbumResource[]>();
		expect(checked.data).toEqual([album()]);
	});

	it('has no views option on the multi-id route', async () => {
		expectTypeOf<AppleMusicArtistOptions>().toHaveProperty('views');
		expectTypeOf<AppleMusicArtistBatchOptions>().not.toHaveProperty('views');
		expectTypeOf<NonNullable<Parameters<AppleMusicClient['getArtists']>[1]>>().not.toHaveProperty(
			'views',
		);

		const fake = fakeFetch([{ body: page([artist()]) }]);
		await testClient(fake.fetch).getArtists(['9001'], { include: ['albums'] });
		expect(fake.paths()).toEqual(['/us/artists?ids=9001&include=albums']);
	});

	it('types a view page by the name of the view', async () => {
		const client = testClient(fakeFetch([{ status: 404, body: NO_RELATED, repeat: true }]).fetch);
		expectTypeOf(await client.getArtistView('1', 'top-songs')).toEqualTypeOf<
			AppleMusicRelationshipPage<AppleMusicSongResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'similar-artists')).toEqualTypeOf<
			AppleMusicRelationshipPage<AppleMusicArtistResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'singles')).toEqualTypeOf<
			AppleMusicRelationshipPage<AppleMusicAlbumResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'featured-playlists')).toEqualTypeOf<
			AppleMusicRelationshipPage<AppleMusicPlaylistResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'top-music-videos')).toEqualTypeOf<
			AppleMusicRelationshipPage<AppleMusicMusicVideoResource>
		>();
	});

	it('fetches one view as its own route and stamps what the view lists', async () => {
		const untyped = withoutType(song({ id: '1' }));
		const fake = fakeFetch([
			{ match: 'top-songs', body: page([untyped]) },
			{ match: 'similar-artists', body: page([{ id: '2', attributes: { name: 'Other Artist' } }]) },
		]);
		const client = testClient(fake.fetch);
		const songs = await client.getArtistView('9001', 'top-songs', { limit: 20 });
		const similar = await client.getArtistView('9001', 'similar-artists');
		expect(fake.paths()).toEqual([
			'/us/artists/9001/view/top-songs?limit=20',
			'/us/artists/9001/view/similar-artists',
		]);
		expect(songs.data[0]?.type).toBe('songs');
		expect(similar.data[0]?.type).toBe('artists');
	});

	it('sends sort on the albums and music-videos relationships', async () => {
		const fake = fakeFetch([
			{
				match: '/albums',
				body: page([album(), { id: 'nameless', attributes: { artistName: 'Test Artist' } }]),
			},
			{ body: page([musicVideo()]) },
		]);
		const client = testClient(fake.fetch);
		const albums = await client.getArtistAlbums('9001', { sort: '-releaseDate', limit: 100 });
		const videos = await client.getArtistMusicVideos(9001, { sort: 'releaseDate' });
		expect(fake.paths()).toEqual([
			'/us/artists/9001/albums?limit=100&sort=-releaseDate',
			'/us/artists/9001/music-videos?sort=releaseDate',
		]);
		// The nameless record is dropped.
		expect(albums.data).toEqual([album()]);
		expect(videos.data).toEqual([musicVideo()]);
	});

	it('reads 404 + 40403 as an empty page and remembers it', async () => {
		const fake = fakeFetch([{ status: 404, body: NO_RELATED, repeat: true }]);
		const client = testClient(fake.fetch);
		await expect(client.getArtistMusicVideos('9001')).resolves.toEqual({ data: [] });
		await expect(client.getArtistMusicVideos('9001')).resolves.toEqual({ data: [] });
		await expect(client.getArtistView('9001', 'singles')).resolves.toEqual({ data: [] });
		expect(fake.calls).toHaveLength(2);
	});

	it('reads a 404 with any other code on a relationship route as an empty page, remembered for ttl.notFoundMs', async () => {
		vi.useFakeTimers();
		const logger = recordingLogger();
		const fake = fakeFetch([
			{ status: 404, body: errorBody('40400', 'Resource Not Found') },
			{ status: 404, text: 'Not Found' },
			{ body: page([album()]) },
		]);
		const client = testClient(fake.fetch, { logger });
		await expect(client.getArtistAlbums('1')).resolves.toEqual({ data: [], missing: true });
		// Remembered: a sweep over many artists must not ask again for each unknown id.
		vi.setSystemTime(Date.now() + 10 * 60_000 - 1);
		await expect(client.getArtistAlbums('1')).resolves.toEqual({ data: [], missing: true });
		expect(fake.calls).toHaveLength(1);
		expect(logger.warn).not.toHaveBeenCalled();
		// For the miss lifetime only, not for the three hours of a real page.
		vi.setSystemTime(Date.now() + 1);
		await expect(client.getArtistAlbums('1')).resolves.toEqual({ data: [], missing: true });
		expect(fake.calls).toHaveLength(2);
		vi.setSystemTime(Date.now() + 10 * 60_000);
		await expect(client.getArtistAlbums('1')).resolves.toEqual({ data: [album()] });
	});

	it('still throws for a relationship 404 through request(), whatever the code', async () => {
		const fake = fakeFetch([
			{ status: 404, body: errorBody('40400', 'Resource Not Found'), repeat: true },
		]);
		const failure = await testClient(fake.fetch)
			.request('/artists/1/albums')
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AppleMusicError);
		expect(failure).toMatchObject({ status: 404, code: '40400' });
		expect(isAppleMusicEmptyRelationship(failure)).toBe(false);
	});

	it('lets request() callers recognise an empty relationship', async () => {
		const fake = fakeFetch([{ status: 404, body: NO_RELATED }]);
		const failure = await testClient(fake.fetch)
			.request('/artists/9001/music-videos')
			.catch((error: unknown) => error);
		expect(isAppleMusicEmptyRelationship(failure)).toBe(true);
		expect(isAppleMusicEmptyRelationship(new Error('40403'))).toBe(false);
	});

	it('answers null for an unknown artist and rejects an unknown view name', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		const client = testClient(fake.fetch);
		await expect(client.getArtist('1')).resolves.toBeNull();
		await expect(client.getArtistView('1', 'not-a-view' as 'singles')).rejects.toBeInstanceOf(TypeError);
	});

	it.each(['toString', '__proto__', 'constructor', 'hasOwnProperty'])(
		'rejects the inherited name %s as a view, before a request',
		async (view) => {
			const fake = fakeFetch([{ body: { data: [] }, repeat: true }]);
			await expect(testClient(fake.fetch).getArtistView('1', view as 'singles')).rejects.toBeInstanceOf(
				TypeError,
			);
			expect(fake.calls).toHaveLength(0);
		},
	);
});
