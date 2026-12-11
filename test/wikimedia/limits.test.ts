import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RATE_MARGIN_MS } from '../../src/core/index';
import { ConfigError } from '../../src/core/internal';
import { createWikimediaClient, type WikimediaLimitsConfig } from '../../src/wikimedia/index';
import { fakeResponse, heldFetch, settle, tick } from '../core/helpers';
import { ACTION_URL, METRICS_URL, REST_URL, TEST_USER_AGENT, burst, recordingFetch } from './helpers';

const START = Date.parse('2030-01-01T00:00:00Z');
/** What the rate limiter adds to every spacing. */
const M = DEFAULT_RATE_MARGIN_MS;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
});

function held(limits: WikimediaLimitsConfig) {
	const fetch = heldFetch();
	const client = createWikimediaClient({
		userAgent: TEST_USER_AGENT,
		fetch: fetch.fetch,
		slowRequest: false,
		limits: { minIntervalMs: 0, ...limits },
	});
	return { client, calls: fetch.calls };
}

describe('limits.maxConcurrent: one ceiling across the lanes', () => {
	it('is off by default: the three lanes run side by side, four requests at once', async () => {
		const { client, calls } = held({ requestsPerSecond: false });
		const reads = burst(client, 4).map(settle);
		await tick(0);
		// Action 1, REST 2, metrics 1: REST and metrics together at the published REST limit of 3.
		expect(calls).toHaveLength(4);
		for (const call of calls.splice(0)) call.respond(fakeResponse({ body: {} }));
		await tick(0);
		for (let turn = 0; turn < 10 && calls.length > 0; turn++) {
			for (const call of calls.splice(0)) call.respond(fakeResponse({ body: {} }));
			await tick(0);
		}
		await Promise.all(reads);
	});

	it('holds every lane under the ceiling and hands a freed place to the next waiter', async () => {
		const { client, calls } = held({ requestsPerSecond: false, maxConcurrent: 2 });
		const reads = burst(client, 3).map(settle);
		await tick(0);
		expect(calls).toHaveLength(2);
		await tick(5_000);
		expect(calls).toHaveLength(2);
		calls[0]?.respond(fakeResponse({ body: {} }));
		await tick(0);
		expect(calls).toHaveLength(3);
		// Never more than two unanswered at once, to the last request.
		let answered = 1;
		while (answered < 9) {
			expect(calls.length - answered).toBeLessThanOrEqual(2);
			calls[answered]?.respond(fakeResponse({ body: {} }));
			answered++;
			await tick(0);
		}
		expect(calls).toHaveLength(9);
		expect((await Promise.all(reads)).every((outcome) => outcome.ok)).toBe(true);
	});

	it('keeps each lane at its own ceiling below the overall one', async () => {
		const { client, calls } = held({ requestsPerSecond: false, maxConcurrent: 4 });
		const actions = [1, 2, 3].map((n) => settle(client.getJson(`${ACTION_URL}&n=${n}`)));
		await tick(0);
		// The Action lane has one slot: the three free places are not its to take.
		expect(calls).toHaveLength(1);
		for (let n = 0; n < 3; n++) {
			calls[n]?.respond(fakeResponse({ body: {} }));
			await tick(0);
		}
		await Promise.all(actions);
	});

	it('serves the waiter of the highest priority first, whatever its lane', async () => {
		const { client, calls } = held({ requestsPerSecond: false, maxConcurrent: 1 });
		const first = settle(client.getJson(`${REST_URL}first`));
		await tick(0);
		const low = settle(client.getJson(`${REST_URL}low`, { priority: 'low' }));
		const high = settle(client.getJson(`${METRICS_URL}?high`, { priority: 'high' }));
		await tick(0);
		expect(calls).toHaveLength(1);
		calls[0]?.respond(fakeResponse({ body: {} }));
		await tick(0);
		expect(calls[1]?.url).toBe(`${METRICS_URL}?high`);
		calls[1]?.respond(fakeResponse({ body: {} }));
		await tick(0);
		calls[2]?.respond(fakeResponse({ body: {} }));
		await Promise.all([first, low, high]);
	});

	it.each([0, -1, 1.5, Number.NaN, '2', true])('refuses %s', (value) => {
		expect(() =>
			createWikimediaClient({
				userAgent: TEST_USER_AGENT,
				fetch: heldFetch().fetch,
				limits: { maxConcurrent: value as never },
			}),
		).toThrow(ConfigError);
	});
});

