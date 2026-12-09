import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, HttpError, RateLimitError, TimeoutError } from '../../src/core/index';
import { createMusicBrainzClient } from '../../src/musicbrainz/index';
import { fakeResponse, heldFetch } from '../core/helpers';
import {
	MBID_A,
	MBID_B,
	TEST_USER_AGENT,
	everyUrlSent,
	mbArtist,
	mbUrlLookup,
	recordingFetch,
	rejectionOf,
} from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');
const URL_US = 'https://music.apple.com/us/artist/1000000001';
const URL_IE = 'https://music.apple.com/ie/artist/1000000001';
const URL_LEGACY = 'https://itunes.apple.com/us/artist/id1000000001';

function settle<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
	return promise.then(
		(value) => ({ ok: true, value }) as const,
		(error: unknown) => ({ ok: false, error }) as const,
	);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(() => {
	// The sub-resources that are not public-domain data are never asked for.
	expect(everyUrlSent.length).toBeGreaterThan(0);
	for (const url of everyUrlSent) {
		expect(url.startsWith('https://musicbrainz.org/ws/2/')).toBe(true);
		const inc = new URL(url).searchParams.get('inc') ?? '';
		expect(inc).not.toMatch(/tags|ratings|annotation|genres/);
		expect(['artist-rels', 'url-rels']).toContain(inc);
	}
});

describe('pacing', () => {
	it('sends three concurrent callers at least a second apart, start to start', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });

		const reads = [MBID_A, MBID_B, MBID_A].map((mbid) => client.getArtistUrlRelations(mbid));
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1_099);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1_100);
		await Promise.all(reads);
		expect(sent.map((request) => request.at - START)).toEqual([0, 1_100, 2_200]);
	});

	it('follows a configured spacing', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, minIntervalMs: 2_000 });
		const reads = [client.getArtistUrlRelations(MBID_A), client.getArtistUrlRelations(MBID_B)];
		await vi.advanceTimersByTimeAsync(2_000);
		await Promise.all(reads);
		expect(sent.map((request) => request.at - START)).toEqual([0, 2_000]);
	});

	it('does not send the next request while one is unanswered', async () => {
		const held = heldFetch();
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });
		void settle(client.getArtistUrlRelations(MBID_A));
		void settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(3_000);
		expect(held.calls).toHaveLength(1);
	});

	it('keeps the turns going after a rejected call, which still waits its turn', async () => {
		const { fetch, sent } = recordingFetch((_url, index) => (index === 0 ? { status: 500 } : mbArtist()));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });

		const failed = settle(client.getArtistUrlRelations(MBID_A));
		const next = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(0);
		const failure = await failed;
		expect(failure.ok).toBe(false);
		expect(!failure.ok && failure.error).toBeInstanceOf(HttpError);
		expect(sent).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(1_099);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await next).ok).toBe(true);
		expect(sent).toHaveLength(2);
	});

	it('sends one attempt per call', async () => {
		const { fetch, sent } = recordingFetch(() => ({ status: 502 }));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		await rejectionOf(client.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(sent).toHaveLength(1);
	});

	it('keeps two clients apart', async () => {
		const first = recordingFetch(() => mbArtist());
		const second = recordingFetch(() => mbArtist());
		await createMusicBrainzClient({
			userAgent: TEST_USER_AGENT,
			fetch: first.fetch,
		}).getArtistUrlRelations(MBID_A);
		await createMusicBrainzClient({
			userAgent: TEST_USER_AGENT,
			fetch: second.fetch,
		}).getArtistUrlRelations(MBID_A);
		expect(second.sent[0]?.at).toBe(START);
	});
});

describe('configuration', () => {
	it('sends the User-Agent on every request', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		await client.getArtistUrlRelations(MBID_A);
		expect(sent[0]?.init?.headers).toEqual({ 'User-Agent': TEST_USER_AGENT, Accept: 'application/json' });

		const fromParts = recordingFetch(() => mbArtist());
		await createMusicBrainzClient({
			userAgent: { name: 'example-app', version: '1.0', contact: 'dev@example.org' },
			fetch: fromParts.fetch,
		}).getArtistUrlRelations(MBID_A);
		expect(fromParts.sent[0]?.init?.headers?.['User-Agent']).toBe('example-app/1.0 (dev@example.org)');
	});

	it('refuses to be built without a User-Agent or with a spacing under a second', () => {
		const { fetch } = recordingFetch();
		expect(() => createMusicBrainzClient({ fetch } as never)).toThrow(ConfigError);
		expect(() => createMusicBrainzClient({ userAgent: 'example-app', fetch })).toThrow(ConfigError);
		expect(() =>
			createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, minIntervalMs: 500 }),
		).toThrow(ConfigError);
		expect(() =>
			createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, minIntervalMs: 1_000 }),
		).not.toThrow();
		expect(() => createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, timeoutMs: 0 })).toThrow(
			ConfigError,
		);
	});

	it('times out after 6 000 ms by default, and after the configured time', async () => {
		const held = heldFetch();
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });
		const outcome = settle(client.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(5_999);
		expect(held.calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		const result = await outcome;
		expect(!result.ok && result.error).toBeInstanceOf(TimeoutError);
		expect(!result.ok && result.error).toMatchObject({ timeoutMs: 6_000, provider: 'musicbrainz' });

		const tuned = createMusicBrainzClient({
			userAgent: TEST_USER_AGENT,
			fetch: heldFetch().fetch,
			timeoutMs: 500,
		});
		const quick = settle(tuned.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(500);
		expect(await quick).toMatchObject({ ok: false, error: { timeoutMs: 500 } });
	});
});

