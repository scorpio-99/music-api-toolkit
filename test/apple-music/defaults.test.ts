import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	APPLE_MUSIC_DEFAULT_CHUNK_SIZES,
	APPLE_MUSIC_DEFAULT_RETRY,
	APPLE_MUSIC_DEFAULT_TRACK_PAGES,
	APPLE_MUSIC_DEFAULT_TTL,
	APPLE_MUSIC_ID_CAPS,
	APPLE_MUSIC_MAX_PAGES,
	createAppleMusicClient,
} from '../../src/apple-music/index';
import type {
	AppleMusicClient,
	AppleMusicTokenRequest,
	AppleMusicTtlConfig,
} from '../../src/apple-music/index';
import type { FetchLike } from '../../src/core/index';
import { DAY_MS, HOUR_MS, MINUTE_MS, fakeResponse, flush, heldFetch, settle, tick } from '../core/helpers';
import {
	album,
	artist,
	chart,
	fakeFetch,
	musicVideo,
	page,
	playlist,
	song,
	unsignedToken,
	type FakeStep,
} from './fixtures';

// Every value a client applies when its configuration leaves the option out. The clients here
// are built with `createAppleMusicClient` itself, not `testClient` (which turns jitter off).

/** A client with nothing configured but the token and the fetch. */
function defaultClient(fetch: FetchLike): AppleMusicClient {
	return createAppleMusicClient({ token: 'token-static', fetch });
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-03-14T12:00:00Z'));
});

afterEach(() => {
	vi.useRealTimers();
});

describe('apple-music defaults: the published constants', () => {
	it('APPLE_MUSIC_DEFAULT_TTL holds every family at its documented lifetime', () => {
		expect(APPLE_MUSIC_DEFAULT_TTL).toEqual({
			searchMs: MINUTE_MS,
			chartsMs: 30 * MINUTE_MS,
			artistMs: 6 * HOUR_MS,
			artistViewsMs: 30 * MINUTE_MS,
			artistRelationshipMs: 3 * HOUR_MS,
			albumMs: 6 * HOUR_MS,
			songMs: DAY_MS,
			musicVideoMs: DAY_MS,
			playlistMs: 6 * HOUR_MS,
			genresMs: DAY_MS,
			storefrontsMs: DAY_MS,
			notFoundMs: 10 * MINUTE_MS,
			maxStaleMs: DAY_MS,
		});
	});

	it('APPLE_MUSIC_DEFAULT_RETRY holds the documented policy', () => {
		expect(APPLE_MUSIC_DEFAULT_RETRY).toEqual({
			attempts: 3,
			retryStatuses: [429, 500, 502, 503, 504],
			baseDelayMs: 500,
			maxDelayMs: 10_000,
			jitterMs: 500,
			onLongRetryAfter: 'fail',
		});
	});

	it('the page bounds', () => {
		expect(APPLE_MUSIC_MAX_PAGES).toBe(100);
		expect(APPLE_MUSIC_DEFAULT_TRACK_PAGES).toBe(10);
		expect(APPLE_MUSIC_ID_CAPS.songs).toBeGreaterThan(APPLE_MUSIC_DEFAULT_CHUNK_SIZES.songs);
	});
});

const WITH_TRACKS = { relationships: { tracks: { data: [song()] } } };
const GENRE = { id: '34', type: 'genres', attributes: { name: 'Music' } };
const STOREFRONT = { id: 'us', type: 'storefronts', attributes: { name: 'Testland' } };

/** A read of one resource family: what it is called, the TTL field it is stored under, that
 *  field's default, the answer, and the read. */
type Family = readonly [
	name: string,
	field: keyof AppleMusicTtlConfig,
	defaultMs: number,
	body: unknown,
	read: (client: AppleMusicClient) => Promise<unknown>,
];

