import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, DEFAULT_RATE_MARGIN_MS, RateLimitError } from '../../src/core/index';
import { createMusicBrainzClient } from '../../src/musicbrainz/index';
import {
	expectNoUnhandledRejection,
	expectPlatformTimers,
	fakeResponse,
	heldFetch,
	rejectionOf,
	outcomeNow,
	settle,
	type Outcome,
} from '../core/helpers';
import { MBID_A, MBID_B, MBID_C, TEST_USER_AGENT, mbArtist, recordingFetch } from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');
/** What the rate limiter adds to the spacing. */
const M = DEFAULT_RATE_MARGIN_MS;
const URL_US = 'https://music.apple.com/us/artist/1000000001';

beforeEach(() => {
	expectPlatformTimers();
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	// Spies on a driven timer go first: restored after the driven clock, they would put its
	// functions back on `globalThis`.
	vi.restoreAllMocks();
	vi.useRealTimers();
	expectPlatformTimers();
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
		// The tolerated wait is 10 s by default: a millisecond more is still refused.
		await vi.advanceTimersByTimeAsync(49_999);
		expect(await outcomeNow(client.getArtistUrlRelations(MBID_B))).toMatchObject({
			ok: false,
			error: { retryAfterMs: 10_001 },
		});
		expect(sent).toHaveLength(1);

		// Inside the tolerated wait: queued, and sent when the pause ends.
		await vi.advanceTimersByTimeAsync(1);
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
		const outcomes: Outcome<unknown>[] = [];
		for (const queued of [
			client.getArtistUrlRelations(MBID_B) as Promise<unknown>,
			client.findArtistIdsByUrls([URL_US]),
		]) {
			void settle(queued).then((outcome) => outcomes.push(outcome));
		}
		await vi.advanceTimersByTimeAsync(0);
		held.calls[0]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '90' } }));
		await vi.advanceTimersByTimeAsync(0);
		await first;
		// Rejected when the pause starts, not when their turn would have come.
		expect(outcomes).toHaveLength(2);
		for (const outcome of outcomes) {
			expect(outcome.ok).toBe(false);
			const error = (outcome as { error: unknown }).error;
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

		// Every wait fires a millisecond early. The spy wraps the DRIVEN timer; the file's
		// `afterEach` restores it before the driven clock.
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
});

describe('stall breaker', () => {
	it('refuses every lookup without a request for ten seconds after two in a row lost their connection', async () => {
		const { fetch, sent } = recordingFetch((_url, index) => {
			if (index < 2) throw new TypeError('connection reset');
			return mbArtist();
		});
		const client = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch });
		const first = settle(client.getArtistUrlRelations(MBID_A));
		const second = settle(client.getArtistUrlRelations(MBID_B));
		let thirdEndedAt = 0;
		const third = settle(client.getArtistUrlRelations(MBID_C)).then((outcome) => {
			thirdEndedAt = Date.now();
			return outcome;
		});
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await first).toMatchObject({ ok: false, error: { name: 'NetworkError' } });
		expect(await second).toMatchObject({ ok: false, error: { name: 'NetworkError' } });
		expect(await third).toMatchObject({ ok: false, error: { name: 'StalledError' } });
		expect(sent).toHaveLength(2);
		// Queued when the breaker opened: refused at that moment, not after its own spacing.
		expect(thirdEndedAt).toBe(sent[1]?.at);
		// Ten seconds from the second lost connection, the default cool-down.
		const opened = sent[1]?.at ?? 0;
		await vi.advanceTimersByTimeAsync(opened + 9_999 - Date.now());
		expect(await rejectionOf(client.getArtistUrlRelations(MBID_C))).toMatchObject({
			name: 'StalledError',
		});
		await vi.advanceTimersByTimeAsync(1);
		expect((await settle(client.getArtistUrlRelations(MBID_C))).ok).toBe(true);
		const off = createMusicBrainzClient({ userAgent: TEST_USER_AGENT, fetch, stallBreaker: false });
		expect((await settle(off.getArtistUrlRelations(MBID_A))).ok).toBe(true);
	});
});

describe('a logger of the caller that fails', () => {
	it('never replaces the rate-limit error of a declined request, thrown or rejected', async () => {
		await expectNoUnhandledRejection(async () => {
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
		});
	});
});
