import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RATE_MARGIN_MS, RateLimitError, type FetchResponseLike } from '../../src/core/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import {
	expectPlatformTimers,
	fakeResponse,
	heldFetch,
	rejectionOf,
	settle,
	tick,
	type FakeResponseInit,
	type Outcome,
} from '../core/helpers';
import { ACTION_URL, METRICS_URL, REST_URL, TEST_USER_AGENT, outcomeNow, recordingFetch } from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');

/** The rate-limit error of an outcome that must be a refusal. */
function refusalOf(outcome: Outcome<unknown> | undefined): RateLimitError {
	expect(outcome).toMatchObject({ ok: false, error: { name: 'RateLimitError' } });
	return (outcome as { error: RateLimitError }).error;
}
/** What the rate limiter adds to every spacing and window. */
const M = DEFAULT_RATE_MARGIN_MS;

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

describe('throttle answers', () => {
	it('delays every later request, on both lanes and at both priorities, by the Retry-After of a 429', async () => {
		const recorded = recordingFetch((_url, index) =>
			index === 0 ? { status: 429, headers: { 'Retry-After': '2' } } : { body: {} },
		);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		const throttled = rejectionOf(client.getJson(`${ACTION_URL}&n=0`));
		const queued = settle(client.getJson(`${ACTION_URL}&n=1`));
		await tick(0);
		const error = await throttled;
		expect(error).toBeInstanceOf(RateLimitError);
		expect((error as RateLimitError).retryAfterMs).toBe(2_000);

		const later = [
			settle(client.getJson(REST_URL, { priority: 'high' })),
			settle(client.getJson(`${REST_URL}2`)),
			settle(client.getJson(METRICS_URL, { priority: 'high' })),
		];
		await tick(1_999);
		expect(recorded.calls).toHaveLength(1);
		await tick(1_000);
		expect((await Promise.all([queued, ...later])).every((outcome) => outcome.ok)).toBe(true);
		expect(recorded.calls.slice(1).every((call) => call.at - START >= 2_000)).toBe(true);
	});

	it('honours a Retry-After given as an HTTP date', async () => {
		const recorded = recordingFetch((_url, index) =>
			index === 0
				? { status: 503, headers: { 'Retry-After': 'Tue, 01 Jan 2030 00:00:03 GMT' } }
				: { body: {} },
		);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		await rejectionOf(client.getJson(REST_URL));
		const next = settle(client.getJson(`${REST_URL}2`));
		await tick(2_999);
		expect(recorded.calls).toHaveLength(1);
		await tick(1);
		expect((await next).ok).toBe(true);
		expect((recorded.calls[1]?.at ?? 0) - START).toBe(3_000);
	});

	it('pauses 5 s without a Retry-After, 10 s on the next consecutive throttle, and starts over after an answer', async () => {
		const statuses = [429, 503, 200, 429, 200];
		const recorded = recordingFetch((_url, index) => ({ status: statuses[index] ?? 200, body: {} }));
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			slowRequest: false,
		});

		await rejectionOf(client.getJson(`${REST_URL}0`));

		const second = rejectionOf(client.getJson(`${REST_URL}1`));
		await tick(4_999);
		expect(recorded.calls).toHaveLength(1);
		await tick(1);
		await second;
		const secondAt = recorded.calls[1]?.at ?? 0;
		expect(secondAt - START).toBe(5_000);

		const third = settle(client.getJson(`${REST_URL}2`));
		await tick(9_999);
		expect(recorded.calls).toHaveLength(2);
		await tick(1);
		expect((await third).ok).toBe(true);
		expect((recorded.calls[2]?.at ?? 0) - secondAt).toBe(10_000);

		// The answered request reset the doubling: the next throttle pauses 5 s again.
		await tick(1_000);
		await rejectionOf(client.getJson(`${REST_URL}3`));
		const fourthAt = recorded.calls[3]?.at ?? 0;
		const fifth = settle(client.getJson(`${REST_URL}4`));
		await tick(4_999);
		expect(recorded.calls).toHaveLength(4);
		await tick(1);
		expect((await fifth).ok).toBe(true);
		expect((recorded.calls[4]?.at ?? 0) - fourthAt).toBe(5_000);
	});

	it('does not double the pause for throttle answers of one burst', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { minIntervalMs: 0, restConcurrency: 3 },
		});

		const burst = [1, 2, 3].map((n) => rejectionOf(client.getJson(`${REST_URL}${n}`)));
		await tick(0);
		for (const call of held.calls) call.respond(fakeResponse({ status: 429 }));
		await Promise.all(burst);

		void settle(client.getJson(`${REST_URL}4`));
		await tick(4_999);
		expect(held.calls).toHaveLength(3);
		await tick(1);
		expect(held.calls).toHaveLength(4);
	});

	it('rejects at once, without a request, when the pause is longer than the tolerated wait', async () => {
		const recorded = recordingFetch((_url, index) =>
			index === 0 ? { status: 429, headers: { 'Retry-After': '120' } } : { body: {} },
		);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		const first = rejectionOf(client.getJson(`${ACTION_URL}&n=0`));
		// Already queued behind the request that draws the throttle.
		const queued = rejectionOf(client.getJson(`${ACTION_URL}&n=1`));
		await tick(0);
		await first;
		expect(await queued).toBeInstanceOf(RateLimitError);

		const refused = refusalOf(await outcomeNow(client.getJson(REST_URL)));
		expect(refused).toBeInstanceOf(RateLimitError);
		expect(refused.retryAfterMs).toBe(120_000);
		expect(refused.message).toContain('en.wikipedia.org');
		expect(recorded.calls).toHaveLength(1);

		// Inside the tolerated wait the request queues again and is sent when the pause ends.
		await tick(111_000);
		const waiting = settle(client.getJson(REST_URL));
		await tick(8_999);
		expect(recorded.calls).toHaveLength(1);
		await tick(1);
		expect((await waiting).ok).toBe(true);
		expect((recorded.calls[1]?.at ?? 0) - START).toBe(120_000);
	});

	it('rejects a request that was waiting for its turn when a long pause starts', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });

		const first = rejectionOf(client.getJson(`${REST_URL}1`));
		// Holds a REST slot and waits for the lane's spacing.
		let spaced: Outcome<unknown> | undefined;
		void settle(client.getJson(`${REST_URL}2`)).then((outcome) => (spaced = outcome));
		await tick(0);
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '300' } }));
		await tick(0);
		await first;
		// Rejected when the pause starts, not when its turn would have come.
		expect(spaced).toMatchObject({ ok: false, error: { name: 'RateLimitError' } });
		await tick(1_000);
		expect(held.calls).toHaveLength(1);
	});
});