const FAMILIES: readonly Family[] = [
	['search', 'searchMs', MINUTE_MS, { results: {} }, (client) => client.search('test')],
	[
		'searchSuggestions',
		'searchMs',
		MINUTE_MS,
		{ results: { suggestions: [] } },
		(client) => client.searchSuggestions('test'),
	],
	[
		'getCharts',
		'chartsMs',
		30 * MINUTE_MS,
		{ results: { songs: [chart([song()])] } },
		(client) => client.getCharts({ types: ['songs'] }),
	],
	['getArtist', 'artistMs', 6 * HOUR_MS, page([artist()]), (client) => client.getArtist('9001')],
	[
		'getArtist with views',
		'artistViewsMs',
		30 * MINUTE_MS,
		page([artist()]),
		(client) => client.getArtist('9001', { views: ['top-songs'] }),
	],
	['getArtists', 'artistMs', 6 * HOUR_MS, page([artist()]), (client) => client.getArtists(['9001'])],
	[
		'getArtistView',
		'artistRelationshipMs',
		3 * HOUR_MS,
		page([song()]),
		(client) => client.getArtistView('9001', 'top-songs'),
	],
	[
		'getArtistAlbums',
		'artistRelationshipMs',
		3 * HOUR_MS,
		page([album()]),
		(client) => client.getArtistAlbums('9001'),
	],
	[
		'getArtistMusicVideos',
		'artistRelationshipMs',
		3 * HOUR_MS,
		page([musicVideo()]),
		(client) => client.getArtistMusicVideos('9001'),
	],
	['getAlbum', 'albumMs', 6 * HOUR_MS, page([album()]), (client) => client.getAlbum('5001')],
	['getAlbums', 'albumMs', 6 * HOUR_MS, page([album()]), (client) => client.getAlbums(['5001'])],
	[
		'getAlbumTracks',
		'albumMs',
		6 * HOUR_MS,
		page([{ ...album(), ...WITH_TRACKS }]),
		(client) => client.getAlbumTracks('5001'),
	],
	['getSong', 'songMs', DAY_MS, page([song()]), (client) => client.getSong('1001')],
	['getSongs', 'songMs', DAY_MS, page([song()]), (client) => client.getSongs(['1001'])],
	['getSongPreview', 'songMs', DAY_MS, page([song()]), (client) => client.getSongPreview('1001')],
	['getMusicVideo', 'musicVideoMs', DAY_MS, page([musicVideo()]), (client) => client.getMusicVideo('7001')],
	[
		'getMusicVideos',
		'musicVideoMs',
		DAY_MS,
		page([musicVideo()]),
		(client) => client.getMusicVideos(['7001']),
	],
	[
		'getMusicVideoPreview',
		'musicVideoMs',
		DAY_MS,
		page([musicVideo()]),
		(client) => client.getMusicVideoPreview('7001'),
	],
	[
		'getPlaylist',
		'playlistMs',
		6 * HOUR_MS,
		page([playlist()]),
		(client) => client.getPlaylist('pl.test0001'),
	],
	[
		'getPlaylists',
		'playlistMs',
		6 * HOUR_MS,
		page([playlist()]),
		(client) => client.getPlaylists(['pl.test0001']),
	],
	[
		'getPlaylistTracks',
		'playlistMs',
		6 * HOUR_MS,
		page([{ ...playlist(), ...WITH_TRACKS }]),
		(client) => client.getPlaylistTracks('pl.test0001'),
	],
	['getGenres', 'genresMs', DAY_MS, page([GENRE]), (client) => client.getGenres()],
	['getStorefront', 'storefrontsMs', DAY_MS, page([STOREFRONT]), (client) => client.getStorefront('us')],
	['listStorefronts', 'storefrontsMs', DAY_MS, page([STOREFRONT]), (client) => client.listStorefronts()],
	['a getAlbum miss', 'notFoundMs', 10 * MINUTE_MS, undefined, (client) => client.getAlbum('404404')],
];

/** A track list of two pages: the one inside the album or playlist answer, and one through
 *  `next`, stored as an entry of its own. */
function twoTrackPages(parent: { readonly href?: string | undefined }): FakeStep[] {
	const next = `${String(parent.href)}/tracks?offset=1`;
	return [
		{ match: '/tracks?offset=1', body: page([song({ id: '1002' })]), repeat: true },
		{ body: page([{ ...parent, relationships: { tracks: { data: [song()], next } } }]), repeat: true },
	];
}

const FOLLOW_UP_PAGES: readonly Family[] = [
	[
		'getAlbumTracks',
		'albumMs',
		6 * HOUR_MS,
		twoTrackPages(album()),
		(client) => client.getAlbumTracks('5001'),
	],
	[
		'getPlaylistTracks',
		'playlistMs',
		6 * HOUR_MS,
		twoTrackPages(playlist()),
		(client) => client.getPlaylistTracks('pl.test0001'),
	],
	[
		'getArtistAlbums',
		'artistRelationshipMs',
		3 * HOUR_MS,
		[
			{ match: 'offset=1', body: page([album({ id: '5002' })]), repeat: true },
			{ body: page([album()], '/v1/catalog/us/artists/9001/albums?offset=1'), repeat: true },
		],
		(client) => client.getArtistAlbums('9001', { maxPages: 2 }),
	],
];

