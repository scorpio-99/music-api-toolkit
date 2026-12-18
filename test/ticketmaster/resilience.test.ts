import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	HttpError,
	RateLimitError,
	StalledError,
	TimeoutError,
	createQueueTicket,
} from '../../src/core/index';
import { createTicketmasterClient } from '../../src/ticketmaster/index';
import type { TicketmasterRateLimitEvent } from '../../src/ticketmaster/index';
import { createLru } from '../../src/ticketmaster/lru';
import { deferred } from '../core/helpers';
import {
	API_KEY,
	NOW,
	attractionsBody,
	eventsBody,
	rawAttraction,
	rawEvent,
	respond,
	settle,
	testClient,
	throttled,
} from './fixtures';

/** Real pacing (2 per second, 500 ms apart): requests made together queue. */
const PACED = { rateLimit: { requestsPerSecond: 2, minIntervalMs: 500 } };

async function outcome(promise: Promise<unknown>): Promise<unknown> {
	return settle(
		promise.then(
			() => 'ok',
			(error: unknown) => error,
		),
	);
}

/** The outcomes of reads made together, the clock driven ONCE for all of them. */
async function outcomes(promises: readonly Promise<unknown>[]): Promise<unknown[]> {
	return settle(
		Promise.all(
			promises.map((promise) =>
				promise.then(
					() => 'ok',
					(error: unknown) => error,
				),
			),
		),
	);
}

