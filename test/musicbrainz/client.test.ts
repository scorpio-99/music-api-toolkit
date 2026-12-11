import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	DEFAULT_RATE_MARGIN_MS,
	HttpError,
	RateLimitError,
	TimeoutError,
	createQueueTicket,
} from '../../src/core/index';
import { createMusicBrainzClient } from '../../src/musicbrainz/index';
import { fakeResponse, heldFetch } from '../core/helpers';
import {
	MBID_A,
	MBID_B,
	MBID_C,
	TEST_USER_AGENT,
	everyUrlSent,
	mbArtist,
	mbUrlLookup,
	recordingFetch,
	rejectionOf,
} from './helpers';

/** The platform timer, kept from before any test installs a driven one. */
const realSetTimeout = globalThis.setTimeout;

const START = Date.parse('2030-01-01T00:00:00Z');
/** What the rate limiter adds to the spacing. */
const M = DEFAULT_RATE_MARGIN_MS;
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

		const reads = [MBID_A, MBID_B, MBID_C].map((mbid) => client.getArtistUrlRelations(mbid));
		await vi.advanceTimersByTimeAsync(0);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1_099 + M);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1_100 + M);
		await Promise.all(reads);
		expect(sent.map((request) => request.at - START)).toEqual([0, 1_100 + M, 2 * (1_100 + M)]);
	});

	it('follows a configured spacing', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, minIntervalMs: 2_000 });
		const reads = [client.getArtistUrlRelations(MBID_A), client.getArtistUrlRelations(MBID_B)];
		await vi.advanceTimersByTimeAsync(2_000 + M);
		await Promise.all(reads);
		expect(sent.map((request) => request.at - START)).toEqual([0, 2_000 + M]);
	});

	it('at the allowed floor of 1 000 ms the next request starts MORE than a second later', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, minIntervalMs: 1_000 });
		const reads = [client.getArtistUrlRelations(MBID_A), client.getArtistUrlRelations(MBID_B)];
		// Exactly a second later both would fall into one span of a second, ends included.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(M);
		await Promise.all(reads);
		expect(sent.map((request) => request.at - START)).toEqual([0, 1_000 + M]);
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

		await vi.advanceTimersByTimeAsync(1_099 + M);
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
		await vi.advanceTimersByTimeAsync(1_100 + M);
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
			throttle: { maxWaitMs: 60_000 },
		});
		await rejectionOf(client.getArtistUrlRelations(MBID_A));
		const next = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(29_999);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await next).ok).toBe(true);

		for (const maxWaitMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			let error: unknown;
			try {
				createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, throttle: { maxWaitMs } });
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

		const drivenSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: () => void, ms?: number) =>
			drivenSetTimeout(handler, Math.max(0, (ms ?? 0) - 1)),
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
		await vi.advanceTimersByTimeAsync(1_100 + M);
		expect((await next).ok).toBe(true);
		expect((sent[1]?.at ?? 0) - START).toBe(1_100 + M);
	});
});

