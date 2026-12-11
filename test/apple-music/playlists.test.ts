import { describe, expect, expectTypeOf, it } from 'vitest';
import { isAppleMusicMusicVideoTrack, appleMusicPreviewOf } from '../../src/apple-music/index';
import type {
	AppleMusicMusicVideoResource,
	AppleMusicNested,
	AppleMusicPlaylistResource,
	AppleMusicSongResource,
	AppleMusicTrackList,
	AppleMusicTrackResource,
} from '../../src/apple-music/index';
import { fakeFetch, musicVideo, page, playlist, song, testClient, withoutType } from './fixtures';

describe('apple-music playlists: track entries', () => {
	it('drops a track whose type is neither songs nor music-videos', async () => {
		const fake = fakeFetch([
			{
				body: page([
					{
						...playlist(),
						relationships: {
							tracks: {
								data: [
									song({ id: '1' }),
									{ ...song({ id: '2' }), type: 'library-songs' },
									{ ...song({ id: '3' }), type: 7 },
									musicVideo({ id: '4' }),
									withoutType(song({ id: '5' })),
								],
							},
						},
					},
				]),
			},
		]);
		const list = await testClient(fake.fetch).getPlaylistTracks('pl.test0001');
		expect(list.data.map((track) => `${track.type}:${track.id}`)).toEqual([
			'songs:1',
			'music-videos:4',
			'songs:5',
		]);
	});
});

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

	it('types the nested tracks as unchecked entries and passes them through as sent', async () => {
		const fake = fakeFetch([
			{
				body: page([
					{
						...playlist(),
						relationships: {
							tracks: { data: [musicVideo(), { id: '2', attributes: {} }, { id: '3' }] },
						},
					},
				]),
			},
		]);
		const result = await testClient(fake.fetch).getPlaylist('pl.test0001', { include: ['tracks'] });
		const tracks = result?.relationships?.tracks?.data ?? [];
		expectTypeOf(tracks).toEqualTypeOf<readonly AppleMusicNested<AppleMusicTrackResource>[]>();
		expectTypeOf<NonNullable<AppleMusicPlaylistResource['relationships']>['tracks']>().not.toEqualTypeOf<
			{ data: AppleMusicTrackResource[]; next?: string; href?: string } | undefined
		>();
		// Nothing but the id is promised, and the helpers take such an entry.
		expect(tracks.map((track) => [track.id, track.type, track.attributes?.name])).toEqual([
			['7001', 'music-videos', 'Test Video'],
			['2', undefined, undefined],
			['3', undefined, undefined],
		]);
		expect(tracks.map((track) => isAppleMusicMusicVideoTrack(track))).toEqual([true, false, false]);
		expect(tracks.map((track) => appleMusicPreviewOf(track)?.url)).toEqual([
			'https://video.example.test/7001.m4v',
			undefined,
			undefined,
		]);
		const first = tracks[0];
		if (first !== undefined && isAppleMusicMusicVideoTrack(first)) {
			expectTypeOf(first).toEqualTypeOf<AppleMusicNested<AppleMusicMusicVideoResource>>();
		}
	});

	it('getPlaylistTracks returns the tracks checked: named entries only, an untyped one reads as a song', async () => {
		const fake = fakeFetch([
			{
				body: page([
					{
						...playlist(),
						relationships: {
							tracks: {
								data: [
									withoutType(song()),
									musicVideo(),
									{ id: '2', attributes: {} },
									{ id: '3' },
								],
							},
						},
					},
				]),
			},
			{ status: 404 },
		]);
		const client = testClient(fake.fetch);
		const list = await client.getPlaylistTracks('pl.test0001');
		expectTypeOf(list).toEqualTypeOf<AppleMusicTrackList>();
		expect(list.truncated).toBe(false);
		const tracks = list.data;
		expectTypeOf(tracks).toEqualTypeOf<readonly AppleMusicTrackResource[]>();
		expect(tracks.map((track) => [track.id, track.type, track.attributes.name])).toEqual([
			['1001', 'songs', 'Test Song A'],
			['7001', 'music-videos', 'Test Video'],
		]);
		const video = tracks[1] as AppleMusicTrackResource;
		if (isAppleMusicMusicVideoTrack(video))
			expectTypeOf(video).toEqualTypeOf<AppleMusicMusicVideoResource>();
		else expectTypeOf(video).toEqualTypeOf<AppleMusicSongResource>();
		// The entry of getPlaylist(id, { include: ['tracks'] }) is shared.
		await client.getPlaylist('pl.test0001', { include: ['tracks'] });
		expect(fake.paths()).toEqual(['/us/playlists/pl.test0001?include=tracks']);
		await expect(client.getPlaylistTracks('pl.none')).resolves.toEqual({
			data: [],
			truncated: false,
			missing: true,
		});
	});

	it('getPlaylistTracks follows the next of the tracks relationship up to maxPages', async () => {
		const next = (offset: number): string =>
			`/v1/catalog/us/playlists/pl.test0001/tracks?offset=${String(offset)}`;
		const fake = fakeFetch([
			{
				body: page([
					{
						...playlist(),
						relationships: { tracks: { data: [song({ id: '1' })], next: next(1) } },
					},
				]),
			},
			{ body: page([song({ id: '2' })], next(2)) },
			{ body: page([song({ id: '3' })]) },
		]);
		const client = testClient(fake.fetch);
		const cut = await client.getPlaylistTracks('pl.test0001', { maxPages: 2 });
		expect(cut.data.map((track) => track.id)).toEqual(['1', '2']);
		expect(cut).toMatchObject({ truncated: true, next: next(2) });
		const whole = await client.getPlaylistTracks('pl.test0001');
		expect(whole.data.map((track) => track.id)).toEqual(['1', '2', '3']);
		expect(whole.truncated).toBe(false);
		expect(fake.paths()).toEqual([
			'/us/playlists/pl.test0001?include=tracks',
			'/us/playlists/pl.test0001/tracks?offset=1',
			'/us/playlists/pl.test0001/tracks?offset=2',
		]);
	});

	it('answers null for an unknown playlist', async () => {
		const fake = fakeFetch([{ status: 404 }]);
		await expect(testClient(fake.fetch).getPlaylist('pl.none')).resolves.toBeNull();
	});
});