function page(prefix: string, count: number) {
	return Array.from({ length: count }, (_, index) => rawEvent({ id: `${prefix}${String(index)}` }));
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('Retry-After and the ONE pause of the client', () => {
	it('re-sends a throttled request after the pause the 429 names, not before', async () => {
		const sentAt: number[] = [];
		const { client } = testClient((_request, index) => {
			sentAt.push(Date.now() - NOW);
			return index === 0
				? throttled('SpikeArrestViolation', { 'Retry-After': '3' })
				: respond(200, eventsBody([rawEvent()]));
		});
		await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(sentAt).toEqual([0, 3000]);
	});

	it('does not wait out a Retry-After above maxDelayMs: one request, and every queued and new read is refused unsent until it ends', async () => {
		const { client, calls } = testClient(
			(_request, index) =>
				index === 0
					? throttled('SpikeArrestViolation', { 'Retry-After': '120' })
					: respond(200, eventsBody([])),
			PACED,
		);
		const results = await outcomes(
			['DE', 'FR', 'NL', 'BE', 'AT'].map((countryCode) => client.searchEvents({ countryCode })),
		);
		expect(calls).toHaveLength(1);
		for (const result of results) {
			expect(result).toBeInstanceOf(RateLimitError);
			expect((result as RateLimitError).status).toBe(429);
		}
		expect((results[0] as RateLimitError).retryAfterMs).toBe(120_000);
		expect((results[1] as RateLimitError).retryAfterMs).toBeGreaterThan(119_000);

		await vi.advanceTimersByTimeAsync(60_000);
		const refused = (await outcome(client.searchEvents({ countryCode: 'PL' }))) as RateLimitError;
		expect(refused).toBeInstanceOf(RateLimitError);
		expect(refused.retryAfterMs).toBe(60_000);
		expect(calls).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(await outcome(client.searchEvents({ countryCode: 'PL' }))).toBe('ok');
		expect(calls).toHaveLength(2);
	});

	it('holds every request through a 503 that names its pause, and does not re-send one past maxDelayMs', async () => {
		const short = testClient(({ params }, index) => {
			if (index === 0) return respond(503, {}, { 'Retry-After': '2' });
			return respond(200, eventsBody([rawEvent({ id: params.get('countryCode') ?? '' })]));
		}, PACED);
		const first = short.client.searchEvents({ countryCode: 'DE' });
		await vi.advanceTimersByTimeAsync(10);
		const second = short.client.searchEvents({ countryCode: 'FR' });
		await vi.advanceTimersByTimeAsync(1980);
		// FR would have gone at 505 without the pause.
		expect(short.calls).toHaveLength(1);
		await settle(Promise.all([first, second]).then(() => undefined));
		expect(short.calls.map((call) => call.params.get('countryCode'))).toEqual(['DE', 'DE', 'FR']);

		const long = testClient(() => respond(503, {}, { 'Retry-After': '120' }), PACED);
		const results = await outcomes([
			long.client.searchEvents({ countryCode: 'DE' }),
			long.client.searchEvents({ countryCode: 'FR' }),
		]);
		expect(long.calls).toHaveLength(1);
		expect((results[0] as HttpError).status).toBe(503);
		expect((results[0] as HttpError).retryAfterMs).toBe(120_000);
		expect(results[1]).toBeInstanceOf(RateLimitError);
		expect((results[1] as RateLimitError).status).toBe(503);
	});

	it('refuses a request at once when the cool-down of a 429 is longer than maxDelayMs', async () => {
		for (const [answer, retryAfterMs] of [
			[throttled('SpikeArrestViolation'), 1000],
			[respond(429, {}), 1500],
		] as const) {
			const { client, calls } = testClient(
				(_request, index) => (index === 0 ? answer : respond(200, eventsBody([]))),
				{ retry: { maxDelayMs: 100 } },
			);
			const started = Date.now();
			expect(await outcome(client.searchEvents({ countryCode: 'DE' }))).toBeInstanceOf(RateLimitError);
			const refused = (await outcome(client.searchEvents({ countryCode: 'FR' }))) as RateLimitError;
			expect(refused).toBeInstanceOf(RateLimitError);
			expect(refused.retryAfterMs).toBe(retryAfterMs);
			expect(Date.now()).toBe(started);
			expect(calls).toHaveLength(1);

			await vi.advanceTimersByTimeAsync(retryAfterMs);
			expect(await outcome(client.searchEvents({ countryCode: 'FR' }))).toBe('ok');
		}
	});

	it('starts the pause small again, and the run of throttle answers anew, after any other answer', async () => {
		const statuses = [429, 429, 200, 429, 429, 200];
		const sentAt: number[] = [];
		const { client } = testClient(
			() => {
				const status = statuses[sentAt.length];
				sentAt.push(Date.now());
				return status === 429 ? throttled('SpikeArrestViolation') : respond(200, eventsBody([]));
			},
			// Three in a row would refuse: the four of this test are no run.
			{ retry: { throttleBaseDelayMs: 2000, throttleAttempts: 3 } },
		);
		expect(await outcome(client.searchEvents({ countryCode: 'DE' }))).toBe('ok');
		expect(await outcome(client.searchEvents({ countryCode: 'FR' }))).toBe('ok');
		const gap = (index: number): number => (sentAt[index] ?? 0) - (sentAt[index - 1] ?? 0);
		expect([gap(1), gap(2), gap(4), gap(5)]).toEqual([2000, 4000, 2000, 4000]);
	});

	it('after throttleAttempts throttle answers in a row, refuses every read for the pause in force; the next read probes', async () => {
		let answer: () => ReturnType<typeof respond> = () => throttled('SpikeArrestViolation');
		const events: TicketmasterRateLimitEvent[] = [];
		const { client, calls } = testClient(() => answer(), {
			...PACED,
			retry: { throttleBaseDelayMs: 2000 },
			onRateLimit: (event) => events.push(event),
		});
		const results = await outcomes(
			Array.from({ length: 10 }, (_, index) => client.getVenue(`V${String(index)}`)),
		);
		// The first read is sent four times (pauses of 2, 4 and 8 s); the nine behind it are
		// refused with it, unsent.
		expect(calls).toHaveLength(4);
		expect(Date.now() - NOW).toBeGreaterThanOrEqual(14_000);
		expect(Date.now() - NOW).toBeLessThan(15_000);
		expect(results.every((result) => result instanceof RateLimitError)).toBe(true);
		expect(events.map((event) => event.willRetry)).toEqual([true, true, true, false]);

		expect(await outcome(client.getVenue('V20'))).toBeInstanceOf(RateLimitError);
		expect(calls).toHaveLength(4);

		// After the pause one request probes; another throttle answer refuses again at once.
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await outcome(client.getVenue('V21'))).toBeInstanceOf(RateLimitError);
		expect(calls).toHaveLength(5);
		expect(await outcome(client.getVenue('V22'))).toBeInstanceOf(RateLimitError);
		expect(calls).toHaveLength(5);

		// An answer ends the run.
		await vi.advanceTimersByTimeAsync(10_000);
		answer = () => respond(200, {});
		expect(await outcome(client.getVenue('V23'))).toBe('ok');
		expect(await outcome(client.getVenue('V24'))).toBe('ok');
		expect(calls).toHaveLength(7);
	});
});

