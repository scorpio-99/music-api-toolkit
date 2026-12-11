import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_RATE_MARGIN_MS,
	NetworkError,
	RateLimitError,
	TimeoutError,
	type FetchResponseLike,
} from '../../src/core/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse, heldFetch, type FakeResponseInit } from '../core/helpers';
import {
	ACTION_URL,
	METRICS_URL,
	REST_URL,
	TEST_USER_AGENT,
	recordingFetch,
	rejectionOf,
	settle,
} from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');
/** What the rate limiter adds to every spacing and window. */
const M = DEFAULT_RATE_MARGIN_MS;

async function tick(ms = 0): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('lanes', () => {
	it('runs the Action lane one request at a time and the REST lane two at a time', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			slowRequest: false,
		});

		// Two by default: the metrics lane's one is counted against the same REST limit of 3.
		const rest = [1, 2, 3, 4].map((n) => settle(client.getJson(`${REST_URL}${n}`)));
		await tick(5_000);
		expect(held.calls.map((call) => call.url)).toEqual([`${REST_URL}1`, `${REST_URL}2`]);

		// The REST burst holds every REST slot; the Action lane is another lane.
		const actions = [1, 2, 3].map((n) => settle(client.getJson(`${ACTION_URL}&n=${n}`)));
		await tick(0);
		expect(held.calls.map((call) => call.url)).toContain(`${ACTION_URL}&n=1`);
		await tick(5_000);
		expect(held.calls.filter((call) => call.url.startsWith(ACTION_URL))).toHaveLength(1);

		held.calls[2]?.respond(fakeResponse({ body: {} }));
		await tick(0);
		expect(held.calls.filter((call) => call.url.startsWith(ACTION_URL))).toHaveLength(2);

		for (let index = 0; index < 7; index++) {
			held.calls[index]?.respond(fakeResponse({ body: {} }));
			await tick(1_000);
		}
		expect((await Promise.all([...rest, ...actions])).every((outcome) => outcome.ok)).toBe(true);
		expect(held.calls).toHaveLength(7);
	});

	it('runs the REST lane three at a time when configured so', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { restConcurrency: 3 },
		});
		const rest = [1, 2, 3, 4].map((n) => settle(client.getJson(`${REST_URL}${n}`)));
		await tick(5_000);
		expect(held.calls).toHaveLength(3);
		for (let index = 0; index < 4; index++) {
			held.calls[index]?.respond(fakeResponse({ body: {} }));
			await tick(1_000);
		}
		expect((await Promise.all(rest)).every((outcome) => outcome.ok)).toBe(true);
	});

	it('counts the Action lane across hosts', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });

		void settle(client.action('www.wikidata.org', { action: 'query' }));
		void settle(client.action('en.wikipedia.org', { action: 'query' }));
		void settle(client.action('de.wikipedia.org', { action: 'query' }));
		await tick(5_000);
		expect(held.calls).toHaveLength(1);
	});

	it('keeps metrics requests strictly serial, apart from the REST lane', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: held.fetch });

		const first = settle(client.getJson(`${METRICS_URL}?n=1`));
		void settle(client.getJson(`${METRICS_URL}?n=2`));
		void settle(client.getJson(REST_URL));
		await tick(5_000);
		expect(held.calls.map((call) => call.url)).toEqual([`${METRICS_URL}?n=1`, REST_URL]);

		held.calls[0]?.respond(fakeResponse({ body: {} }));
		await tick(0);
		expect((await first).ok).toBe(true);
		expect(held.calls.map((call) => call.url)).toContain(`${METRICS_URL}?n=2`);
	});

	it('serves a queued high request before earlier normal ones, first come first served within a priority', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { minIntervalMs: 0, requestsPerSecond: 100 },
		});

		void settle(client.getJson(`${ACTION_URL}&n=running`));
		await tick(0);
		void settle(client.getJson(`${ACTION_URL}&n=normal-1`));
		void settle(client.getJson(`${ACTION_URL}&n=normal-2`, { priority: 'normal' }));
		void settle(client.getJson(`${ACTION_URL}&n=high-1`, { priority: 'high' }));
		void settle(client.getJson(`${ACTION_URL}&n=high-2`, { priority: 'high' }));

		for (let index = 0; index < 5; index++) {
			await tick(0);
			held.calls[index]?.respond(fakeResponse({ body: {} }));
		}
		await tick(0);
		expect(held.calls.map((call) => call.url.split('&n=')[1])).toEqual([
			'running',
			'high-1',
			'high-2',
			'normal-1',
			'normal-2',
		]);
	});
});