describe('a throttle answer and the requests already past the lane queue', () => {
	it('sends nothing inside the pause, also not the requests that hold a slot and wait for their spacing', async () => {
		const recorded = recordingFetch(
			(_url, index) =>
				new Promise<FetchResponseLike>((resolve) => {
					setTimeout(
						() =>
							resolve(
								index === 0
									? fakeResponse({ status: 429, headers: { 'Retry-After': '3' } })
									: fakeResponse({ body: {} }),
							),
						100,
					);
				}),
		);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		// Three of them take the REST slots at once; the second and third wait for the 250 ms
		// spacing when the first one's 429 arrives at 100 ms.
		const reads = [1, 2, 3, 4].map((n) => settle(client.getJson(`${REST_URL}${n}`)));
		await tick(30_000);
		const outcomes = await Promise.all(reads);

		expect(outcomes.map((outcome) => outcome.ok)).toEqual([false, true, true, true]);
		const times = recorded.calls.map((call) => call.at - START);
		expect(times).toHaveLength(4);
		expect(times.filter((at) => at > 100 && at < 3_100)).toEqual([]);
		expect(times[1]).toBe(3_100);
	});

	it('holds the waiters of the shared budgets through a short pause as well', async () => {
		const recorded = recordingFetch(
			(_url, index) =>
				new Promise<FetchResponseLike>((resolve) => {
					setTimeout(
						() =>
							resolve(
								index === 0
									? fakeResponse({ status: 503, headers: { 'Retry-After': '4' } })
									: fakeResponse({ body: {} }),
							),
						100,
					);
				}),
		);
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			// No lane spacing: the second request waits on the second budget alone.
			limits: { minIntervalMs: 0, requestsPerSecond: 1, restConcurrency: 5 },
		});

		const reads = [1, 2, 3].map((n) => settle(client.getJson(`${REST_URL}${n}`)));
		await tick(30_000);
		await Promise.all(reads);
		const times = recorded.calls.map((call) => call.at - START);
		expect(times.filter((at) => at > 100 && at < 4_100)).toEqual([]);
		expect(times).toEqual([0, 4_100, 5_100 + M]);
	});
});