/** One answer per call; a family without a body answers 404 (a miss). An array is the script
 *  itself. */
function familyFetch(body: unknown): ReturnType<typeof fakeFetch> {
	if (Array.isArray(body)) return fakeFetch(body as readonly FakeStep[] as FakeStep[]);
	return fakeFetch([body === undefined ? { status: 404, repeat: true } : { body, repeat: true }]);
}

/** Reads, then reads again `lifetimeMs - 1` and `lifetimeMs + 1` ms after the first read. */
async function expectLifetime(
	client: AppleMusicClient,
	fake: ReturnType<typeof fakeFetch>,
	read: (client: AppleMusicClient) => Promise<unknown>,
	lifetimeMs: number,
): Promise<void> {
	await read(client);
	const requests = fake.calls.length;
	vi.setSystemTime(Date.now() + lifetimeMs - 1);
	await read(client);
	expect(fake.calls).toHaveLength(requests);
	vi.setSystemTime(Date.now() + 2);
	await read(client);
	expect(fake.calls).toHaveLength(2 * requests);
}

describe('apple-music defaults: the lifetime of every resource family', () => {
	it.each(FAMILIES)('%s keeps its answer for the default ttl.%s (%i ms)', async (...row) => {
		const [, , defaultMs, body, read] = row;
		const fake = familyFetch(body);
		await expectLifetime(defaultClient(fake.fetch), fake, read, defaultMs);
	});

	it.each(FOLLOW_UP_PAGES)('%s keeps a follow-up page for the default ttl.%s (%i ms)', async (...row) => {
		const [, , defaultMs, body, read] = row;
		const fake = familyFetch(body);
		await expectLifetime(defaultClient(fake.fetch), fake, read, defaultMs);
		// Each read was two requests: the page inside the first answer, and the one through `next`.
		expect(fake.calls).toHaveLength(4);
	});

	it.each([...FAMILIES, ...FOLLOW_UP_PAGES])(
		'%s keeps its answer for ttl.%s as configured',
		async (...row) => {
			const [, field, , body, read] = row;
			const fake = familyFetch(body);
			// Every other field keeps its default, a minute or more: only the field the family is
			// stored under can let the answer expire after a second.
			const client = createAppleMusicClient({
				token: 'token-static',
				fetch: fake.fetch,
				ttl: { [field]: 1000 },
			});
			await expectLifetime(client, fake, read, 1000);
		},
	);
});