describe('one loop decides every re-send', () => {
	it('sends a request at most max(attempts, throttleAttempts) times, whatever the mix of failures', async () => {
		const statuses = [429, 429, 429, 500, 429, 429, 429, 429];
		const { client, calls } = testClient((_request, index) =>
			statuses[index] === 429 ? throttled('SpikeArrestViolation') : respond(statuses[index] ?? 500, {}),
		);
		const error = await outcome(client.searchEvents({ countryCode: 'DE' }));
		expect(error).toBeInstanceOf(HttpError);
		// Defaults: attempts 2, throttleAttempts 4: four sends, not two times four.
		expect(calls).toHaveLength(4);
	});

	it('counts each kind against its own bound inside that total', async () => {
		const answers = (statuses: number[]) => (_request: unknown, index: number) =>
			statuses[index] === 429
				? throttled('SpikeArrestViolation')
				: respond(statuses[index] ?? 200, eventsBody([]));
		const config = { retry: { attempts: 3, throttleAttempts: 2 } };

		const recovering = testClient(answers([500, 429, 200]), config);
		expect(await outcome(recovering.client.searchEvents({ countryCode: 'DE' }))).toBe('ok');
		expect(recovering.calls).toHaveLength(3);

		const throttledTwice = testClient(answers([429, 500, 429, 200]), config);
		expect(await outcome(throttledTwice.client.searchEvents({ countryCode: 'DE' }))).toBeInstanceOf(
			RateLimitError,
		);
		expect(throttledTwice.calls).toHaveLength(3);

		const capped = testClient(() => respond(502, {}), { retry: { attempts: 3, throttleAttempts: 2 } });
		await outcome(capped.client.searchEvents({ countryCode: 'DE' }));
		expect(capped.calls).toHaveLength(3);
	});

	it('does not re-send a 5xx whose Retry-After exceeds maxDelayMs', async () => {
		const { client, calls } = testClient(() => respond(500, {}, { 'Retry-After': '60' }));
		const error = (await outcome(client.searchEvents({ countryCode: 'DE' }))) as HttpError;
		expect(error.status).toBe(500);
		expect(error.retryAfterMs).toBe(60_000);
		expect(calls).toHaveLength(1);
	});

	it('waits the Retry-After of a 5xx before the re-send', async () => {
		const sentAt: number[] = [];
		const { client } = testClient((_request, index) => {
			sentAt.push(Date.now() - NOW);
			return index === 0 ? respond(502, {}, { 'Retry-After': '4' }) : respond(200, eventsBody([]));
		});
		await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(sentAt[1]).toBeGreaterThanOrEqual(4000);
		expect(sentAt[1]).toBeLessThan(4500);
	});

	it('cuts the gateway error code it hands on to 200 characters, the key taken out', async () => {
		const events: TicketmasterRateLimitEvent[] = [];
		const code = `${API_KEY}.${'x'.repeat(100_000)}.SpikeArrestViolation`;
		const { client } = testClient(() => respond(429, { fault: { detail: { errorcode: code } } }), {
			retry: { throttleAttempts: 1 },
			onRateLimit: (event) => events.push(event),
		});
		const error = (await outcome(client.searchEvents({ countryCode: 'DE' }))) as RateLimitError;
		expect(events[0]?.kind).toBe('spike');
		expect(events[0]?.errorCode?.length).toBe(200);
		expect(events[0]?.errorCode).not.toContain(API_KEY);
		expect(error.code?.length).toBe(200);
		expect(error.message.length).toBeLessThan(400);
	});
});

