import { describe, expect, it } from 'vitest';
import { APPLE_MUSIC_MAX_PAGES } from '../../src/apple-music/index';
import { redactUrl } from '../../src/core/index';
import {
	BASE,
	album,
	fakeFetch,
	musicVideo,
	page,
	playlist,
	recordingLogger,
	song,
	testClient,
} from './fixtures';

const albums = (from: number, count: number): ReturnType<typeof album>[] =>
	Array.from({ length: count }, (_, index) => album({ id: String(from + index) }));

describe('apple-music paging', () => {
	it('re-appends limit and language to a next href that dropped them', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 20), '/v1/catalog/de/artists/1/view/singles?offset=20') },
			{ body: page(albums(21, 3)) },
		]);
		const client = testClient(fake.fetch, { storefront: 'de', language: 'de-DE' });
		const result = await client.getArtistView('1', 'singles', { limit: 20, maxPages: 2 });
		expect(fake.paths()).toEqual([
			'/de/artists/1/view/singles?l=de-DE&limit=20',
			'/de/artists/1/view/singles?l=de-DE&limit=20&offset=20',
		]);
		expect(result.data).toHaveLength(23);
		expect(result.next).toBeUndefined();
	});

	it('carries sort, and every other parameter of the first page, onto a next href that dropped them', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2') },
			{ body: page(albums(3, 2), '/v1/catalog/us/artists/1/albums?offset=4&l=en-GB') },
			{ body: page(albums(5, 1)) },
		]);
		const client = testClient(fake.fetch, { language: 'en-GB' });
		const result = await client.getArtistAlbums('1', {
			limit: 2,
			offset: 0,
			sort: '-releaseDate',
			maxPages: 5,
		});
		expect(fake.paths()).toEqual([
			'/us/artists/1/albums?l=en-GB&limit=2&offset=0&sort=-releaseDate',
			'/us/artists/1/albums?l=en-GB&limit=2&offset=2&sort=-releaseDate',
			'/us/artists/1/albums?l=en-GB&limit=2&offset=4&sort=-releaseDate',
		]);
		expect(result.data.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5']);
	});

	it('never sends a parameter twice when the next href carries it, and lets the href win', async () => {
		const fake = fakeFetch([
			{
				body: page(
					albums(1, 2),
					'/v1/catalog/us/artists/1/music-videos?offset=2&sort=releaseDate&limit=2',
				),
			},
			{ body: page([]) },
		]);
		await testClient(fake.fetch).getArtistMusicVideos('1', {
			limit: 50,
			sort: '-releaseDate',
			maxPages: 2,
		});
		expect(fake.paths()[1]).toBe('/us/artists/1/music-videos?limit=2&offset=2&sort=releaseDate');
		expect(fake.paths()[1]?.match(/sort=/g)).toHaveLength(1);
		expect(fake.paths()[1]?.match(/limit=/g)).toHaveLength(1);
	});

	it('keeps a limit the next href does carry', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2&limit=2') },
			{ body: page([]) },
		]);
		await testClient(fake.fetch).getArtistAlbums('1', { limit: 50, maxPages: 2 });
		expect(fake.paths()[1]).toBe('/us/artists/1/albums?limit=2&offset=2');
	});

	it('fetches one page by default and hands back the unfollowed next', async () => {
		const fake = fakeFetch([{ body: page(albums(1, 5), '/v1/catalog/us/artists/1/albums?offset=5') }]);
		const result = await testClient(fake.fetch).getArtistAlbums('1', { limit: 5, offset: 0 });
		expect(fake.calls).toHaveLength(1);
		expect(result.next).toBe('/v1/catalog/us/artists/1/albums?offset=5');
	});

	it('follows maxPages pages of five and returns the next of the last one fetched', async () => {
		const fake = fakeFetch(
			[0, 1, 2, 3, 4].map((index) => ({
				match: index === 0 ? /albums\?limit=2$/ : `offset=${index * 2}`,
				body: page(
					albums(index * 2 + 1, 2),
					index < 4 ? `/v1/catalog/us/artists/1/albums?offset=${(index + 1) * 2}` : undefined,
				),
			})),
		);
		const result = await testClient(fake.fetch).getArtistAlbums('1', { limit: 2, maxPages: 3 });
		expect(fake.calls).toHaveLength(3);
		expect(result.data.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5', '6']);
		expect(result.next).toBe('/v1/catalog/us/artists/1/albums?offset=6');
	});

	it('stops on an empty page', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2') },
			{ body: page([], '/v1/catalog/us/artists/1/albums?offset=4') },
		]);
		const result = await testClient(fake.fetch).getArtistAlbums('1', { maxPages: 10 });
		expect(fake.calls).toHaveLength(2);
		expect(result.data).toHaveLength(2);
	});

	it.each([
		['another storefront', '/v1/catalog/fr/artists/1/albums?offset=2'],
		['the storefront alone', '/v1/catalog/us?offset=2'],
	])('ends the walk at a next href for %s, keeping the pages read and the next', async (_, next) => {
		const fake = fakeFetch([{ body: page(albums(1, 2), next) }]);
		const logger = recordingLogger();
		const result = await testClient(fake.fetch, { logger }).getArtistAlbums('1', { maxPages: 2 });
		expect(result.data.map((entry) => entry.id)).toEqual(['1', '2']);
		expect(result.next).toBe(next);
		expect(fake.calls).toHaveLength(1);
		expect(logger.warn).toHaveBeenCalledWith(
			'apple-music: a `next` the walk cannot follow was not followed',
			{ next: next.slice(0, next.indexOf('?')) },
		);
	});

	it('caches every page as its own entry', async () => {
		const fake = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2') },
			{ body: page(albums(3, 2)) },
		]);
		const client = testClient(fake.fetch);
		await client.getArtistAlbums('1', { limit: 2 });
		await client.getArtistAlbums('1', { limit: 2, maxPages: 2 });
		await client.getArtistAlbums('1', { limit: 2, maxPages: 2 });
		expect(fake.calls).toHaveLength(2);
	});

	it('rejects a limit, offset or maxPages that is not a count', async () => {
		const fake = fakeFetch([]);
		const client = testClient(fake.fetch);
		await expect(client.getArtistAlbums('1', { limit: 0 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.getArtistAlbums('1', { offset: -1 })).rejects.toBeInstanceOf(RangeError);
		await expect(client.getArtistAlbums('1', { maxPages: 0 })).rejects.toBeInstanceOf(RangeError);
		expect(fake.calls).toHaveLength(0);
	});
});