describe('findArtistIdsByUrls', () => {
	it('asks for every URL in one lookup', async () => {
		const { fetch, sent } = recordingFetch(() => mbUrlLookup({ resource: URL_IE, artistIds: [MBID_A] }));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await client.findArtistIdsByUrls([URL_US, URL_IE, URL_LEGACY, URL_US])).toEqual([MBID_A]);

		expect(sent).toHaveLength(1);
		const url = new URL(sent[0]?.url ?? '');
		expect(url.origin + url.pathname).toBe('https://musicbrainz.org/ws/2/url');
		expect(url.searchParams.getAll('resource')).toEqual([URL_US, URL_IE, URL_LEGACY]);
		expect(url.searchParams.get('inc')).toBe('artist-rels');
		expect(url.searchParams.get('fmt')).toBe('json');
	});

	it('reads both answer shapes and returns distinct ids in the order of the URLs', async () => {
		const answers = [
			mbUrlLookup(
				{ resource: URL_IE, artistIds: [MBID_B] },
				{ resource: URL_US, artistIds: [MBID_A, MBID_B] },
			),
			mbUrlLookup({ resource: URL_US, artistIds: [MBID_A] }),
		];
		const { fetch } = recordingFetch((_url, index) => answers[index] ?? { body: {} });
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });

		const several = client.findArtistIdsByUrls([URL_US, URL_IE]);
		const one = client.findArtistIdsByUrls([URL_US]);
		await vi.advanceTimersByTimeAsync(1_100);
		expect(await several).toEqual([MBID_A, MBID_B]);
		expect(await one).toEqual([MBID_A]);
	});

	it('answers a 404 with an empty list', async () => {
		const { fetch } = recordingFetch(() => ({ status: 404, body: { error: 'Not Found' } }));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await client.findArtistIdsByUrls([URL_US])).toEqual([]);
	});

	it('never returns an id from the answer that is not a UUID, and lower-cases an upper-case one', async () => {
		const { fetch } = recordingFetch(() =>
			mbUrlLookup({
				resource: URL_US,
				artistIds: [
					'../../x?inc=',
					'------------------------------------',
					'0000000g-0000-4000-8000-00000000000a',
					MBID_A.toUpperCase(),
				],
			}),
		);
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await client.findArtistIdsByUrls([URL_US])).toEqual([MBID_A]);
	});

	it('refuses more than 100 URLs and malformed input without a request, and answers an empty list', async () => {
		const { fetch, sent } = recordingFetch();
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const many = Array.from(
			{ length: 101 },
			(_, n) => `https://music.apple.com/us/artist/${1000000001 + n}`,
		);
		expect(await rejectionOf(client.findArtistIdsByUrls(many))).toBeInstanceOf(RangeError);
		expect(await rejectionOf(client.findArtistIdsByUrls([''] as string[]))).toBeInstanceOf(TypeError);
		expect(await client.findArtistIdsByUrls([])).toEqual([]);
		expect(sent).toHaveLength(0);
	});
});

describe('getArtistUrlRelations', () => {
	it('reads the URL relations of the artist', async () => {
		const { fetch, sent } = recordingFetch(() =>
			mbArtist({ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001' }),
		);
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await client.getArtistUrlRelations(MBID_A)).toEqual([
			{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001', ended: false },
		]);
		expect(sent[0]?.url).toBe(`https://musicbrainz.org/ws/2/artist/${MBID_A}?inc=url-rels&fmt=json`);
	});

	it('answers a 404 with null', async () => {
		const { fetch } = recordingFetch(() => ({ status: 404 }));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await client.getArtistUrlRelations(MBID_A)).toBeNull();
	});

	it.each([
		'../../x?inc=',
		'------------------------------------',
		'0000000g-0000-4000-8000-00000000000a',
		'',
	])('rejects %j without a request', async (mbid) => {
		const { fetch, sent } = recordingFetch();
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await rejectionOf(client.getArtistUrlRelations(mbid))).toBeInstanceOf(TypeError);
		expect(sent).toHaveLength(0);
	});

	it('accepts an upper-case UUID and sends it lower-cased', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await client.getArtistUrlRelations(MBID_A.toUpperCase())).toEqual([]);
		expect(sent[0]?.url).toContain(`/artist/${MBID_A}?`);
	});
});

