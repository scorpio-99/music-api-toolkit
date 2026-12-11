import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	NetworkError,
	StalledError,
	TimeoutError,
	createQueueTicket,
	type QueueTicket,
} from '../../src/core/index';
import { createWikimediaClient } from '../../src/wikimedia/index';
import { fakeResponse, heldFetch, tick } from '../core/helpers';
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

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

function laneOf(url: string): 'action' | 'metrics' | 'rest' {
	if (url.includes('/w/api.php')) return 'action';
	return url.includes('/metrics/') ? 'metrics' : 'rest';
}

describe('lane spacing while the shared budgets bind', () => {
	it('keeps every lane minIntervalMs apart, start to start, also when a budget held a request back', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });
		const reads: Promise<unknown>[] = [];
		for (let n = 0; n < 14; n++) {
			reads.push(client.getJson(`${REST_URL}${n}`));
			reads.push(client.getJson(`${ACTION_URL}&n=${n}`));
			reads.push(client.getJson(`${METRICS_URL}?n=${n}`));
		}
		await tick(60_000);
		await Promise.all(reads);
		const starts = { action: [] as number[], metrics: [] as number[], rest: [] as number[] };
		for (const call of recorded.calls) starts[laneOf(call.url)].push(call.at);
		for (const list of Object.values(starts)) {
			expect(list).toHaveLength(14);
			const gaps = list.slice(1).map((at, index) => at - (list[index] ?? 0));
			// Measured from the send: a turn of the second budget that came late does not let the
			// next request of the lane follow it closer than the spacing.
			expect(Math.min(...gaps)).toBeGreaterThanOrEqual(250);
		}
	});
});

describe('a pause that grows while a request waits it out', () => {
	it('sends nothing inside the longer pause, with every limiter switched off', async () => {
		const recorded = recordingFetch(async (url) => {
			if (url.endsWith('/first')) return fakeResponse({ status: 429 });
			if (url.endsWith('/slow')) {
				await new Promise<void>((resolve) => setTimeout(resolve, 120));
				return fakeResponse({ status: 429, headers: { 'Retry-After': '10' } });
			}
			return fakeResponse({ body: {} });
		});
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			throttle: { maxWaitMs: 20_000 },
			limits: {
				minIntervalMs: 0,
				requestsPerSecond: false,
				requestsPerMinute: false,
				restConcurrency: 3,
			},
		});
		const base = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
		const slow = settle(client.getJson(`${base}slow`));
		const first = settle(client.getJson(`${base}first`));
		await tick(30);
		// Waits out the 5 s pause of the first answer; the slow one extends it to 10 120 ms.
		const later = settle(client.getJson(`${base}later`));
		await tick(30_000);
		await Promise.all([slow, first]);
		expect((await later).ok).toBe(true);
		const sent = recorded.calls.find((call) => call.url.endsWith('/later'));
		expect((sent?.at ?? 0) - START).toBeGreaterThanOrEqual(10_120);
	});
});

describe('call order (tickets)', () => {
	it('lets a call that makes several requests one after the other finish without waiting behind every other call', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recorded.fetch });
		const finished: number[] = [];
		async function threeReads(call: number, ticket: QueueTicket | undefined): Promise<void> {
			for (let step = 0; step < 3; step++) {
				await client.action(
					'www.wikidata.org',
					{ action: 'query', call: String(call), step: String(step) },
					{ ticket },
				);
			}
			finished[call] = Date.now() - START;
		}
		const ticketed = Array.from({ length: 20 }, (_, call) => threeReads(call, createQueueTicket()));
		await tick(120_000);
		await Promise.all(ticketed);
		// Three requests at the lane's one-per-250 ms (plus margin): the first call is done
		// within its own three turns, not after the twenty first requests of every call.
		expect(finished[0]).toBeLessThan(1_000);
		for (let call = 1; call < 20; call++) expect(finished[call]).toBeGreaterThan(finished[call - 1] ?? 0);

		const plain = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recordingFetch().fetch });
		const plainFinished: number[] = [];
		const begin = Date.now();
		const loose = Array.from({ length: 20 }, async (_, call) => {
			for (let step = 0; step < 3; step++) {
				await plain.action('www.wikidata.org', {
					action: 'query',
					call: String(call),
					step: String(step),
				});
			}
			plainFinished[call] = Date.now() - begin;
		});
		await tick(120_000);
		await Promise.all(loose);
		// Without tickets every follow-up goes to the back: the first call waits for 40 turns.
		expect(plainFinished[0]).toBeGreaterThan(10_000);
	});

	it('refuses a ticket that is not one, and a maxQueueMs that is no bound', async () => {
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recordingFetch().fetch });
		expect(await rejectionOf(client.getJson(REST_URL, { ticket: {} as QueueTicket }))).toBeInstanceOf(
			TypeError,
		);
		for (const maxQueueMs of [0, -1, Number.NaN, '5', null, true]) {
			expect(
				await rejectionOf(client.getJson(REST_URL, { maxQueueMs: maxQueueMs as never })),
			).toBeInstanceOf(RangeError);
		}
		expect(() =>
			createWikimediaClient({
				userAgent: TEST_USER_AGENT,
				fetch: recordingFetch().fetch,
				maxQueueMs: 0,
			}),
		).toThrow('`maxQueueMs`');
	});
});