describe('per-call options', () => {
	it('gives the freed turn to the highest priority, first come first served within one', async () => {
		const { fetch, sent } = recordingFetch(() => mbUrlLookup({ resource: URL_US, artistIds: [MBID_A] }));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const lookup = (tag: string, priority?: 'high' | 'normal' | 'low') =>
			client.findArtistIdsByUrls([`https://example.org/${tag}`], priority ? { priority } : undefined);

		// The first call takes the one slot; the others queue behind it.
		const reads = [
			lookup('first', 'low'),
			lookup('low-1', 'low'),
			lookup('default-1'),
			lookup('high-1', 'high'),
			lookup('normal-1', 'normal'),
			lookup('high-2', 'high'),
			lookup('low-2', 'low'),
		];
		await vi.advanceTimersByTimeAsync(10 * (1_100 + M));
		await Promise.all(reads);
		expect(
			sent.map((request) => new URL(request.url).searchParams.get('resource')?.split('/').pop()),
		).toEqual(['first', 'high-1', 'high-2', 'default-1', 'normal-1', 'low-1', 'low-2']);
		// Priority changes the order, never the spacing.
		expect(sent.map((request) => request.at - START)).toEqual(
			[0, 1, 2, 3, 4, 5, 6].map((turn) => turn * (1_100 + M)),
		);
	});

	it('applies the same order to getArtistUrlRelations', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const reads = [
			client.getArtistUrlRelations(MBID_A),
			client.getArtistUrlRelations(MBID_C, { priority: 'low' }),
			client.getArtistUrlRelations(MBID_B, { priority: 'high' }),
		];
		await vi.advanceTimersByTimeAsync(5_000);
		await Promise.all(reads);
		expect(sent.map((request) => request.url.includes(MBID_B))).toEqual([false, true, false]);
	});

	it('overrides the timeout for one call only', async () => {
		const held = heldFetch();
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });
		const short = settle(client.getArtistUrlRelations(MBID_A, { timeoutMs: 500 }));
		await vi.advanceTimersByTimeAsync(499);
		expect(held.calls[0]?.init?.signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await short).toMatchObject({ ok: false, error: { name: 'TimeoutError', timeoutMs: 500 } });

		const usual = settle(client.findArtistIdsByUrls([URL_US]));
		// Its turn comes one spacing after the first request STARTED.
		await vi.advanceTimersByTimeAsync(1_100 + M - 500);
		expect(held.calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(5_999);
		expect(held.calls[1]?.init?.signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await usual).toMatchObject({ ok: false, error: { name: 'TimeoutError', timeoutMs: 6_000 } });
	});

	it('rejects a wrong option with TypeError or RangeError, named after the module, without a request', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		for (const priority of ['urgent', 'HIGH', 'toString', '', 0, null]) {
			const error = await rejectionOf(
				client.getArtistUrlRelations(MBID_A, { priority: priority as never }),
			);
			expect(error).toBeInstanceOf(TypeError);
			expect((error as Error).message).toBe(
				'musicbrainz: `priority` must be "high", "normal" or "low".',
			);
		}
		for (const timeoutMs of [0, -1, Number.NaN, Infinity, '500']) {
			const error = await rejectionOf(
				client.findArtistIdsByUrls([URL_US], { timeoutMs: timeoutMs as never }),
			);
			expect(error).toBeInstanceOf(RangeError);
			expect(error).not.toBeInstanceOf(ConfigError);
			expect((error as Error).message).toMatch(
				/^musicbrainz: `timeoutMs` must be a positive number, got /,
			);
		}
		expect(await rejectionOf(client.getArtistUrlRelations(MBID_A, 'high' as never))).toBeInstanceOf(
			TypeError,
		);
		expect(sent).toHaveLength(0);
	});
});

describe('wording and refusals', () => {
	const fetch = recordingFetch().fetch;

	function configMessage(config: unknown): string {
		try {
			createMusicBrainzClient(config as never);
		} catch (error) {
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'musicbrainz' });
			return (error as Error).message;
		}
		throw new Error('expected a ConfigError');
	}

	it('prefixes every configuration error with the module', () => {
		const base = { userAgent: TEST_USER_AGENT, fetch };
		expect(configMessage(null)).toMatch(/^musicbrainz: /);
		expect(configMessage('x')).toMatch(/^musicbrainz: /);
		expect(configMessage({ ...base, minIntervalMs: 999 })).toBe(
			'musicbrainz: `minIntervalMs` must be at least 1000, got 999: MusicBrainz allows one request a second.',
		);
		expect(configMessage({ ...base, timeoutMs: 0 })).toBe(
			'musicbrainz: `timeoutMs` must be a positive number, got 0.',
		);
		expect(configMessage({ ...base, throttle: { maxWaitMs: -1 } })).toBe(
			'musicbrainz: `throttle.maxWaitMs` must be a non-negative number, got -1.',
		);
		expect(configMessage({ ...base, throttle: { maxPauseMs: 0 } })).toBe(
			'musicbrainz: `throttle.maxPauseMs` must be a positive number, got 0.',
		);
		// Without a `Retry-After` the next request waits for its spacing: there is no
		// doubling pause to configure.
		expect(configMessage({ ...base, throttle: { baseDelayMs: 1 } })).toContain(
			'unknown option `throttle.baseDelayMs`',
		);
	});

	it('refuses an option it does not read instead of ignoring it', () => {
		expect(configMessage({ userAgent: TEST_USER_AGENT, fetch, minInterval: 2_000 })).toBe(
			'musicbrainz: unknown option `minInterval`; the options are userAgent, fetch, logger, minIntervalMs, timeoutMs, throttle, maxQueueMs, stallBreaker.',
		);
		expect(configMessage({ userAgent: TEST_USER_AGENT, fetch, retry: { attempts: 2 } })).toContain(
			'unknown option `retry`',
		);
	});

	it('prefixes every argument error with the module', async () => {
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(((await rejectionOf(client.getArtistUrlRelations('nope'))) as Error).message).toBe(
			'musicbrainz: `mbid` must be a MusicBrainz id (a UUID).',
		);
		expect(((await rejectionOf(client.findArtistIdsByUrls(['']))) as Error).message).toBe(
			'musicbrainz: `urls` must be an array of non-empty strings.',
		);
		const tooMany = await rejectionOf(
			client.findArtistIdsByUrls(Array.from({ length: 101 }, (_, n) => `https://example.org/${n}`)),
		);
		expect(tooMany).toBeInstanceOf(RangeError);
		expect((tooMany as Error).message).toBe('musicbrainz: at most 100 URLs per lookup, got 101.');
	});
});