describe('priorities', () => {
	it('serves high before normal before low, whatever the order they were queued in', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { minIntervalMs: 0, requestsPerSecond: 100 },
			slowRequest: false,
		});

		void settle(client.getJson(`${ACTION_URL}&n=running`));
		await tick(0);
		void settle(client.getJson(`${ACTION_URL}&n=low-1`, { priority: 'low' }));
		void settle(client.getJson(`${ACTION_URL}&n=normal-1`));
		void settle(client.getJson(`${ACTION_URL}&n=low-2`, { priority: 'low' }));
		void settle(client.getJson(`${ACTION_URL}&n=high-1`, { priority: 'high' }));

		for (let index = 0; index < 5; index++) {
			await tick(0);
			held.calls[index]?.respond(fakeResponse({ body: {} }));
		}
		await tick(0);
		expect(held.calls.map((call) => call.url.split('&n=')[1])).toEqual([
			'running',
			'high-1',
			'normal-1',
			'low-1',
			'low-2',
		]);
	});

	it('hands the turns of the shared second budget out by priority as well', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			limits: { minIntervalMs: 0, requestsPerSecond: 1, restConcurrency: 10 },
		});

		// Every request holds a REST slot at once; only the budget orders them.
		const reads = [
			client.getJson(`${REST_URL}?n=first`),
			client.getJson(`${REST_URL}?n=low`, { priority: 'low' }),
			client.getJson(`${REST_URL}?n=normal`),
			client.getJson(`${REST_URL}?n=high`, { priority: 'high' }),
		];
		await tick(4_000);
		await Promise.all(reads);
		expect(recorded.calls.map((call) => call.url.split('?n=')[1])).toEqual([
			'first',
			'high',
			'normal',
			'low',
		]);
	});
});

/** The most requests started inside any window of `windowMs`, both ends included. */
function mostInWindow(times: number[], windowMs: number): number {
	const sorted = [...times].sort((a, b) => a - b);
	let most = 0;
	for (let first = 0; first < sorted.length; first++) {
		let count = 0;
		for (
			let index = first;
			index < sorted.length && (sorted[index] ?? 0) - (sorted[first] ?? 0) <= windowMs;
			index++
		) {
			count++;
		}
		most = Math.max(most, count);
	}
	return most;
}

describe('the second budget', () => {
	function burst(client: ReturnType<typeof createWikimediaClient>, perLane: number): Promise<unknown>[] {
		const reads: Promise<unknown>[] = [];
		for (let n = 0; n < perLane; n++) {
			reads.push(client.getJson(`${ACTION_URL}&n=${n}`));
			reads.push(client.getJson(`${REST_URL}${n}`));
			reads.push(client.getJson(`${METRICS_URL}?n=${n}`));
		}
		return reads;
	}

	it('starts at most 4 requests in any second with all three lanes busy, in the default configuration', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		const reads = burst(client, 20);
		await tick(60_000);
		await Promise.all(reads);

		const times = recorded.calls.map((call) => call.at - START);
		expect(times).toHaveLength(60);
		expect(mostInWindow(times, 1_000)).toBe(4);
		// Stated the other way round: the fifth request after any request is MORE than a full
		// second later.
		const sorted = [...times].sort((a, b) => a - b);
		for (let index = 0; index + 4 < sorted.length; index++) {
			expect((sorted[index + 4] ?? 0) - (sorted[index] ?? 0)).toBeGreaterThanOrEqual(1_000 + M);
		}
		// The budget is used, not undercut: 60 requests at 4 a second.
		expect(sorted[59]).toBeGreaterThanOrEqual(14_000);
		expect(sorted[59]).toBeLessThan(16_000);
		// No lane is starved by the others.
		for (const marker of ['/w/api.php', '/page/summary/', '/metrics/']) {
			const first = recorded.calls.findIndex((call) => call.url.includes(marker));
			expect(first).toBeGreaterThanOrEqual(0);
			expect(first).toBeLessThan(4);
		}
	});

	it('holds with the lane spacing switched off: the spacing is not what bounds the client', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			limits: { minIntervalMs: 0, restConcurrency: 50 },
		});

		const reads = burst(client, 20);
		await tick(0);
		expect(recorded.calls).toHaveLength(4);
		// Exactly a second later a fifth request would share a one-second span with the four.
		await tick(1_000);
		expect(recorded.calls).toHaveLength(4);
		await tick(M - 1);
		expect(recorded.calls).toHaveLength(4);
		await tick(1);
		expect(recorded.calls).toHaveLength(8);
		await tick(60_000);
		await Promise.all(reads);
		expect(
			mostInWindow(
				recorded.calls.map((call) => call.at),
				1_000,
			),
		).toBe(4);
	});

	it('follows a configured figure', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			limits: { requestsPerSecond: 2 },
		});

		const reads = burst(client, 4);
		await tick(60_000);
		await Promise.all(reads);
		const times = recorded.calls.map((call) => call.at);
		expect(times).toHaveLength(12);
		expect(mostInWindow(times, 1_000)).toBe(2);
	});

	it('counts a request when it starts, not when it began to wait for the minute budget', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			limits: { minIntervalMs: 0, requestsPerSecond: 2, requestsPerMinute: 2, restConcurrency: 10 },
		});

		const reads = Array.from({ length: 6 }, (_, n) => client.getJson(`${REST_URL}${n}`));
		await tick(200_000);
		await Promise.all(reads);
		const times = recorded.calls.map((call) => call.at - START);
		const minute = 60_000 + M;
		expect(times).toEqual([0, 0, minute, minute, 2 * minute, 2 * minute]);
	});
});

