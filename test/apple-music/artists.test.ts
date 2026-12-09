import { describe, expect, expectTypeOf, it } from 'vitest';
import { AppleMusicError, isEmptyRelationship } from '../../src/apple-music/index';
import type {
	AppleMusicAlbumResource,
	AppleMusicArtistBatchOptions,
	AppleMusicArtistOptions,
	AppleMusicArtistResource,
	AppleMusicClient,
	AppleMusicMusicVideoResource,
	AppleMusicPage,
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
	song,
	testClient,
	withoutType,
} from './fixtures';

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
			AppleMusicPage<AppleMusicSongResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'similar-artists')).toEqualTypeOf<
			AppleMusicPage<AppleMusicArtistResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'singles')).toEqualTypeOf<
			AppleMusicPage<AppleMusicAlbumResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'featured-playlists')).toEqualTypeOf<
			AppleMusicPage<AppleMusicPlaylistResource>
		>();
		expectTypeOf(await client.getArtistView('1', 'top-music-videos')).toEqualTypeOf<
			AppleMusicPage<AppleMusicMusicVideoResource>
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

	it('throws for a 404 with any other code on a relationship route', async () => {
		const fake = fakeFetch([
			{ status: 404, body: errorBody('40400', 'Resource Not Found'), repeat: true },
		]);
		const client = testClient(fake.fetch);
		const failure = await client.getArtistAlbums('1').catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(AppleMusicError);
		expect(failure).toMatchObject({ status: 404, code: '40400' });
		expect(isEmptyRelationship(failure)).toBe(false);
		await expect(client.getArtistAlbums('1')).rejects.toBeInstanceOf(AppleMusicError);
		expect(fake.calls).toHaveLength(2);
	});

	it('lets request() callers recognise an empty relationship', async () => {
		const fake = fakeFetch([{ status: 404, body: NO_RELATED }]);
		const failure = await testClient(fake.fetch)
			.request('/artists/9001/music-videos')
			.catch((error: unknown) => error);
		expect(isEmptyRelationship(failure)).toBe(true);
		expect(isEmptyRelationship(new Error('40403'))).toBe(false);
	});

	it('answers null for an unknown artist and rejects an unknown view name', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		const client = testClient(fake.fetch);
		await expect(client.getArtist('1')).resolves.toBeNull();
		await expect(client.getArtistView('1', 'not-a-view' as 'singles')).rejects.toBeInstanceOf(TypeError);
	});
});