describe('apple-music defaults: the client', () => {
	it('sends to https://api.music.apple.com under the storefront us', async () => {
		const fake = fakeFetch([{ body: page([album()]) }]);
		await defaultClient(fake.fetch).getAlbum('5001');
		expect(fake.calls.map((call) => call.url)).toEqual([
			'https://api.music.apple.com/v1/catalog/us/albums/5001',
		]);
	});

	it('keeps six requests open at most', async () => {
		const held = heldFetch();
		const client = defaultClient(held.fetch);
		const reads = Array.from({ length: 7 }, (_, index) => settle(client.getAlbum(String(index + 1))));
		await flush();
		expect(held.calls).toHaveLength(6);
		held.calls[0]?.respond(fakeResponse({ body: page([album({ id: '1' })]) }));
		await flush();
		expect(held.calls).toHaveLength(7);
		for (const call of held.calls.slice(1)) call.respond(fakeResponse({ body: page([album()]) }));
		expect((await Promise.all(reads)).every((outcome) => outcome.ok)).toBe(true);
	});

	it('times a request out after 15 s', async () => {
		const held = heldFetch();
		const read = settle(defaultClient(held.fetch).getAlbum('5001'));
		await tick(14_999);
		expect(held.calls[0]?.init?.signal?.aborted).toBe(false);
		await tick(1);
		const outcome = await read;
		expect(outcome).toMatchObject({ ok: false, error: { name: 'TimeoutError', timeoutMs: 15_000 } });
		expect(held.calls).toHaveLength(1);
	});

	it('gives the token supplier the request timeout, 15 s', async () => {
		const getToken = (): Promise<string> => new Promise<string>(() => {});
		const fake = fakeFetch([{ body: page([album()]) }]);
		const read = settle(createAppleMusicClient({ getToken, fetch: fake.fetch }).getAlbum('5001'));
		await tick(14_999);
		let settled = false;
		void read.then(() => (settled = true));
		await flush();
		expect(settled).toBe(false);
		await tick(1);
		expect(await read).toMatchObject({ ok: false, error: { name: 'TimeoutError', timeoutMs: 15_000 } });
		expect(fake.calls).toHaveLength(0);
	});

	it.each([429, 500, 502, 503, 504])('repeats a %i after 500 ms, three attempts in all', async (status) => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const fake = fakeFetch([{ status, repeat: true }]);
		const read = settle(defaultClient(fake.fetch).getAlbum('5001'));
		await tick(499);
		expect(fake.calls).toHaveLength(1);
		await tick(1);
		expect(fake.calls).toHaveLength(2);
		await tick(60_000);
		expect(fake.calls).toHaveLength(3);
		expect(await read).toMatchObject({ ok: false, error: { status } });
	});

	it.each([400, 403, 501])('does not repeat a %i', async (status) => {
		const fake = fakeFetch([{ status, repeat: true }]);
		expect(await settle(defaultClient(fake.fetch).getAlbum('5001'))).toMatchObject({
			ok: false,
			error: { status },
		});
		expect(fake.calls).toHaveLength(1);
	});

	it('adds up to 500 ms of jitter to the back-off of a status that is no throttle answer', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		const fake = fakeFetch([{ status: 500 }, { body: page([album()]) }]);
		const read = settle(defaultClient(fake.fetch).getAlbum('5001'));
		// 500 ms of back-off and half of the 500 ms of jitter.
		await tick(749);
		expect(fake.calls).toHaveLength(1);
		await tick(1);
		expect(fake.calls).toHaveLength(2);
		expect(await read).toMatchObject({ ok: true });
	});

	it('asks for a new token once 300 s or less are left of the held one', async () => {
		const now = Math.floor(Date.now() / 1000);
		const first = unsignedToken({ exp: now + 1000 }, 'first');
		const second = unsignedToken({ exp: now + 100_000 }, 'second');
		const asked: AppleMusicTokenRequest['reason'][] = [];
		const getToken = (request: AppleMusicTokenRequest): string => {
			asked.push(request.reason);
			return request.reason === 'initial' ? first : second;
		};
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = createAppleMusicClient({ getToken, fetch: fake.fetch });
		await client.getAlbum('1');
		vi.setSystemTime(Date.now() + 699_999);
		await client.getAlbum('2');
		expect(asked).toEqual(['initial']);
		vi.setSystemTime(Date.now() + 1);
		await client.getAlbum('3');
		expect(asked).toEqual(['initial', 'expiring']);
	});

	it('repeats a failed expiring ask no sooner than 60 s later', async () => {
		const now = Math.floor(Date.now() / 1000);
		const held = unsignedToken({ exp: now + 200 });
		let asks = 0;
		const getToken = (request: AppleMusicTokenRequest): string => {
			asks++;
			if (request.reason === 'expiring') throw new Error('signing service down');
			return held;
		};
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = createAppleMusicClient({ getToken, fetch: fake.fetch });
		await client.getAlbum('1');
		await client.getAlbum('2');
		expect(asks).toBe(2);
		vi.setSystemTime(Date.now() + 59_999);
		await client.getAlbum('3');
		expect(asks).toBe(2);
		vi.setSystemTime(Date.now() + 1);
		await client.getAlbum('4');
		expect(asks).toBe(3);
	});

	it("asks a supplier only by the held token's exp", async () => {
		const now = Math.floor(Date.now() / 1000);
		let asks = 0;
		const getToken = (): string => {
			asks++;
			return unsignedToken({ exp: now + 100_000 });
		};
		const fake = fakeFetch([{ body: page([album()]), repeat: true }]);
		const client = createAppleMusicClient({ getToken, fetch: fake.fetch });
		await client.getAlbum('1');
		vi.setSystemTime(Date.now() + 2 * HOUR_MS);
		await client.getAlbum('2');
		await flush();
		expect(asks).toBe(1);
	});

	it('bounds no wait in the queue', async () => {
		const held = heldFetch();
		const client = createAppleMusicClient({
			token: 'token-static',
			fetch: held.fetch,
			concurrency: 1,
			timeoutMs: 2 * HOUR_MS,
		});
		const first = settle(client.getAlbum('1'));
		const second = settle(client.getAlbum('2'));
		await flush();
		expect(held.calls).toHaveLength(1);
		// The second request waits an hour for the one slot and is still sent.
		await tick(HOUR_MS);
		held.calls[0]?.respond(fakeResponse({ body: page([album({ id: '1' })]) }));
		await flush();
		expect(held.calls).toHaveLength(2);
		held.calls[1]?.respond(fakeResponse({ body: page([album({ id: '2' })]) }));
		expect(await first).toMatchObject({ ok: true });
		expect(await second).toMatchObject({ ok: true });
	});

	it('refuses every request for 10 s after two requests in a row stalled', async () => {
		const held = heldFetch();
		const client = defaultClient(held.fetch);
		const stalled = [
			settle(client.getAlbum('1', { cache: false })),
			settle(client.getAlbum('2', { cache: false })),
		];
		await tick(15_000);
		for (const outcome of await Promise.all(stalled)) {
			expect(outcome).toMatchObject({ ok: false, error: { name: 'TimeoutError' } });
		}
		expect(await settle(client.getAlbum('3'))).toMatchObject({
			ok: false,
			error: { name: 'StalledError' },
		});
		expect(held.calls).toHaveLength(2);
		await tick(9_999);
		expect(await settle(client.getAlbum('4'))).toMatchObject({
			ok: false,
			error: { name: 'StalledError' },
		});
		await tick(1);
		const after = settle(client.getAlbum('5'));
		await flush();
		expect(held.calls).toHaveLength(3);
		held.calls[2]?.respond(fakeResponse({ body: page([album({ id: '5' })]) }));
		expect(await after).toMatchObject({ ok: true });
	});

	it('doubles an unnamed throttle pause up to 60 s', async () => {
		const fake = fakeFetch([{ status: 429, repeat: true }]);
		const client = createAppleMusicClient({
			token: 'token-static',
			fetch: fake.fetch,
			retry: { attempts: 1 },
		});
		// Eight 429s in a row, each sent once the pause of the one before is over: 500 ms
		// doubled seven times is 64 s.
		for (let answer = 1; answer <= 8; answer++) {
			if (answer > 1) await tick(70_000);
			expect(await settle(client.getAlbum(String(answer)))).toMatchObject({
				ok: false,
				error: { status: 429 },
			});
		}
		expect(fake.calls).toHaveLength(8);
		expect(await settle(client.getAlbum('9'))).toMatchObject({
			ok: false,
			error: { status: 429, retryAfterMs: 60_000 },
		});
	});

	it('pauses for a Retry-After of at most 300 s', async () => {
		const fake = fakeFetch([
			{ status: 429, headers: { 'Retry-After': '3600' } },
			{ body: page([album()]), repeat: true },
		]);
		const client = defaultClient(fake.fetch);
		expect(await settle(client.getAlbum('1'))).toMatchObject({ ok: false, error: { status: 429 } });
		expect(await settle(client.getAlbum('2'))).toMatchObject({
			ok: false,
			error: { status: 429, retryAfterMs: 300_000 },
		});
		await tick(300_000);
		expect(await settle(client.getAlbum('2'))).toMatchObject({ ok: true });
		expect(fake.calls).toHaveLength(2);
	});

	it('keeps 16 MiB of JSON text in its own cache, dropping the least recently used beyond', async () => {
		const large = (id: string): unknown => page([album({ id, name: id.repeat(9 * 1024 * 1024) })]);
		const fake = fakeFetch([
			{ match: '/albums/1', body: large('1'), repeat: true },
			{ match: '/albums/2', body: large('2'), repeat: true },
		]);
		const client = defaultClient(fake.fetch);
		await client.getAlbum('1');
		await client.getAlbum('2');
		await client.getAlbum('2');
		expect(fake.calls).toHaveLength(2);
		// Two answers of 9 MiB each do not fit: the older one went.
		await client.getAlbum('1');
		expect(fake.paths()).toEqual(['/us/albums/1', '/us/albums/2', '/us/albums/1']);
	});
});