describe('pacing', () => {
	it('spaces the requests of a lane 250 ms apart, start to start', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		const reads = [1, 2, 3].map((n) => client.getJson(`${REST_URL}${n}`));
		await tick(0);
		expect(recorded.calls).toHaveLength(1);
		await tick(249 + M);
		expect(recorded.calls).toHaveLength(1);
		await tick(1);
		expect(recorded.calls).toHaveLength(2);
		await tick(250 + M);
		await Promise.all(reads);
		expect(recorded.calls.map((call) => call.at - START)).toEqual([0, 250 + M, 2 * (250 + M)]);
	});

	it('makes the 181st request inside a minute wait for the window', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			limits: { minIntervalMs: 0, requestsPerSecond: 1_000, restConcurrency: 50 },
		});

		const reads = Array.from({ length: 181 }, (_, n) => client.getJson(`${REST_URL}${n}`));
		await tick(0);
		expect(recorded.calls).toHaveLength(180);
		await tick(59_999 + M);
		expect(recorded.calls).toHaveLength(180);
		await tick(1);
		await Promise.all(reads);
		expect(recorded.calls).toHaveLength(181);
		expect((recorded.calls[180]?.at ?? 0) - START).toBe(60_000 + M);
	});

	it('counts every lane against the one minute budget', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			limits: { minIntervalMs: 0, requestsPerMinute: 2 },
		});

		const reads = [client.getJson(ACTION_URL), client.getJson(REST_URL), client.getJson(METRICS_URL)];
		await tick(0);
		expect(recorded.calls).toHaveLength(2);
		await tick(60_000 + M);
		await Promise.all(reads);
		expect(recorded.calls).toHaveLength(3);
	});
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

		const refused = await rejectionOf(client.getJson(REST_URL));
		expect(refused).toBeInstanceOf(RateLimitError);
		expect((refused as RateLimitError).retryAfterMs).toBe(120_000);
		expect((refused as RateLimitError).message).toContain('en.wikipedia.org');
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
		const spaced = rejectionOf(client.getJson(`${REST_URL}2`));
		await tick(0);
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '300' } }));
		await tick(0);
		await first;
		expect(await spaced).toBeInstanceOf(RateLimitError);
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
		const refused = (await rejectionOf(client.getJson(`${REST_URL}2`))) as RateLimitError;
		expect(refused).toBeInstanceOf(RateLimitError);
		expect(refused.retryAfterMs).toBe(300_000);
		expect(recorded.calls).toHaveLength(1);

		await tick(289_999);
		expect(await rejectionOf(client.getJson(`${REST_URL}3`))).toBeInstanceOf(RateLimitError);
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
		expect(((await rejectionOf(client.getJson(REST_URL))) as RateLimitError).retryAfterMs).toBe(30_000);
		await tick(30_000);
		// The second throttle names no Retry-After: the back-off step, bounded the same way.
		await rejectionOf(client.getJson(REST_URL));
		expect(recorded.calls).toHaveLength(2);
		expect(((await rejectionOf(client.getJson(REST_URL))) as RateLimitError).retryAfterMs).toBe(30_000);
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
		const refused = (await rejectionOf(client.getJson(REST_URL))) as RateLimitError;
		expect(refused.retryAfterMs).toBeLessThanOrEqual(300_000);
		await tick(300_000);
		await client.getJson(REST_URL);
		expect(recorded.calls).toHaveLength(2);
	});
});