describe('an absurd Retry-After', () => {
	it.each([
		['seconds', '99999999999'],
		['a number beyond any timer', '99999999999999999999'],
		['a date decades ahead', 'Fri, 01 Jan 2100 00:00:00 GMT'],
	])('closes the client for five minutes at most (%s)', async (_title, retryAfter) => {
		const recorded = recordingFetch((_url, index) =>
			index === 0 ? { status: 429, headers: { 'Retry-After': retryAfter } } : { body: {} },
		);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		const first = (await rejectionOf(client.getJson(REST_URL))) as RateLimitError;
		expect(first).toBeInstanceOf(RateLimitError);
		// The error reports what the server said; the pause is what is bounded.
		expect(first.retryAfterMs).toBeGreaterThan(300_000);

		// Longer than a caller should wait: refused at once, with what is left of the pause.
		const refused = refusalOf(await outcomeNow(client.getJson(`${REST_URL}2`)));
		expect(refused).toBeInstanceOf(RateLimitError);
		expect(refused.retryAfterMs).toBe(300_000);
		expect(recorded.calls).toHaveLength(1);

		await tick(289_999);
		expect(refusalOf(await outcomeNow(client.getJson(`${REST_URL}3`)))).toBeInstanceOf(RateLimitError);
		await tick(1);
		// Inside the tolerated wait now: queued and sent when the bounded pause ends.
		const waiting = settle(client.getJson(`${REST_URL}4`));
		await tick(9_999);
		expect(recorded.calls).toHaveLength(1);
		await tick(1);
		expect((await waiting).ok).toBe(true);
		expect((recorded.calls[1]?.at ?? 0) - START).toBe(300_000);
	});

	it('follows a configured bound, which also bounds the doubled back-off', async () => {
		const answers: FakeResponseInit[] = [
			{ status: 429, headers: { 'Retry-After': '3600' } },
			{ status: 429 },
		];
		const recorded = recordingFetch((_url, index) => answers[index] ?? { body: {} });
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			throttle: { maxPauseMs: 30_000, baseDelayMs: 100_000, maxDelayMs: 100_000 },
		});

		await rejectionOf(client.getJson(REST_URL));
		expect(refusalOf(await outcomeNow(client.getJson(REST_URL))).retryAfterMs).toBe(30_000);
		await tick(30_000);
		// The second throttle names no Retry-After: the back-off step, bounded the same way.
		await rejectionOf(client.getJson(REST_URL));
		expect(recorded.calls).toHaveLength(2);
		expect(refusalOf(await outcomeNow(client.getJson(REST_URL))).retryAfterMs).toBe(30_000);
		await tick(30_000);
		await client.getJson(REST_URL);
		expect(recorded.calls).toHaveLength(3);
	});

	it('does not stay closed when the system clock is set back during the pause', async () => {
		const recorded = recordingFetch((_url, index) =>
			index === 0 ? { status: 429, headers: { 'Retry-After': '120' } } : { body: {} },
		);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });
		await rejectionOf(client.getJson(REST_URL));

		vi.setSystemTime(START - 24 * 60 * 60 * 1000);
		const refused = refusalOf(await outcomeNow(client.getJson(REST_URL)));
		expect(refused.retryAfterMs).toBeLessThanOrEqual(300_000);
		await tick(300_000);
		await client.getJson(REST_URL);
		expect(recorded.calls).toHaveLength(2);
	});
});

describe('the end of a pause', () => {
	it('never refuses a request it let wait, when a timer fires a moment early', async () => {
		const recorded = recordingFetch((_url, index) =>
			index === 0 ? { status: 429, headers: { 'Retry-After': '1' } } : { body: {} },
		);
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			throttle: { maxWaitMs: 100 },
		});
		await rejectionOf(client.getJson(ACTION_URL));
		await tick(915);

		// Platform timers may fire a millisecond before their time; every wait here does. The spy
		// wraps the DRIVEN timer; the file's `afterEach` restores it before the driven clock.
		const drivenSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: () => void, ms?: number) =>
			drivenSetTimeout(handler, Math.max(0, (ms ?? 0) - 1)),
		);
		// 85 ms of the pause are left: inside the tolerated wait, so the request is let in.
		const waited = settle(client.getJson(`${ACTION_URL}&n=2`));
		await tick(1_000);
		expect(await waited).toEqual({ ok: true, value: {} });
		expect((recorded.calls[1]?.at ?? 0) - START).toBeGreaterThanOrEqual(1_000);
	});
});

