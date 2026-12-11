import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_RATE_MARGIN_MS,
	NetworkError,
	RateLimitError,
	TimeoutError,
	type FetchResponseLike,
} from '../../src/core/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse, heldFetch, tick } from '../core/helpers';
import {
	ACTION_URL,
	METRICS_URL,
	REST_URL,
	TEST_USER_AGENT,
	recordingFetch,
	burst,
	rejectionOf,
	settle,
} from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');
/** What the rate limiter adds to every spacing and window. */
const M = DEFAULT_RATE_MARGIN_MS;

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
	it('takes the second turn last, so that a turn taken before a long wait is not used at its end', async () => {
		// The first answer, a 429 at 50 s, pauses every limiter until 130 s. The third request
		// waits in the minute budget meanwhile. Taken before that wait, its second turn would be
		// a minute old when it is sent, and the fourth request could start in the same
		// millisecond: two requests inside one second at a budget of one.
		const recorded = recordingFetch(
			(_url, index) =>
				new Promise<FetchResponseLike>((resolve) => {
					if (index === 0) {
						setTimeout(
							() => resolve(fakeResponse({ status: 429, headers: { 'Retry-After': '80' } })),
							50_000,
						);
					} else resolve(fakeResponse({ body: {} }));
				}),
		);
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			timeoutMs: 100_000,
			throttle: { maxWaitMs: 200_000 },
			limits: { minIntervalMs: 0, requestsPerSecond: 1, requestsPerMinute: 2, restConcurrency: 10 },
		});
		const reads = [0, 1, 2, 3].map((n) => settle(client.getJson(`${REST_URL}${n}`)));
		await tick(400_000);
		await Promise.all(reads);
		const times = recorded.calls.map((call) => call.at - START).sort((a, b) => a - b);
		expect(times).toEqual([0, 1_000 + M, 130_000, 131_000 + M]);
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