describe('the end of a pause', () => {
	it('never refuses a request it let wait, when a timer fires a moment early', async () => {
		const recorded = recordingFetch((_url, index) =>
			index === 0 ? { status: 429, headers: { 'Retry-After': '0.3' } } : { body: {} },
		);
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			throttle: { maxWaitMs: 100 },
		});
		await rejectionOf(client.getJson(ACTION_URL));
		await tick(215);

		// Platform timers may fire a millisecond before their time; every wait here does.
		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: () => void, ms?: number) =>
			realSetTimeout(handler, Math.max(0, (ms ?? 0) - 1)),
		);

		// 85 ms of the pause are left: inside the tolerated wait, so the request is let in.
		const waited = settle(client.getJson(`${ACTION_URL}&n=2`));
		await tick(1_000);
		expect(await waited).toEqual({ ok: true, value: {} });
		expect((recorded.calls[1]?.at ?? 0) - START).toBeGreaterThanOrEqual(300);
	});
});

describe('slow requests', () => {
	function slowFetch(delayMs: number) {
		return recordingFetch(
			() =>
				new Promise<FetchResponseLike>((resolve) => {
					setTimeout(() => resolve(fakeResponse({ body: {} })), delayMs);
				}),
		);
	}

	it('pauses the Action lane 5 s after a request answered in more than 1 s', async () => {
		const recorded = slowFetch(1_500);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		const first = settle(client.getJson(`${ACTION_URL}&n=1`));
		await tick(1_500);
		expect((await first).ok).toBe(true);

		const second = settle(client.getJson(`${ACTION_URL}&n=2`));
		const rest = settle(client.getJson(REST_URL));
		await tick(0);
		// The REST lane is not part of the rule.
		expect(recorded.calls.map((call) => call.url)).toEqual([`${ACTION_URL}&n=1`, REST_URL]);
		await tick(4_999);
		expect(recorded.calls).toHaveLength(2);
		await tick(1);
		expect(recorded.calls).toHaveLength(3);
		expect((recorded.calls[2]?.at ?? 0) - START).toBe(6_500);
		await tick(2_000);
		expect((await second).ok && (await rest).ok).toBe(true);
	});

	it('pauses the Action lane after a request that timed out: the slowest kind', async () => {
		const sent: number[] = [];
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: () =>
				new Promise<FetchResponseLike>((resolve) => {
					sent.push(Date.now() - START);
					// The first request never answers.
					if (sent.length > 1) resolve(fakeResponse({ body: {} }));
				}),
		});

		const hanging = rejectionOf(client.getJson(`${ACTION_URL}&n=1`));
		const next = settle(client.getJson(`${ACTION_URL}&n=2`));
		await tick(15_000);
		expect(await hanging).toBeInstanceOf(TimeoutError);
		await tick(4_999);
		expect(sent).toEqual([0]);
		await tick(1);
		expect((await next).ok).toBe(true);
		expect(sent).toEqual([0, 20_000]);
	});

	it('pauses the Action lane after a connection that failed late, and not after one that failed at once', async () => {
		const sent: number[] = [];
		const delays = [1_500, 0, 0];
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			// Two lost connections in a row would open the stall breaker; this is the slow rule.
			stallBreaker: false,
			fetch: () =>
				new Promise<FetchResponseLike>((resolve, reject) => {
					const index = sent.length;
					sent.push(Date.now() - START);
					if (index === 2) resolve(fakeResponse({ body: {} }));
					else setTimeout(() => reject(new Error('connection reset')), delays[index]);
				}),
			limits: { minIntervalMs: 0 },
		});

		const late = rejectionOf(client.getJson(`${ACTION_URL}&n=1`));
		const atOnce = rejectionOf(client.getJson(`${ACTION_URL}&n=2`));
		const last = settle(client.getJson(`${ACTION_URL}&n=3`));
		await tick(1_500);
		expect(await late).toBeInstanceOf(NetworkError);
		await tick(4_999);
		expect(sent).toEqual([0]);
		await tick(1);
		expect(sent).toEqual([0, 6_500]);
		await tick(100);
		expect(await atOnce).toBeInstanceOf(NetworkError);
		// The second failure took no time: no pause before the third request.
		expect((await last).ok).toBe(true);
		expect(sent).toHaveLength(3);
		expect((sent[2] ?? 0) - 6_500).toBeLessThan(100);
	});

	it('leaves a request answered within the threshold alone', async () => {
		const recorded = slowFetch(1_000);
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });

		void settle(client.getJson(`${ACTION_URL}&n=1`));
		await tick(1_000);
		void settle(client.getJson(`${ACTION_URL}&n=2`));
		await tick(0);
		expect(recorded.calls).toHaveLength(2);
	});

	it('follows a configured threshold and pause, and `false` removes the rule', async () => {
		const tuned = slowFetch(300);
		const tunedClient = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: tuned.fetch,
			slowRequest: { thresholdMs: 200, pauseMs: 1_000 },
		});
		void settle(tunedClient.getJson(`${ACTION_URL}&n=1`));
		await tick(300);
		void settle(tunedClient.getJson(`${ACTION_URL}&n=2`));
		await tick(999);
		expect(tuned.calls).toHaveLength(1);
		await tick(1);
		expect(tuned.calls).toHaveLength(2);

		const off = slowFetch(1_500);
		const offClient = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: off.fetch,
			slowRequest: false,
		});
		void settle(offClient.getJson(`${ACTION_URL}&n=1`));
		await tick(1_500);
		void settle(offClient.getJson(`${ACTION_URL}&n=2`));
		await tick(0);
		expect(off.calls).toHaveLength(2);
	});
});