describe('the stall breaker', () => {
	it('refuses what is queued after two requests in a row timed out, sends nothing, and probes after the cool-down', async () => {
		const { client, calls } = testClient(() => deferred<never>().promise, {
			...PACED,
			timeoutMs: 300,
			retry: { attempts: 1 },
		});
		const results = await outcomes(
			['DE', 'FR', 'NL', 'BE', 'AT'].map((countryCode) => client.searchEvents({ countryCode })),
		);
		expect(calls).toHaveLength(2);
		expect(results.slice(0, 2).every((result) => result instanceof TimeoutError)).toBe(true);
		const refused = results.slice(2) as StalledError[];
		for (const result of refused) {
			expect(result).toBeInstanceOf(StalledError);
			expect(result.cause).toBeInstanceOf(TimeoutError);
			expect(JSON.stringify({ ...result, message: result.message })).not.toContain(API_KEY);
		}
		// Inside the cool-down: refused at once.
		expect(await outcome(client.searchEvents({ countryCode: 'PL' }))).toBeInstanceOf(StalledError);
		expect(calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await outcome(client.searchEvents({ countryCode: 'PL' }))).toBeInstanceOf(TimeoutError);
		expect(calls).toHaveLength(3);
	});

	it('is not re-sent through: a timed-out request is re-sent once, and the breaker then refuses', async () => {
		const { client, calls } = testClient(() => deferred<never>().promise, { timeoutMs: 300 });
		const error = await outcome(client.searchEvents({ countryCode: 'DE' }));
		expect(error).toBeInstanceOf(TimeoutError);
		expect(calls).toHaveLength(2);
		expect(await outcome(client.searchEvents({ countryCode: 'FR' }))).toBeInstanceOf(StalledError);
		expect(calls).toHaveLength(2);
	});

	it('sends every request with stallBreaker: false', async () => {
		const { client, calls } = testClient(() => deferred<never>().promise, {
			...PACED,
			timeoutMs: 300,
			retry: { attempts: 1 },
			stallBreaker: false,
		});
		const results = await outcomes(
			['DE', 'FR', 'NL', 'BE'].map((countryCode) => client.searchEvents({ countryCode })),
		);
		expect(calls).toHaveLength(4);
		expect(results.every((result) => result instanceof TimeoutError)).toBe(true);
	});

	it('takes its options from the config, refusing wrong ones', () => {
		const make = (stallBreaker: unknown) => () =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				stallBreaker: stallBreaker as never,
			});
		expect(make({ failures: 3, cooldownMs: 5000 })).not.toThrow();
		expect(make(false)).not.toThrow();
		for (const wrong of [null, 'off', { failures: 0 }, { cooldownMs: -1 }, { failures: 2, after: 1 }]) {
			expect(make(wrong)).toThrow(ConfigError);
		}
	});
});

describe('the queue bound', () => {
	it('rejects a request not sent within maxQueueMs with a queued TimeoutError, never sending it', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])), {
			...PACED,
			maxQueueMs: 600,
		});
		const results = await outcomes(
			['DE', 'FR', 'NL', 'BE'].map((countryCode) => client.searchEvents({ countryCode })),
		);
		expect(results.slice(0, 2)).toEqual(['ok', 'ok']);
		for (const result of results.slice(2)) {
			expect(result).toBeInstanceOf(TimeoutError);
			expect((result as TimeoutError).queued).toBe(true);
			expect((result as TimeoutError).timeoutMs).toBe(600);
		}
		expect(calls.map((call) => call.params.get('countryCode'))).toEqual(['DE', 'FR']);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('takes a per-read bound in place of the client one', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])), {
			...PACED,
			maxQueueMs: 600,
		});
		const results = await outcomes([
			client.searchEvents({ countryCode: 'DE' }),
			client.searchEvents({ countryCode: 'FR' }, { maxQueueMs: 100 }),
			client.searchEvents({ countryCode: 'NL' }, { maxQueueMs: false }),
		]);
		expect(results[0]).toBe('ok');
		expect(results[1]).toBeInstanceOf(TimeoutError);
		expect(results[2]).toBe('ok');
		expect(calls.map((call) => call.params.get('countryCode'))).toEqual(['DE', 'NL']);
	});

	it('refuses a wrong bound in the config and on a read', async () => {
		const make = (maxQueueMs: unknown) => () =>
			createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), maxQueueMs: maxQueueMs as never });
		for (const right of [false, 1000, Number.POSITIVE_INFINITY]) expect(make(right)).not.toThrow();
		for (const wrong of [0, -1, Number.NaN, '1000', null, true]) expect(make(wrong)).toThrow(ConfigError);

		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		for (const wrong of [0, -5, Number.NaN, '1000', null]) {
			expect(
				await outcome(client.searchEvents({ countryCode: 'DE' }, { maxQueueMs: wrong as never })),
			).toBeInstanceOf(RangeError);
		}
		expect(
			await outcome(client.searchEvents({ countryCode: 'DE' }, { ticket: { kind: 'other' } as never })),
		).toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(0);
	});
});