describe('apple-music paging: a next that must not be followed', () => {
	const TOKEN = 'TOKEN-SECRET-abc123.payload-ZZZ.sig-QQQ';
	const tracksNext = (offset: number): string =>
		`/v1/catalog/us/playlists/pl.test0001/tracks?offset=${String(offset)}`;
	const withTracks = (next: string, ...ids: string[]): unknown =>
		page([
			{
				...playlist(),
				relationships: { tracks: { data: ids.map((id) => song({ id })), next } },
			},
		]);

	it('reads a follow-up page that answers 404 as a list that is not whole', async () => {
		const logger = recordingLogger();
		const fake = fakeFetch([
			{ body: withTracks(tracksNext(1), '1') },
			{ status: 404, body: { errors: [{ code: '40400', title: 'Not Found' }] } },
		]);
		const list = await testClient(fake.fetch, { logger }).getPlaylistTracks('pl.test0001');
		expect(list).toMatchObject({ truncated: true, next: tracksNext(1) });
		expect(list.data.map((track) => track.id)).toEqual(['1']);

		const relationship = fakeFetch([
			{ body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=2') },
			{ status: 404 },
		]);
		const result = await testClient(relationship.fetch).getArtistAlbums('1', { maxPages: 3 });
		expect(result).toMatchObject({ next: '/v1/catalog/us/artists/1/albums?offset=2' });
		expect(result.missing).toBeUndefined();
		expect(result.data.map((entry) => entry.id)).toEqual(['1', '2']);
	});

	it('stops at a page whose next points to itself', async () => {
		const logger = recordingLogger();
		const fake = fakeFetch([
			{ body: withTracks(tracksNext(100), '1') },
			{ body: page([song({ id: '2' })], tracksNext(100)), repeat: true },
		]);
		const list = await testClient(fake.fetch, { logger }).getPlaylistTracks('pl.test0001');
		expect(list.data.map((track) => track.id)).toEqual(['1', '2']);
		expect(list).toMatchObject({ truncated: true, next: tracksNext(100) });
		expect(fake.calls).toHaveLength(2);
		expect(logger.warn).toHaveBeenCalledWith(
			'apple-music: a `next` that was already followed ends the walk',
			{ next: '/v1/catalog/us/playlists/pl.test0001/tracks' },
		);
	});

	it('stops at a cycle of two pages, also when the query is spelled in another order', async () => {
		const fake = fakeFetch([
			{ body: withTracks(tracksNext(100), '1') },
			{
				match: 'offset=100',
				body: page([song({ id: '2' })], `${tracksNext(200)}&limit=5`),
				repeat: true,
			},
			{
				match: 'offset=200',
				body: page(
					[song({ id: '3' })],
					'/v1/catalog/us/playlists/pl.test0001/tracks?limit=5&offset=200',
				),
				repeat: true,
			},
		]);
		const list = await testClient(fake.fetch).getPlaylistTracks('pl.test0001', { maxPages: 100 });
		expect(list.data.map((track) => track.id)).toEqual(['1', '2', '3']);
		expect(list.truncated).toBe(true);
		expect(fake.calls).toHaveLength(3);
	});

	it('stops at a next that leads back to the first request of a relationship walk', async () => {
		const fake = fakeFetch([
			{
				body: page(albums(1, 2), '/v1/catalog/us/artists/1/albums?offset=0&limit=2'),
				repeat: true,
			},
		]);
		const result = await testClient(fake.fetch).getArtistAlbums('1', {
			limit: 2,
			offset: 0,
			maxPages: 50,
		});
		expect(result.data.map((entry) => entry.id)).toEqual(['1', '2']);
		expect(result.next).toBe('/v1/catalog/us/artists/1/albums?offset=0&limit=2');
		expect(fake.calls).toHaveLength(1);
	});

	it('keeps a song a playlist holds twice, on one page and across two pages, in order', async () => {
		const fake = fakeFetch([
			{ body: withTracks(tracksNext(3), '1', '2', '1') },
			{ body: page([song({ id: '2' }), musicVideo({ id: '2' }), song({ id: '3' })]) },
		]);
		const list = await testClient(fake.fetch).getPlaylistTracks('pl.test0001');
		expect(list.data.map((track) => `${track.type}:${track.id}`)).toEqual([
			'songs:1',
			'songs:2',
			'songs:1',
			'songs:2',
			'music-videos:2',
			'songs:3',
		]);
		expect(list.truncated).toBe(false);
		expect(fake.calls).toHaveLength(2);
	});

	it.each([
		['another host', 'https://evil.example.test/v1/catalog/us/playlists/pl.test0001/tracks?offset=100'],
		['another host without a scheme', '//evil.example.test/v1/catalog/us/playlists/pl.test0001/tracks'],
		[
			'a host that only starts like the API',
			'https://api.music.apple.com.evil.example.test/v1/catalog/us/x',
		],
		['the API host as userinfo', 'https://api.music.apple.com@evil.example.test/v1/catalog/us/x'],
		['another port', 'https://api.music.apple.com:8443/v1/catalog/us/x'],
		['another scheme', 'http://api.music.apple.com/v1/catalog/us/x'],
		['a path outside /v1/', '/v2/catalog/us/playlists/pl.test0001/tracks?offset=100'],
		['a path that climbs out of /v1/', '/v1/catalog/us/../../../admin?offset=100'],
		['an encoded climb', '/v1/catalog/us/%2e%2E/%2e%2e/admin'],
		['a backslash host', 'https:\\\\evil.example.test/v1/catalog/us/x'],
		['a line break', '/v1/catalog/us/playlists/pl.test0001/tracks\r\nX-Injected: 1'],
	])('never follows %s, and sends the token nowhere', async (_label, next) => {
		const logger = recordingLogger();
		const fake = fakeFetch([
			{ body: withTracks(next, '1') },
			{ body: page([song({ id: '2' })]), repeat: true },
		]);
		const client = testClient(fake.fetch, { token: TOKEN, logger });
		const list = await client.getPlaylistTracks('pl.test0001');
		expect(list).toMatchObject({ truncated: true, next });
		expect(list.data.map((track) => track.id)).toEqual(['1']);
		// The one request is the playlist itself: nothing went out for the `next`.
		expect(fake.calls.map((call) => call.url)).toEqual([
			`${BASE}/us/playlists/pl.test0001?include=tracks`,
		]);
		expect(fake.calls.every((call) => call.headers.Authorization === `Bearer ${TOKEN}`)).toBe(true);
		// Foreign text by definition: logged without its query and userinfo.
		expect(logger.warn).toHaveBeenCalledWith('apple-music: a `next` outside the API was not followed', {
			next: redactUrl(next),
		});

		const relationship = fakeFetch([
			{ body: page(albums(1, 2), next) },
			{ body: page(albums(3, 2)), repeat: true },
		]);
		const result = await testClient(relationship.fetch, { token: TOKEN }).getArtistAlbums('1', {
			maxPages: 5,
		});
		expect(result.next).toBe(next);
		expect(relationship.calls.map((call) => call.url)).toEqual([`${BASE}/us/artists/1/albums`]);
	});

	describe('logs a next it does not follow without its query, a bare parameter included', () => {
		// A parameter without `=` is what the scrub of running text leaves standing: only the
		// redaction of the href itself takes it out.
		const cursor = 'cursor-opaque-7f3a';
		const tracks = '/v1/catalog/us/playlists/pl.test0001/tracks';

		it('after a follow-up page that answered 404', async () => {
			const logger = recordingLogger();
			const next = `${tracks}?${cursor}&offset=1`;
			const fake = fakeFetch([{ body: withTracks(next, '1') }, { status: 404 }]);
			const list = await testClient(fake.fetch, { logger }).getPlaylistTracks('pl.test0001');
			expect(list).toMatchObject({ truncated: true, next });
			expect(logger.warn).toHaveBeenCalledWith(
				'apple-music: a `next` page was not found; the list ends early',
				{
					next: tracks,
				},
			);
		});

		it('for another storefront', async () => {
			const logger = recordingLogger();
			const next = `/v1/catalog/fr/artists/1/albums?${cursor}&offset=2`;
			const fake = fakeFetch([{ body: page(albums(1, 2), next) }]);
			await testClient(fake.fetch, { logger }).getArtistAlbums('1', { maxPages: 2 });
			expect(logger.warn).toHaveBeenCalledWith(
				'apple-music: a `next` the walk cannot follow was not followed',
				{
					next: '/v1/catalog/fr/artists/1/albums',
				},
			);
		});

		it('that was already followed', async () => {
			const logger = recordingLogger();
			const next = `${tracks}?${cursor}&offset=100`;
			const fake = fakeFetch([
				{ body: withTracks(next, '1') },
				{ body: page([song({ id: '2' })], next), repeat: true },
			]);
			await testClient(fake.fetch, { logger }).getPlaylistTracks('pl.test0001');
			expect(fake.calls).toHaveLength(2);
			expect(logger.warn).toHaveBeenCalledWith(
				'apple-music: a `next` that was already followed ends the walk',
				{
					next: tracks,
				},
			);
		});

		it('outside the API', async () => {
			const logger = recordingLogger();
			const next = `https://elsewhere.example.test${tracks}?${cursor}`;
			const fake = fakeFetch([{ body: withTracks(next, '1') }]);
			await testClient(fake.fetch, { logger }).getPlaylistTracks('pl.test0001');
			expect(logger.warn).toHaveBeenCalledWith(
				'apple-music: a `next` outside the API was not followed',
				{
					next: `https://elsewhere.example.test${tracks}`,
				},
			);
		});
	});

	it("follows an absolute next on the client's own base URL, and only to that base", async () => {
		const fake = fakeFetch([
			{
				body: withTracks(
					'https://API.music.apple.com/v1/catalog/us/playlists/pl.test0001/tracks?offset=1',
					'1',
				),
			},
			{ body: page([song({ id: '2' })]) },
		]);
		const list = await testClient(fake.fetch).getPlaylistTracks('pl.test0001');
		expect(list.data.map((track) => track.id)).toEqual(['1', '2']);
		expect(list.truncated).toBe(false);
		expect(fake.calls[1]?.url).toBe(`${BASE}/us/playlists/pl.test0001/tracks?offset=1`);

		const proxied = fakeFetch([
			{
				body: withTracks(
					'https://proxy.example.test/apple/v1/catalog/us/playlists/pl.test0001/tracks?offset=1',
					'1',
				),
			},
			{
				body: page(
					[song({ id: '2' })],
					'https://api.music.apple.com/v1/catalog/us/playlists/pl.test0001/tracks?offset=2',
				),
			},
			{ body: page([song({ id: '3' })]), repeat: true },
		]);
		const behindProxy = await testClient(proxied.fetch, {
			baseUrl: 'https://proxy.example.test/apple/',
		}).getPlaylistTracks('pl.test0001');
		// The proxy's own URL is followed; Apple's host is another host to this client.
		expect(behindProxy.data.map((track) => track.id)).toEqual(['1', '2']);
		expect(behindProxy.truncated).toBe(true);
		expect(proxied.calls.map((call) => call.url)).toEqual([
			'https://proxy.example.test/apple/v1/catalog/us/playlists/pl.test0001?include=tracks',
			'https://proxy.example.test/apple/v1/catalog/us/playlists/pl.test0001/tracks?offset=1',
		]);
	});

	it.each([101, 1000, 1e9, Number.MAX_SAFE_INTEGER])(
		'throws RangeError for maxPages %d before any request',
		async (maxPages) => {
			const fake = fakeFetch([{ body: page(albums(1, 2)), repeat: true }]);
			const client = testClient(fake.fetch);
			await expect(client.getArtistAlbums('1', { maxPages })).rejects.toBeInstanceOf(RangeError);
			await expect(client.getArtistView('1', 'singles', { maxPages })).rejects.toBeInstanceOf(
				RangeError,
			);
			await expect(client.getAlbumTracks('1', { maxPages })).rejects.toBeInstanceOf(RangeError);
			await expect(client.getPlaylistTracks('pl.1', { maxPages })).rejects.toBeInstanceOf(RangeError);
			expect(fake.calls).toHaveLength(0);
		},
	);

	it('accepts maxPages up to APPLE_MUSIC_MAX_PAGES', async () => {
		expect(APPLE_MUSIC_MAX_PAGES).toBe(100);
		const fake = fakeFetch([{ body: page(albums(1, 2)), repeat: true }]);
		const result = await testClient(fake.fetch).getArtistAlbums('1', { maxPages: APPLE_MUSIC_MAX_PAGES });
		expect(result.data).toHaveLength(2);
	});
});