describe('slots', () => {
	it('releases the slot when fetch rejects, when the body read rejects and on a timeout', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			limits: { minIntervalMs: 0 },
			slowRequest: false,
			stallBreaker: false,
		});

		const failedFetch = rejectionOf(client.getJson(`${ACTION_URL}&n=1`));
		const brokenBody = rejectionOf(client.getJson(`${ACTION_URL}&n=2`));
		const timedOut = rejectionOf(client.getJson(`${ACTION_URL}&n=3`));
		const last = settle(client.getJson(`${ACTION_URL}&n=4`));

		await tick(0);
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.fail(new Error('connection reset'));
		await failedFetch;

		await tick(0);
		expect(held.calls).toHaveLength(2);
		held.calls[1]?.respond({
			...fakeResponse({ body: {} }),
			text: () => Promise.reject(new Error('stream closed')),
		});
		await brokenBody;

		await tick(0);
		expect(held.calls).toHaveLength(3);
		await tick(14_999);
		expect(held.calls).toHaveLength(3);
		await tick(1);
		const timeout = await timedOut;
		expect(timeout).toBeInstanceOf(TimeoutError);
		expect((timeout as TimeoutError).message).toContain('www.wikidata.org');

		await tick(0);
		expect(held.calls).toHaveLength(4);
		held.calls[3]?.respond(fakeResponse({ body: { fine: true } }));
		expect(await last).toEqual({ ok: true, value: { fine: true } });
	});

	it('keeps the state of two clients apart', async () => {
		const heldA = heldFetch();
		const clientA = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: heldA.fetch });
		const recordedB = recordingFetch();
		const clientB = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recordedB.fetch });

		const pending = rejectionOf(clientA.getJson(ACTION_URL));
		await tick(0);
		// A's Action slot is taken; B has its own.
		const fromB = settle(clientB.getJson(ACTION_URL));
		await tick(0);
		expect((await fromB).ok).toBe(true);

		heldA.calls[0]?.respond(fakeResponse({ status: 429, headers: { 'Retry-After': '300' } }));
		await pending;
		expect(await rejectionOf(clientA.getJson(REST_URL))).toBeInstanceOf(RateLimitError);
		// A's pause is not B's.
		const again = settle(clientB.getJson(REST_URL));
		await tick(0);
		expect((await again).ok).toBe(true);
		expect(recordedB.calls).toHaveLength(2);
	});
});