describe('declined requests', () => {
	it('rejects a 503 with a rate-limit error and holds the next turn for its Retry-After', async () => {
		const { fetch, sent } = recordingFetch((_url, index) =>
			index === 0 ? { status: 503, headers: { 'Retry-After': '5' } } : mbArtist(),
		);
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });

		const error = await rejectionOf(client.getArtistUrlRelations(MBID_A));
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error).toMatchObject({ status: 503, retryAfterMs: 5_000, provider: 'musicbrainz' });

		const next = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(4_999);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await next).ok).toBe(true);
		expect((sent[1]?.at ?? 0) - START).toBe(5_000);
	});

	it('never sends earlier than a long Retry-After asked: calls reject at once until the pause is over', async () => {
		const { fetch, sent } = recordingFetch((_url, index) =>
			index === 0 ? { status: 503, headers: { 'Retry-After': '120' } } : mbArtist(),
		);
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await rejectionOf(client.getArtistUrlRelations(MBID_A))).toMatchObject({
			status: 503,
			retryAfterMs: 120_000,
		});

		const refused = await rejectionOf(client.getArtistUrlRelations(MBID_B));
		expect(refused).toBeInstanceOf(RateLimitError);
		expect(refused).toMatchObject({ provider: 'musicbrainz', status: 503, retryAfterMs: 120_000 });
		expect((refused as RateLimitError).message).toContain('not sent');

		await vi.advanceTimersByTimeAsync(60_000);
		expect(await rejectionOf(client.findArtistIdsByUrls([URL_US]))).toMatchObject({
			retryAfterMs: 60_000,
		});
		expect(sent).toHaveLength(1);

		// Inside the tolerated wait: queued, and sent when the pause ends.
		await vi.advanceTimersByTimeAsync(50_000);
		const next = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(9_999);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await next).ok).toBe(true);
		expect((sent[1]?.at ?? 0) - START).toBe(120_000);
	});

	it('rejects the callers already queued when a long pause starts', async () => {
		const held = heldFetch();
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });
		const first = rejectionOf(client.getArtistUrlRelations(MBID_A));
		const queued = [
			rejectionOf(client.getArtistUrlRelations(MBID_B)),
			rejectionOf(client.findArtistIdsByUrls([URL_US])),
		];
		await vi.advanceTimersByTimeAsync(0);
		held.calls[0]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '90' } }));
		await vi.advanceTimersByTimeAsync(0);
		await first;
		for (const error of await Promise.all(queued)) {
			expect(error).toBeInstanceOf(RateLimitError);
			expect(error).toMatchObject({ status: 429, retryAfterMs: 90_000 });
		}
		await vi.advanceTimersByTimeAsync(5_000);
		expect(held.calls).toHaveLength(1);
	});

	it.each(['99999999999', 'Fri, 01 Jan 2100 00:00:00 GMT'])(
		'is closed for five minutes at most by the Retry-After %j',
		async (retryAfter) => {
			const { fetch, sent } = recordingFetch((_url, index) =>
				index === 0 ? { status: 503, headers: { 'Retry-After': retryAfter } } : mbArtist(),
			);
			const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
			await rejectionOf(client.getArtistUrlRelations(MBID_A));
			expect(await rejectionOf(client.getArtistUrlRelations(MBID_B))).toMatchObject({
				retryAfterMs: 300_000,
			});

			await vi.advanceTimersByTimeAsync(299_999);
			expect(sent).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect((await settle(client.getArtistUrlRelations(MBID_B))).ok).toBe(true);
			expect((sent[1]?.at ?? 0) - START).toBe(300_000);
		},
	);

	it('follows a configured tolerated wait, and refuses an unusable one', async () => {
		const { fetch, sent } = recordingFetch((_url, index) =>
			index === 0 ? { status: 503, headers: { 'Retry-After': '30' } } : mbArtist(),
		);
		const client = createMusicBrainzClient({
			userAgent: TEST_USER_AGENT,
			fetch,
			maxCooldownWaitMs: 60_000,
		});
		await rejectionOf(client.getArtistUrlRelations(MBID_A));
		const next = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(29_999);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await next).ok).toBe(true);

		for (const maxCooldownWaitMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			let error: unknown;
			try {
				createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, maxCooldownWaitMs });
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'musicbrainz' });
		}
	});

	it('never refuses a call it let wait, when a timer fires a moment early', async () => {
		const { fetch, sent } = recordingFetch((_url, index) =>
			index === 0 ? { status: 503, headers: { 'Retry-After': '20' } } : mbArtist(),
		);
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		await rejectionOf(client.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(15_000);

		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: () => void, ms?: number) =>
			realSetTimeout(handler, Math.max(0, (ms ?? 0) - 1)),
		);

		const waited = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(10_000);
		expect((await waited).ok).toBe(true);
		expect((sent[1]?.at ?? 0) - START).toBeGreaterThanOrEqual(20_000);
	});

	it('rejects a 503 without Retry-After the same way and keeps the usual spacing', async () => {
		const { fetch, sent } = recordingFetch((_url, index) => (index === 0 ? { status: 503 } : mbArtist()));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(await rejectionOf(client.getArtistUrlRelations(MBID_A))).toBeInstanceOf(RateLimitError);
		const next = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(1_100);
		expect((await next).ok).toBe(true);
		expect((sent[1]?.at ?? 0) - START).toBe(1_100);
	});
});