describe('a budget is switched off with false', () => {
	it('requestsPerSecond: false starts a burst at once; the default spreads it over seconds', async () => {
		const limited = recordingFetch();
		const limitedClient = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: limited.fetch,
			limits: { minIntervalMs: 0, restConcurrency: 50 },
		});
		const limitedReads = Array.from({ length: 12 }, (_, n) => limitedClient.getJson(`${REST_URL}${n}`));
		await tick(0);
		expect(limited.calls).toHaveLength(4);
		await tick(10_000);
		await Promise.all(limitedReads);

		const open = recordingFetch();
		const openClient = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: open.fetch,
			limits: { minIntervalMs: 0, restConcurrency: 50, requestsPerSecond: false },
		});
		const openReads = Array.from({ length: 12 }, (_, n) => openClient.getJson(`${REST_URL}${n}`));
		await tick(0);
		expect(open.calls).toHaveLength(12);
		await Promise.all(openReads);
	});

	it('requestsPerMinute: false lets the 181st request of a minute start; the default holds it back', async () => {
		async function startedWithinAMinute(requestsPerMinute: number | false | undefined): Promise<number> {
			const recorded = recordingFetch();
			const client = createWikimediaClient({
				userAgent: TEST_USER_AGENT,
				fetch: recorded.fetch,
				limits: {
					minIntervalMs: 0,
					restConcurrency: 500,
					requestsPerSecond: false,
					requestsPerMinute,
				},
			});
			const reads = Array.from({ length: 200 }, (_, n) => client.getJson(`${REST_URL}${n}`));
			await tick(59_000);
			const started = recorded.calls.length;
			await tick(120_000);
			await Promise.all(reads);
			return started;
		}
		expect(await startedWithinAMinute(undefined)).toBe(180);
		expect(await startedWithinAMinute(false)).toBe(200);
	});

	it.each(['requestsPerSecond', 'requestsPerMinute'] as const)(
		'%s: refuses what is neither a positive integer nor false, naming the option',
		(name) => {
			for (const value of [0, -1, 2.5, Number.POSITIVE_INFINITY, true, 'off']) {
				expect(() =>
					createWikimediaClient({
						userAgent: TEST_USER_AGENT,
						fetch: heldFetch().fetch,
						limits: { [name]: value as never },
					}),
				).toThrow(`wikimedia: \`limits.${name}\` must be a positive integer or false`);
			}
		},
	);
});

describe('the lane options take effect', () => {
	/** How many requests of `url`'s lane are on the wire at once when six are asked for. */
	async function heldAtOnce(limits: WikimediaLimitsConfig, url: string): Promise<number> {
		const { client, calls } = held({ requestsPerSecond: false, ...limits });
		const reads = Array.from({ length: 6 }, (_, n) => settle(client.getJson(`${url}&n=${n}`)));
		await tick(1_000);
		const atOnce = calls.length;
		for (let turn = 0; turn < 10 && calls.length > 0; turn++) {
			for (const call of calls.splice(0)) call.respond(fakeResponse({ body: {} }));
			await tick(1_000);
		}
		await Promise.all(reads);
		return atOnce;
	}

	it.each([
		['actionConcurrency', 1, ACTION_URL],
		['restConcurrency', 2, `${REST_URL}?x=1`],
		['metricsConcurrency', 1, `${METRICS_URL}?x=1`],
	] as const)(
		'%s: runs %i request(s) of its lane at once by default, and a configured 3',
		async (name, byDefault, url) => {
			expect(await heldAtOnce({}, url)).toBe(byDefault);
			expect(await heldAtOnce({ [name]: 3 }, url)).toBe(3);
		},
	);

	it.each(['actionConcurrency', 'restConcurrency', 'metricsConcurrency'] as const)(
		'%s: refuses what is not a positive integer, naming the option',
		(name) => {
			for (const value of [0, -1, 1.5, Number.NaN, '2']) {
				expect(() =>
					createWikimediaClient({
						userAgent: TEST_USER_AGENT,
						fetch: heldFetch().fetch,
						limits: { [name]: value as never },
					}),
				).toThrow(`\`limits.${name}\``);
			}
		},
	);

	it('minIntervalMs: spaces the requests of a lane by the configured figure, start to start', async () => {
		const recorded = recordingFetch();
		const client = createWikimediaClient({
			userAgent: TEST_USER_AGENT,
			fetch: recorded.fetch,
			limits: { minIntervalMs: 600, requestsPerSecond: false },
		});
		const reads = [0, 1, 2].map((n) => client.getJson(`${ACTION_URL}&n=${n}`));
		await tick(10_000);
		await Promise.all(reads);
		expect(recorded.calls.map((call) => call.at - START)).toEqual([0, 600 + M, 2 * (600 + M)]);
	});
});