describe('a call keeps its place in the queue', () => {
	it('the next page of a list goes before the first page of a list asked for later', async () => {
		const { client, calls } = testClient(({ params }) => {
			const venue = params.get('venueId') ?? '';
			return params.get('page') === null
				? respond(200, eventsBody(page(`${venue}-0-`, 200), { totalElements: 203, size: 200 }))
				: respond(
						200,
						eventsBody(page(`${venue}-1-`, 3), { totalElements: 203, size: 200, number: 1 }),
					);
		}, PACED);
		await settle(
			Promise.all([client.listEvents({ venueId: 'V1' }), client.listEvents({ venueId: 'V2' })]),
		);
		expect(
			calls.map((call) => `${call.params.get('venueId')}:${call.params.get('page') ?? '0'}`),
		).toEqual(['V1:0', 'V1:1', 'V2:0', 'V2:1']);
	});

	it('an artist read takes its events right after its own attraction search', async () => {
		const { client, calls } = testClient(({ path, params }) => {
			if (path === '/attractions.json') {
				const name = params.get('keyword') ?? '';
				return respond(200, attractionsBody([rawAttraction({ id: `A-${name}`, name })]));
			}
			return respond(200, eventsBody([]));
		}, PACED);
		await settle(
			Promise.all([
				client.getEventsForArtist({ name: 'Nova Lark' }),
				client.getEventsForArtist({ name: 'Tidewater' }),
			]),
		);
		expect(calls.map((call) => call.params.get('keyword') ?? call.params.get('attractionId'))).toEqual([
			'Nova Lark',
			'A-Nova Lark',
			'Tidewater',
			'A-Tidewater',
		]);
	});

	it('several reads handed one ticket are served as one call', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])), PACED);
		const ticket = createQueueTicket();
		await settle(
			Promise.all([
				client.searchEvents({ countryCode: 'DE' }, { ticket }),
				client.searchEvents({ countryCode: 'FR' }),
				client.searchEvents({ countryCode: 'NL' }, { ticket }),
			]),
		);
		expect(calls.map((call) => call.params.get('countryCode'))).toEqual(['DE', 'NL', 'FR']);
	});
});

describe('session memory keeps nothing past its use', () => {
	it('an expired entry is dropped when read and does not push out a live one', () => {
		let clock = 0;
		const lru = createLru<{ until: number }>(2, {
			isDead: ({ until }) => until <= clock,
			now: () => clock,
		});
		lru.set('old', { until: 10 });
		lru.set('live', { until: 100 });
		clock = 20;
		expect(lru.get('old')).toBeUndefined();
		lru.set('new', { until: 100 });
		expect(lru.get('live')).toEqual({ until: 100 });
		expect(lru.get('new')).toEqual({ until: 100 });
	});

	it('a write sweeps dead entries at most once a minute', () => {
		let clock = 0;
		const isDead = vi.fn(({ until }: { until: number }) => until <= clock);
		const lru = createLru<{ until: number }>(10, { isDead, now: () => clock });
		lru.set('a', { until: 10 });
		lru.set('b', { until: 10 });
		clock = 30_000;
		lru.set('c', { until: 1e9 });
		clock = 70_000;
		isDead.mockClear();
		lru.set('d', { until: 1e9 });
		// a, b and c looked at once each; the dead two are gone without being read.
		expect(isDead).toHaveBeenCalledTimes(3);
		isDead.mockClear();
		expect(lru.get('a')).toBeUndefined();
		expect(isDead).not.toHaveBeenCalled();
	});

	it('an expired keyword search is asked again, not answered from memory', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])), {
			ttl: { searchMs: 1000 },
		});
		await settle(client.searchEvents({ keyword: 'nova' }));
		await settle(client.searchEvents({ keyword: 'nova' }));
		expect(calls).toHaveLength(1);
		vi.setSystemTime(NOW + 1000);
		await settle(client.searchEvents({ keyword: 'nova' }));
		expect(calls).toHaveLength(2);
	});
});