describe('a logger of the caller that fails', () => {
	it('never replaces the rate-limit error of a declined request, thrown or rejected', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			const loggers = [
				{
					debug: () => {},
					warn: () => {
						throw new Error('logger.warn threw');
					},
				},
				{
					debug: () => {},
					warn: (async () => Promise.reject(new Error('logger.warn rejected'))) as () => void,
				},
			];
			for (const logger of loggers) {
				vi.setSystemTime(START);
				const { fetch, sent } = recordingFetch((_url, index) =>
					index === 0 ? { status: 503, headers: { 'Retry-After': '3' } } : mbArtist(),
				);
				const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, logger });
				const error = await rejectionOf(client.getArtistUrlRelations(MBID_A));
				expect(error).toBeInstanceOf(RateLimitError);
				expect(error).toMatchObject({ status: 503, retryAfterMs: 3_000 });
				// The pause is in force although the line about it failed.
				const next = settle(client.getArtistUrlRelations(MBID_B));
				await vi.advanceTimersByTimeAsync(2_999);
				expect(sent).toHaveLength(1);
				await vi.advanceTimersByTimeAsync(1);
				expect((await next).ok).toBe(true);
			}
			// An unhandled rejection is reported once the microtasks have drained.
			await new Promise((resolve) => realSetTimeout(resolve, 20));
			expect(unhandled).toEqual([]);
		} finally {
			process.off('unhandledRejection', onUnhandled);
		}
	});
});

describe('configuration refusals that name the module', () => {
	it('names the module on a User-Agent or fetch refusal', () => {
		for (const config of [
			{ userAgent: 'curl/8.0' },
			{ userAgent: { name: 'x y', version: '1', contact: 'dev@example.org' } },
			{ userAgent: TEST_USER_AGENT, fetch: 5 },
		]) {
			let error: unknown;
			try {
				createMusicBrainzClient(config as never);
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect(error).toMatchObject({ provider: 'musicbrainz' });
			expect((error as Error).message).toMatch(/^musicbrainz: /);
		}
	});

	it('refuses null for a configuration value instead of taking its default', () => {
		const { fetch } = recordingFetch(() => ({ body: {} }));
		for (const config of [
			{ minIntervalMs: null },
			{ timeoutMs: null },
			{ throttle: null },
			{ throttle: { maxWaitMs: null } },
		]) {
			expect(
				() => createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, ...(config as object) }),
				JSON.stringify(config),
			).toThrow(ConfigError);
		}
	});
});

