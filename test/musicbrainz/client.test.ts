import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	DEFAULT_RATE_MARGIN_MS,
	HttpError,
	ParseError,
	createQueueTicket,
} from '../../src/core/index';
import { createMusicBrainzClient } from '../../src/musicbrainz/index';
import { heldFetch, rejectionOf, settle } from '../core/helpers';
import {
	MBID_A,
	MBID_B,
	MBID_C,
	TEST_USER_AGENT,
	everyUrlSent,
	mbArtist,
	mbUrlLookup,
	recordingFetch,
} from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');
/** What the rate limiter adds to the spacing. */
const M = DEFAULT_RATE_MARGIN_MS;
const URL_US = 'https://music.apple.com/us/artist/1000000001';
const URL_IE = 'https://music.apple.com/ie/artist/1000000001';
const URL_LEGACY = 'https://itunes.apple.com/us/artist/id1000000001';

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

/** The sub-resources that are not public-domain data are never asked for. */
function expectCoreDataOnly(urls: readonly string[]): void {
	for (const url of urls) {
		expect(url.startsWith('https://musicbrainz.org/ws/2/')).toBe(true);
		const inc = new URL(url).searchParams.get('inc') ?? '';
		expect(inc).not.toMatch(/tags|ratings|annotation|genres/);
		expect(['artist-rels', 'url-rels']).toContain(inc);
	}
}

// Whatever this file's tests sent through `recordingFetch`, also in a filtered run that sends
// nothing.
afterAll(() => {
	expectCoreDataOnly(everyUrlSent);
});

describe('what is asked for', () => {
	it('asks for the URL relations only, the CC0 core data, in both lookups', async () => {
		const { fetch, sent } = recordingFetch((url) => (url.includes('/url?') ? mbUrlLookup() : mbArtist()));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const reads = [client.findArtistIdsByUrls([URL_US]), client.getArtistUrlRelations(MBID_A)];
		await vi.advanceTimersByTimeAsync(5_000);
		await Promise.all(reads);
		expect(sent).toHaveLength(2);
		expectCoreDataOnly(sent.map((request) => request.url));
		expect(sent.map((request) => new URL(request.url).searchParams.get('inc'))).toEqual([
			'artist-rels',
			'url-rels',
		]);
	});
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
		// Half of a surrogate pair has no UTF-8 form.
		expect(await rejectionOf(client.findArtistIdsByUrls([`${URL_US}\ud83d`]))).toBeInstanceOf(TypeError);
		expect(await client.findArtistIdsByUrls([])).toEqual([]);
		expect(sent).toHaveLength(0);
	});

	it('sends exactly 100 URLs, the ceiling, in one lookup', async () => {
		const { fetch, sent } = recordingFetch(() => mbUrlLookup());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const hundred = Array.from(
			{ length: 100 },
			(_, n) => `https://music.apple.com/us/artist/${1000000001 + n}`,
		);
		expect(await client.findArtistIdsByUrls(hundred)).toEqual([]);
		expect(sent).toHaveLength(1);
		expect(new URL(sent[0]?.url ?? '').searchParams.getAll('resource')).toEqual(hundred);
	});
});

describe('an ok answer that is not the document asked for', () => {
	it('rejects both lookups with a ParseError instead of answering "none"', async () => {
		const { fetch } = recordingFetch(() => ({ body: { error: 'synthetic' } }));
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const urlLookup = rejectionOf(client.findArtistIdsByUrls([URL_US]));
		const artistLookup = rejectionOf(client.getArtistUrlRelations(MBID_A));
		await vi.advanceTimersByTimeAsync(1_100 + M);
		for (const error of [await urlLookup, await artistLookup]) {
			expect(error).toBeInstanceOf(ParseError);
			expect(error).toMatchObject({ provider: 'musicbrainz' });
		}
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

describe('queueing', () => {
	it('shares one request between identical lookups in flight, and asks again once it settled', async () => {
		const { fetch, sent } = recordingFetch((url) =>
			url.includes('/url?') ? mbUrlLookup({ resource: URL_US, artistIds: [MBID_A] }) : mbArtist(),
		);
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

	it('lets a lookup wait as long as it takes when maxQueueMs is left out', async () => {
		const { fetch, sent } = recordingFetch(() => mbUrlLookup());
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		// Twenty lookups at 1.1 s apart: the last one waits about 21 s for its turn.
		const reads = Array.from({ length: 20 }, (_, n) =>
			settle(client.findArtistIdsByUrls([`https://music.apple.com/us/artist/${1000000001 + n}`])),
		);
		await vi.advanceTimersByTimeAsync(30_000);
		expect((await Promise.all(reads)).every((outcome) => outcome.ok)).toBe(true);
		expect(sent).toHaveLength(20);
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