describe('throttle: the pause after a throttle answer that names no Retry-After', () => {
	it('starts at throttle.baseDelayMs and doubles up to throttle.maxDelayMs', async () => {
		const recorded = recordingFetch((_url, index) => (index < 2 ? { status: 503 } : { body: {} }));
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			slowRequest: false,
			limits: { minIntervalMs: 0, requestsPerSecond: 1_000 },
			throttle: { baseDelayMs: 2_000, maxDelayMs: 3_000 },
		});
		await rejectionOf(client.getJson(REST_URL));
		const second = settle(client.getJson(REST_URL));
		await tick(1_999);
		expect(recorded.calls).toHaveLength(1);
		await tick(1);
		expect(recorded.calls).toHaveLength(2);
		expect((await second).ok).toBe(false);
		// The second consecutive throttle: 4 s doubled, cut to the 3 s ceiling.
		const third = settle(client.getJson(REST_URL));
		await tick(2_999);
		expect(recorded.calls).toHaveLength(2);
		await tick(1);
		expect(recorded.calls).toHaveLength(3);
		expect((await third).ok).toBe(true);
	});
});

describe('the pause in force', () => {
	it('is not shortened by a later answer of the burst with a shorter Retry-After', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { minIntervalMs: 0, restConcurrency: 3 },
		});
		const burst = [1, 2].map((n) => rejectionOf(client.getJson(`${REST_URL}${n}`)));
		await tick(0);
		expect(held.calls).toHaveLength(2);
		held.calls[0]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '30' } }));
		await tick(0);
		held.calls[1]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '1' } }));
		await Promise.all(burst);

		let next: Outcome<unknown> | undefined;
		void settle(client.getJson(`${REST_URL}3`)).then((outcome) => (next = outcome));
		await tick(0);
		expect(next).toMatchObject({ ok: false, error: { name: 'RateLimitError', retryAfterMs: 30_000 } });
		expect(held.calls).toHaveLength(2);
	});

	it('refuses a request before it queues behind a busy lane, not when its turn comes', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });
		// The one Action slot stays taken by a request nobody answers.
		const running = settle(client.getJson(`${ACTION_URL}&n=running`));
		const throttled = rejectionOf(client.getJson(REST_URL));
		await tick(0);
		expect(held.calls).toHaveLength(2);
		held.calls[1]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '120' } }));
		await throttled;

		let late: Outcome<unknown> | undefined;
		void settle(client.getJson(`${ACTION_URL}&n=late`)).then((outcome) => (late = outcome));
		await tick(0);
		expect(late).toMatchObject({ ok: false, error: { name: 'RateLimitError', retryAfterMs: 120_000 } });
		held.calls[0]?.respond(fakeResponse({ body: {} }));
		expect((await running).ok).toBe(true);
		expect(held.calls).toHaveLength(2);
	});

	it('refuses a queued request as soon as it holds its slot, not after the lane pause that follows', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			// No lane spacing: a slow request then pauses the lane's way to the wire itself.
			limits: { minIntervalMs: 0 },
		});
		const running = settle(client.getJson(`${ACTION_URL}&n=running`));
		let queued: Outcome<unknown> | undefined;
		void settle(client.getJson(`${ACTION_URL}&n=queued`)).then((outcome) => (queued = outcome));
		const throttled = rejectionOf(client.getJson(REST_URL));
		await tick(0);
		held.calls[1]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '120' } }));
		await throttled;
		expect(queued).toBeUndefined();

		// The running request answers slowly: the Action lane is paused for 5 s, and its slot
		// goes to the queued request, which the pause in force refuses at once.
		await tick(1_500);
		held.calls[0]?.respond(fakeResponse({ body: {} }));
		await tick(0);
		expect((await running).ok).toBe(true);
		expect(queued).toMatchObject({ ok: false, error: { name: 'RateLimitError' } });
		expect(held.calls).toHaveLength(2);
	});

	it('backs off 5, 10, 20 and 40 s by default and then holds at one minute', async () => {
		const recorded = recordingFetch((_url, index) => (index < 5 ? { status: 429 } : { body: {} }));
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			slowRequest: false,
		});
		await rejectionOf(client.getJson(`${REST_URL}0`));
		// Inside the tolerated wait of 10 s: the next request waits for the pause.
		for (const pauseMs of [5_000, 10_000]) {
			const next = rejectionOf(client.getJson(`${REST_URL}${pauseMs}`));
			await tick(pauseMs);
			await next;
			const [before, after] = recorded.calls.slice(-2).map((call) => call.at);
			expect((after ?? 0) - (before ?? 0)).toBe(pauseMs);
		}
		// Beyond it: refused at once with the whole pause.
		for (const pauseMs of [20_000, 40_000, 60_000]) {
			const refused = refusalOf(await outcomeNow(client.getJson(`${REST_URL}refused`)));
			expect(refused.retryAfterMs).toBe(pauseMs);
			await tick(pauseMs);
			await settle(client.getJson(`${REST_URL}${pauseMs}`));
		}
		expect(recorded.calls).toHaveLength(6);
	});
});