describe('queueing', () => {
	it('shares one request between identical lookups in flight, and asks again once it settled', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const reads = [
			client.getArtistUrlRelations(MBID_A),
			client.getArtistUrlRelations(MBID_A.toUpperCase()),
			client.findArtistIdsByUrls([URL_US]),
			client.findArtistIdsByUrls([URL_US, URL_US]),
		];
		await vi.advanceTimersByTimeAsync(5_000);
		const [one, two] = await Promise.all(reads);
		expect(sent).toHaveLength(2);
		expect(one).toEqual(two);
		const again = client.getArtistUrlRelations(MBID_A);
		await vi.advanceTimersByTimeAsync(5_000);
		await again;
		expect(sent).toHaveLength(3);
	});

	it('serves the lookups of one call in the order of the call (ticket)', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const ids = Array.from({ length: 4 }, (_, call) =>
			Array.from({ length: 2 }, (_, step) => `00000000-0000-4000-8000-0000000000${call}${step}`),
		);
		const finished: number[] = [];
		const calls = ids.map(async (steps, call) => {
			const ticket = createQueueTicket();
			for (const mbid of steps) await client.getArtistUrlRelations(mbid, { ticket });
			finished[call] = Date.now() - START;
		});
		await vi.advanceTimersByTimeAsync(30_000);
		await Promise.all(calls);
		expect(sent).toHaveLength(8);
		// The first call is done after its own two turns.
		expect(finished[0]).toBe(1_100 + M);
		for (let call = 1; call < 4; call++) expect(finished[call]).toBeGreaterThan(finished[call - 1] ?? 0);
	});

	it('rejects a lookup not sent within maxQueueMs with a queued TimeoutError, without a request', async () => {
		const { fetch, sent } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, maxQueueMs: 2_000 });
		const reads = [MBID_A, MBID_B, MBID_C].map((mbid) => settle(client.getArtistUrlRelations(mbid)));
		const unbounded = settle(
			client.getArtistUrlRelations('00000000-0000-4000-8000-00000000000d', { maxQueueMs: false }),
		);
		await vi.advanceTimersByTimeAsync(10_000);
		const outcomes = await Promise.all(reads);
		expect(outcomes[0]?.ok).toBe(true);
		expect(outcomes[1]?.ok).toBe(true);
		expect(outcomes[2]).toMatchObject({ ok: false, error: { name: 'TimeoutError', queued: true } });
		expect((await unbounded).ok).toBe(true);
		expect(sent).toHaveLength(3);
	});

	it('refuses a ticket that is not one and a queue bound that is none', async () => {
		const { fetch } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		expect(
			await rejectionOf(client.getArtistUrlRelations(MBID_A, { ticket: {} as never })),
		).toBeInstanceOf(TypeError);
		for (const maxQueueMs of [0, Number.NaN, -5, '1']) {
			expect(
				await rejectionOf(client.getArtistUrlRelations(MBID_A, { maxQueueMs: maxQueueMs as never })),
			).toBeInstanceOf(RangeError);
		}
		for (const maxQueueMs of [0, Number.NaN, null]) {
			expect(() =>
				createMusicBrainzClient({
					userAgent: TEST_USER_AGENT,
					fetch,
					maxQueueMs: maxQueueMs as never,
				}),
			).toThrow(ConfigError);
		}
	});

	it('refuses every lookup without a request for ten seconds after two in a row lost their connection', async () => {
		const { fetch, sent } = recordingFetch((_url, index) => {
			if (index < 2) throw new TypeError('connection reset');
			return mbArtist();
		});
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const first = settle(client.getArtistUrlRelations(MBID_A));
		const second = settle(client.getArtistUrlRelations(MBID_B));
		const third = settle(client.getArtistUrlRelations(MBID_C));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await first).toMatchObject({ ok: false, error: { name: 'NetworkError' } });
		expect(await second).toMatchObject({ ok: false, error: { name: 'NetworkError' } });
		expect(await third).toMatchObject({ ok: false, error: { name: 'StalledError' } });
		expect(sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(10_000);
		expect((await settle(client.getArtistUrlRelations(MBID_C))).ok).toBe(true);
		const off = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, stallBreaker: false });
		expect((await settle(off.getArtistUrlRelations(MBID_A))).ok).toBe(true);
	});

	it('a system clock set back during a pause does not lengthen it', async () => {
		const { fetch, sent } = recordingFetch((_url, index) =>
			index === 0 ? { status: 503, headers: { 'Retry-After': '5' } } : mbArtist(),
		);
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		await rejectionOf(client.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(1_000);
		vi.setSystemTime(Date.now() - 3_600_000);
		const next = settle(client.getArtistUrlRelations(MBID_B));
		await vi.advanceTimersByTimeAsync(4_000);
		expect((await next).ok).toBe(true);
		expect(sent).toHaveLength(2);
	});

	it('leaves no timer behind once the work is done, so a process can exit', async () => {
		const { fetch } = recordingFetch(() => mbArtist());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, maxQueueMs: 60_000 });
		const reads = [MBID_A, MBID_B].map((mbid) =>
			client.getArtistUrlRelations(mbid, { ticket: createQueueTicket() }),
		);
		await vi.advanceTimersByTimeAsync(5_000);
		await Promise.all(reads);
		expect(vi.getTimerCount()).toBe(0);
	});
});