describe('queue bound', () => {
	it('rejects a request that was not sent within maxQueueMs with a queued TimeoutError, sending nothing', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			slowRequest: false,
			maxQueueMs: 2_000,
		});
		const first = settle(client.getJson(`${ACTION_URL}&n=1`));
		const second = rejectionOf(client.getJson(`${ACTION_URL}&n=2`));
		const unbounded = settle(client.getJson(`${ACTION_URL}&n=3`, { maxQueueMs: false }));
		await tick(2_000);
		const error = await second;
		expect(error).toBeInstanceOf(TimeoutError);
		expect(error).toMatchObject({ queued: true, timeoutMs: 2_000 });
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ body: {} }));
		await tick(1_000);
		expect(held.calls.map((call) => call.url)).toEqual([`${ACTION_URL}&n=1`, `${ACTION_URL}&n=3`]);
		held.calls[1]?.respond(fakeResponse({ body: {} }));
		expect((await first).ok).toBe(true);
		expect((await unbounded).ok).toBe(true);
	});

	it('lets a request wait as long as it takes when maxQueueMs is left out', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			slowRequest: false,
			timeoutMs: 7_200_000,
		});
		const first = settle(client.getJson(`${ACTION_URL}&n=1`));
		const second = settle(client.getJson(`${ACTION_URL}&n=2`));
		await tick(3_600_000);
		expect(held.calls).toHaveLength(1);
		held.calls[0]?.respond(fakeResponse({ body: {} }));
		await tick(1_000);
		expect(held.calls).toHaveLength(2);
		held.calls[1]?.respond(fakeResponse({ body: {} }));
		expect((await first).ok && (await second).ok).toBe(true);
	});

	it('the request budget starts when the request is sent: queue time is not part of timeoutMs', async () => {
		const held = heldFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: held.fetch,
			slowRequest: false,
			timeoutMs: 3_000,
		});
		const first = settle(client.getJson(`${ACTION_URL}&n=1`));
		const second = settle(client.getJson(`${ACTION_URL}&n=2`));
		await tick(2_500);
		held.calls[0]?.respond(fakeResponse({ body: {} }));
		await tick(500);
		expect(held.calls).toHaveLength(2);
		// 3 000 ms after the second was asked for, but only 500 ms after it was sent.
		expect(held.calls[1]?.init?.signal?.aborted).toBe(false);
		held.calls[1]?.respond(fakeResponse({ body: {} }));
		expect((await first).ok && (await second).ok).toBe(true);
	});
});

describe('stall breaker', () => {
	it('refuses the requests of a lane without sending once two in a row lost their connection, and lets the other lanes through', async () => {
		const recorded = recordingFetch((url) => {
			if (url.includes('/w/api.php')) throw new TypeError('connection reset');
			return { body: {} };
		});
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			slowRequest: false,
		});
		expect(await rejectionOf(client.getJson(`${ACTION_URL}&n=1`))).toBeInstanceOf(NetworkError);
		await tick(1_000);
		expect(await rejectionOf(client.getJson(`${ACTION_URL}&n=2`))).toBeInstanceOf(NetworkError);
		const refused = await rejectionOf(client.getJson(`${ACTION_URL}&n=3`));
		expect(refused).toBeInstanceOf(StalledError);
		// The default cool-down: 10 s from the second stall.
		expect((refused as StalledError).retryAfterMs).toBe(10_000);
		expect(recorded.calls.filter((call) => call.url.includes('/w/api.php'))).toHaveLength(2);
		expect((await settle(client.getJson(REST_URL))).ok).toBe(true);
		await tick(9_999);
		expect(await rejectionOf(client.getJson(`${ACTION_URL}&n=3`))).toBeInstanceOf(StalledError);
		await tick(1);
		await rejectionOf(client.getJson(`${ACTION_URL}&n=4`));
		expect(recorded.calls.filter((call) => call.url.includes('/w/api.php'))).toHaveLength(3);
	});

	it('is switched off with false', async () => {
		const recorded = recordingFetch(() => {
			throw new TypeError('connection reset');
		});
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			slowRequest: false,
			stallBreaker: false,
		});
		for (let n = 0; n < 4; n++) {
			const outcome = settle(client.getJson(`${ACTION_URL}&n=${n}`));
			await tick(60_000);
			expect(await outcome).toMatchObject({ ok: false, error: { name: 'NetworkError' } });
		}
		// Every read reached the wire (a failed connection may be tried again; none was refused).
		expect(new Set(recorded.calls.map((call) => call.url)).size).toBe(4);
	});
});

describe('timers', () => {
	it('leaves no timer behind once the work is done, so a process can exit', async () => {
		const client = createWikimediaClient({ userAgent: TEST_USER_AGENT, fetch: recordingFetch().fetch });
		const reads = [
			client.getJson(REST_URL),
			client.getJson(`${REST_URL}2`),
			client.action(
				'www.wikidata.org',
				{ action: 'query' },
				{ ticket: createQueueTicket(), maxQueueMs: 60_000 },
			),
			client.getJson(METRICS_URL),
		];
		await tick(5_000);
		await Promise.all(reads);
		expect(vi.getTimerCount()).toBe(0);
	});
});
