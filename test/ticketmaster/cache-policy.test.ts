import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, createMemoryCache } from '../../src/core/index';
import type { FetchResponseLike } from '../../src/core/index';
import {
	TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS,
	TICKETMASTER_MAX_COORDINATE_DECIMALS,
	TicketmasterQuotaError,
	createTicketmasterClient,
} from '../../src/ticketmaster/index';
import { createTicketmasterStore } from '../../src/ticketmaster/store';
import type { TicketmasterStoreOptions } from '../../src/ticketmaster/store';
import { deferred } from '../core/helpers';
import {
	API_KEY,
	MBID,
	NOW,
	attractionsBody,
	eventsBody,
	rawAttraction,
	rawEvent,
	rawVenue,
	recordingCache,
	respond,
	settle,
	testClient,
	throttled,
	venuesBody,
} from './fixtures';
import type { Router } from './fixtures';

const HOUR = 60 * 60 * 1000;

/** Answers with `first` once and with `later` from then on. */
function firstThen(first: ReturnType<typeof respond>, later: () => ReturnType<typeof respond>): Router {
	return (_request, index) => (index === 0 ? first : later());
}

/** Any endpoint, a plausible answer. */
const anything: Router = ({ path }) => {
	if (path === '/events.json') return respond(200, eventsBody([rawEvent()]));
	if (path.startsWith('/events/')) return respond(200, rawEvent());
	if (path === '/attractions.json') return respond(200, attractionsBody([rawAttraction()]));
	if (path.startsWith('/attractions/')) return respond(200, rawAttraction());
	if (path === '/venues.json') return respond(200, venuesBody([rawVenue()]));
	return respond(200, rawVenue());
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('what is stored', () => {
	it('never caches a throw: the next call fetches again', async () => {
		const { client, calls } = testClient(
			firstThen(respond(500, {}), () => respond(200, eventsBody([rawEvent()]))),
			{
				retry: { attempts: 1 },
			},
		);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
		expect((await settle(client.getEventsByVenue('V1'))).events).toHaveLength(1);
		expect(calls).toHaveLength(2);
	});

	it('answers within the TTL without a request and asks again after it', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 3 * HOUR - 1000);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(1);
		vi.setSystemTime(NOW + 3 * HOUR + 1000);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(2);
	});

	it('honours configured TTLs', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])), {
			ttl: { eventsMs: 60_000 },
		});
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 61_000);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(2);
	});

	it('shares one request between concurrent identical calls', async () => {
		const list = deferred<ReturnType<typeof respond>>();
		const single = deferred<ReturnType<typeof respond>>();
		const { client, calls } = testClient(({ path }) =>
			path === '/events.json' ? list.promise : single.promise,
		);
		const both = Promise.all([
			client.getEventsByVenue('V1'),
			client.getEventsByVenue('V1'),
			client.getEvent('E9'),
			client.getEvent('E9'),
		]);
		await vi.advanceTimersByTimeAsync(0);
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E9.json']);
		list.resolve(respond(200, eventsBody([rawEvent()])));
		single.resolve(respond(200, rawEvent({ id: 'E9' })));
		const [first, second, event, again] = await settle(both);
		expect(calls).toHaveLength(2);
		expect(first.events.map((entry) => entry.id)).toEqual(['E1']);
		expect(second).toEqual(first);
		expect(event?.id).toBe('E9');
		expect(again).toEqual(event);
	});

	it('still shares concurrent requests with the cache switched off, but stores nothing', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])), { cache: false });
		await settle(Promise.all([client.getEventsByVenue('V1'), client.getEventsByVenue('V1')]));
		expect(calls).toHaveLength(1);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(2);
	});

	it('keeps two instances apart unless they are given the same cache', async () => {
		const route: Router = () => respond(200, eventsBody([rawEvent()]));
		const one = testClient(route);
		const two = testClient(route);
		await settle(one.client.getEventsByVenue('V1'));
		await settle(two.client.getEventsByVenue('V1'));
		expect(two.calls).toHaveLength(1);

		const cache = createMemoryCache();
		const three = testClient(route, { cache });
		const four = testClient(route, { cache });
		await settle(three.client.getEventsByVenue('V1'));
		await settle(four.client.getEventsByVenue('V1'));
		expect(four.calls).toHaveLength(0);
	});
});

describe('keyword searches', () => {
	it('never touch the injected cache', async () => {
		const recorded = recordingCache();
		const { client, calls } = testClient(anything, { cache: recorded.cache });
		await settle(client.searchEvents({ keyword: 'Nova Lark' }));
		await settle(client.listEvents({ keyword: 'Nova Lark' }));
		await settle(client.searchAttractions('Nova Lark'));
		await settle(client.searchVenues('arena'));
		expect(calls).toHaveLength(4);
		expect(recorded.keys).toEqual([]);

		// The instance memo answers the repeat.
		await settle(
			client
				.searchEvents({ keyword: 'nova lark ' })
				.then(() => client.searchEvents({ keyword: 'Nova Lark' })),
		);
		expect(calls).toHaveLength(5);
	});

	it('are never served stale', async () => {
		const { client, calls } = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{
				retry: { attempts: 1 },
			},
		);
		await settle(client.searchEvents({ keyword: 'Nova Lark' }));
		vi.setSystemTime(NOW + 3 * HOUR + 1000);
		await expect(settle(client.searchEvents({ keyword: 'Nova Lark' }))).rejects.toMatchObject({
			status: 500,
		});
		expect(calls).toHaveLength(2);
	});

	it('are forgotten by reset()', async () => {
		const { client, calls } = testClient(anything);
		await settle(client.searchVenues('arena'));
		client.reset();
		await settle(client.searchVenues('arena'));
		expect(calls).toHaveLength(2);
	});

	it('keep a bounded number of searches', async () => {
		const { client, calls } = testClient(anything);
		for (let index = 0; index <= 100; index++) await settle(client.searchVenues(`hall ${String(index)}`));
		await settle(client.searchVenues('hall 100'));
		expect(calls).toHaveLength(101);
		// The oldest of 101 fell out of a memo of 100.
		await settle(client.searchVenues('hall 0'));
		expect(calls).toHaveLength(102);
	});
});

describe('refresh', () => {
	it('replaces the stored copy only on success', async () => {
		let name = 'First';
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent({ name })])));
		await settle(client.getEventsByVenue('V1'));
		name = 'Second';
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.name).toBe('First');
		expect((await settle(client.getEventsByVenue('V1', { refresh: true }))).events[0]?.name).toBe(
			'Second',
		);
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.name).toBe('Second');
		expect(calls).toHaveLength(2);
	});

	it('surfaces the failure when the request fails, and keeps the stored copy', async () => {
		const { client, calls } = testClient(
			firstThen(respond(200, eventsBody([rawEvent({ name: 'Stored' })])), () => respond(500, {})),
			{
				retry: { attempts: 1 },
			},
		);
		await settle(client.getEventsByVenue('V1'));
		await expect(settle(client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});
		expect(calls).toHaveLength(2);
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.name).toBe('Stored');
		expect(calls).toHaveLength(2);
	});
});

describe('a stored copy answering a failure', () => {
	it('answers a spent day quota from a stored list', async () => {
		const { client, calls } = testClient(
			firstThen(respond(200, eventsBody([rawEvent({ name: 'Stored' })])), () =>
				throttled('QuotaViolation'),
			),
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		const list = await settle(client.getEventsByVenue('V1'));
		expect(list.events[0]?.name).toBe('Stored');
		expect(calls).toHaveLength(2);

		// The instance is blocked: a list with no copy throws, the stored one keeps answering.
		await expect(settle(client.getEventsByVenue('V2'))).rejects.toBeInstanceOf(TicketmasterQuotaError);
		vi.setSystemTime(NOW + 4 * HOUR + 20 * 60 * 1000);
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.name).toBe('Stored');
		expect(calls).toHaveLength(2);
	});

	it('answers a 5xx and a timeout from a stored list', async () => {
		const failing = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(503, {})),
			{ retry: { attempts: 1 } },
		);
		await settle(failing.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(failing.client.getEventsByVenue('V1'))).events).toHaveLength(1);

		vi.setSystemTime(NOW);
		const stalled = testClient(
			(_request, index) =>
				index === 0 ? respond(200, eventsBody([rawEvent()])) : deferred<never>().promise,
			{
				retry: { attempts: 1 },
				timeoutMs: 1000,
			},
		);
		await settle(stalled.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(stalled.client.getEventsByVenue('V1'))).events).toHaveLength(1);
	});

	it('never answers a 401 or 403 from a stored copy', async () => {
		for (const status of [401, 403]) {
			vi.setSystemTime(NOW);
			const { client } = testClient(
				firstThen(respond(200, eventsBody([rawEvent()])), () => respond(status, {})),
			);
			await settle(client.getEventsByVenue('V1'));
			vi.setSystemTime(NOW + 4 * HOUR);
			await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status });
			// Not on a refresh inside the TTL either.
			vi.setSystemTime(NOW);
			const fresh = testClient(
				firstThen(respond(200, eventsBody([rawEvent()])), () => respond(status, {})),
			);
			await settle(fresh.client.getEventsByVenue('V1'));
			await expect(
				settle(fresh.client.getEventsByVenue('V1', { refresh: true })),
			).rejects.toMatchObject({ status });
		}
	});

	it('never turns a failure into a stored miss', async () => {
		// A remembered "gone" past its TTL.
		const expired = testClient(
			firstThen(respond(404, {}), () => respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		expect(await settle(expired.client.getEvent('E1'))).toBeNull();
		vi.setSystemTime(NOW + 4 * HOUR);
		await expect(settle(expired.client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });

		// A fresh one, skipped by a refresh that fails.
		vi.setSystemTime(NOW);
		const fresh = testClient(
			firstThen(respond(404, {}), () => respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		expect(await settle(fresh.client.getEvent('E1'))).toBeNull();
		await expect(settle(fresh.client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});
		await expect(settle(fresh.client.getVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});

		// An empty candidate list is a miss too.
		vi.setSystemTime(NOW);
		const resolve = testClient(
			firstThen(respond(200, attractionsBody([])), () => respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		expect(await settle(resolve.client.resolveAttraction({ name: 'Nova Lark' }))).toBeNull();
		await expect(
			settle(resolve.client.resolveAttraction({ name: 'Nova Lark' }, { refresh: true })),
		).rejects.toMatchObject({ status: 500 });
		vi.setSystemTime(NOW + 25 * HOUR);
		await expect(settle(resolve.client.resolveAttraction({ name: 'Nova Lark' }))).rejects.toMatchObject({
			status: 500,
		});
	});

	it('answers a failure from a stored EVENT and from stored candidates', async () => {
		// A second client on the same cache: its event index is empty, so the stored copy is
		// what answers.
		const cache = createMemoryCache();
		const first = testClient(() => respond(200, rawEvent({ id: 'E1' })), { cache });
		await settle(first.client.getEvent('E1'));
		const single = testClient(() => respond(500, {}), { cache, retry: { attempts: 1 } });
		vi.setSystemTime(NOW + 4 * HOUR);
		expect(await settle(single.client.getEvent('E1'))).toMatchObject({ id: 'E1' });
		expect(single.calls).toHaveLength(1);

		vi.setSystemTime(NOW);
		const resolve = testClient(
			firstThen(respond(200, attractionsBody([rawAttraction()])), () => respond(500, {})),
			{
				retry: { attempts: 1 },
				ttl: { attractionsMs: HOUR },
			},
		);
		await settle(resolve.client.resolveAttraction({ name: 'Nova Lark' }));
		vi.setSystemTime(NOW + 2 * HOUR);
		expect((await settle(resolve.client.resolveAttraction({ name: 'Nova Lark' })))?.attraction.id).toBe(
			'A1',
		);
		expect(resolve.calls).toHaveLength(2);
		// Not for a refresh: that failure surfaces.
		await expect(
			settle(resolve.client.resolveAttraction({ name: 'Nova Lark' }, { refresh: true })),
		).rejects.toMatchObject({ status: 500 });
	});

	it('does not answer from a copy older than maxStaleMs', async () => {
		const { client } = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 24 * HOUR + 60_000);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });

		vi.setSystemTime(NOW);
		const short = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{
				retry: { attempts: 1 },
				ttl: { maxStaleMs: 4 * HOUR },
			},
		);
		await settle(short.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 3.5 * HOUR);
		expect((await settle(short.client.getEventsByVenue('V1'))).events).toHaveLength(1);
		// The bound is inclusive: a copy exactly maxStaleMs old still answers.
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(short.client.getEventsByVenue('V1'))).events).toHaveLength(1);
		vi.setSystemTime(NOW + 4 * HOUR + 1);
		await expect(settle(short.client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
		vi.setSystemTime(NOW + 4.5 * HOUR);
		await expect(settle(short.client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
	});

	it('never answers a plain read past its TTL from a stored copy with maxStaleMs: 0', async () => {
		const { client } = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{ retry: { attempts: 1 }, ttl: { maxStaleMs: 0 } },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 3 * HOUR + 1000);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });

		vi.setSystemTime(NOW);
		const stale = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{
				retry: { attempts: 1 },
			},
		);
		await settle(stale.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 3 * HOUR + 1000);
		expect((await settle(stale.client.getEventsByVenue('V1'))).events).toHaveLength(1);
	});

	it('never answers a failed event read from the session index with maxStaleMs: 0, at age 0 too', async () => {
		// `eventMs: 0`: the index never answers on its own, so the single read is sent at once
		// and fails while the indexed copy is 0 ms old.
		const route: Router = ({ path }) =>
			path === '/events.json' ? respond(200, eventsBody([rawEvent()])) : respond(500, {});
		const { client, calls } = testClient(route, {
			retry: { attempts: 1 },
			ttl: { maxStaleMs: 0, eventMs: 0 },
		});
		await settle(client.getEventsByVenue('V1'));
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);

		// With the default bound the indexed copy answers that failure.
		const control = testClient(route, { retry: { attempts: 1 }, ttl: { eventMs: 0 } });
		await settle(control.client.getEventsByVenue('V1'));
		expect((await settle(control.client.getEvent('E1')))?.id).toBe('E1');
	});

	it('never answers a failed resolve with a stored empty candidate list, inside maxStaleMs too', async () => {
		const { client } = testClient(
			firstThen(respond(200, attractionsBody([])), () => respond(500, {})),
			{ retry: { attempts: 1 }, ttl: { attractionMissMs: HOUR } },
		);
		expect(await settle(client.resolveAttraction({ name: 'Nova Lark' }))).toBeNull();
		vi.setSystemTime(NOW + 2 * HOUR);
		await expect(settle(client.resolveAttraction({ name: 'Nova Lark' }))).rejects.toMatchObject({
			status: 500,
		});

		vi.setSystemTime(NOW);
		const filled = testClient(
			firstThen(respond(200, attractionsBody([rawAttraction()])), () => respond(500, {})),
			{ retry: { attempts: 1 }, ttl: { attractionsMs: HOUR } },
		);
		await settle(filled.client.resolveAttraction({ name: 'Nova Lark' }));
		vi.setSystemTime(NOW + 2 * HOUR);
		expect((await settle(filled.client.resolveAttraction({ name: 'Nova Lark' })))?.attraction.id).toBe(
			'A1',
		);
	});

	it('never answers from a stored copy with maxStaleMs: 0, not even a copy of the same instant', async () => {
		for (const staleOnError of ['reads', 'reads-and-refresh'] as const) {
			const { client } = testClient(
				firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
				{
					retry: { attempts: 1 },
					ttl: { maxStaleMs: 0 },
					staleOnError,
				},
			);
			await settle(client.getEventsByVenue('V1'));
			// No time passes: the copy is 0 ms old, and 0 still means never.
			await expect(
				settle(client.getEventsByVenue('V1', { refresh: true })),
				staleOnError,
			).rejects.toMatchObject({ status: 500 });
		}
		// The same read under 'reads-and-refresh' with the default bound is answered.
		const control = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{ retry: { attempts: 1 }, staleOnError: 'reads-and-refresh' },
		);
		await settle(control.client.getEventsByVenue('V1'));
		expect((await settle(control.client.getEventsByVenue('V1', { refresh: true }))).events).toHaveLength(
			1,
		);
	});
});

describe('an injected cache', () => {
	it('is told that every key spends the day quota', async () => {
		const recorded = recordingCache();
		const { client } = testClient(anything, { cache: recorded.cache });
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getEvent('E1', { refresh: true }));
		await settle(client.getVenue('V1'));
		await settle(client.searchVenuesNear(near));
		await settle(client.getAttraction('A1'));
		await settle(client.countEventsByVenue(['V1']));
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(recorded.keys.length).toBeGreaterThanOrEqual(7);
		for (const [index, options] of recorded.options.entries()) {
			expect(options?.quotaBound, recorded.keys[index]).toBe(true);
		}
	});
});

describe('cache keys', () => {
	it('never contain the API key', async () => {
		const recorded = recordingCache();
		const { client } = testClient(anything, { cache: recorded.cache });
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		await settle(client.searchEvents({ countryCode: 'DE' }));
		await settle(client.listEvents({ countryCode: 'DE', extra: { classificationName: 'jazz' } }));
		await settle(client.getEventsByAttraction(['K1', 'K2'], { near, countryCode: 'DE' }));
		await settle(client.getEventsNear(near));
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getEvent('E404'));
		await settle(client.countEventsByVenue(['V1', 'V2']));
		await settle(client.getAttraction('A1'));
		await settle(client.searchVenuesNear(near));
		await settle(client.getVenue('V1'));
		await settle(client.resolveAttraction({ name: 'Nova Lark', mbid: MBID }));
		await settle(client.getEventsForArtist({ name: 'The Harbor Lights' }));

		expect(new Set(recorded.keys).size).toBeGreaterThanOrEqual(12);
		for (const key of recorded.keys) {
			expect(key.startsWith('ticketmaster:'), key).toBe(true);
			expect(key).not.toContain(API_KEY);
			expect(key.toLowerCase()).not.toContain('apikey');
		}
	});

	it('carry what the answer depends on: locale, segment and the query', async () => {
		const cache = createMemoryCache();
		const route: Router = () => respond(200, eventsBody([rawEvent()]));
		const plain = testClient(route, { cache });
		const german = testClient(route, { cache, locale: 'de-de' });
		const unpinned = testClient(route, { cache, segmentId: null });
		await settle(plain.client.getEventsByVenue('V1'));
		await settle(german.client.getEventsByVenue('V1'));
		await settle(unpinned.client.getEventsByVenue('V1'));
		await settle(plain.client.getEventsByVenue('V1', { sort: 'name,asc' }));
		expect([plain.calls.length, german.calls.length, unpinned.calls.length]).toEqual([2, 1, 1]);

		// A different key of the same account reads the same entries: the key is not in them.
		const otherKey = testClient(route, { cache, apiKey: 'another-synthetic-key' });
		await settle(otherKey.client.getEventsByVenue('V1'));
		expect(otherKey.calls).toHaveLength(0);
	});
});

describe('a failed refresh', () => {
	it('surfaces on every cached read, whatever is stored', async () => {
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		let down = false;
		const { client } = testClient(
			(request, index) => (down ? respond(500, {}) : anything(request, index)),
			{
				retry: { attempts: 1 },
			},
		);
		const reads: [string, (refresh: boolean) => Promise<unknown>][] = [
			['searchEvents', (refresh) => client.searchEvents({ countryCode: 'DE' }, { refresh })],
			['listEvents', (refresh) => client.listEvents({ countryCode: 'DE' }, { refresh })],
			['getEventsByAttraction', (refresh) => client.getEventsByAttraction('K1', { refresh })],
			['getEventsNear', (refresh) => client.getEventsNear(near, { refresh })],
			['getEventsByVenue', (refresh) => client.getEventsByVenue('V1', { refresh })],
			['getEvent', (refresh) => client.getEvent('E1', { refresh })],
			['countEventsByVenue', (refresh) => client.countEventsByVenue(['V1'], { refresh })],
			['getAttraction', (refresh) => client.getAttraction('A1', { refresh })],
			['searchVenuesNear', (refresh) => client.searchVenuesNear(near, { refresh })],
			['getVenue', (refresh) => client.getVenue('V1', { refresh })],
			['resolveAttraction', (refresh) => client.resolveAttraction({ name: 'Nova Lark' }, { refresh })],
			['searchVenues', (refresh) => client.searchVenues('arena', { refresh })],
			['searchAttractions', (refresh) => client.searchAttractions('nova', { refresh })],
		];
		for (const [, read] of reads) await settle(read(false));
		down = true;
		for (const [name, read] of reads) {
			await expect(settle(read(true)), name).rejects.toMatchObject({ status: 500 });
			// The stored copy is untouched and still answers a read that does not ask for the network.
			await expect(settle(read(false)), name).resolves.toBeDefined();
		}
	});

	it('surfaces for a refresh that joined a plain read answered from a stale copy', async () => {
		const gate = deferred<ReturnType<typeof respond>>();
		const { client, calls } = testClient(
			(_request, index) => (index === 0 ? respond(200, eventsBody([rawEvent()])) : gate.promise),
			{ retry: { attempts: 1 } },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		const plain = client.getEventsByVenue('V1');
		const refreshed = client.getEventsByVenue('V1', { refresh: true });
		const outcomes = Promise.allSettled([plain, refreshed]);
		await vi.advanceTimersByTimeAsync(0);
		gate.resolve(respond(500, {}));
		const [stale, surfaced] = await settle(outcomes);
		expect(calls).toHaveLength(2);
		expect(stale).toMatchObject({ status: 'fulfilled' });
		expect(surfaced).toMatchObject({ status: 'rejected', reason: { status: 500 } });
	});

	it('goes to the network although a plain read of the same key is being answered from the cache', async () => {
		let name = 'First';
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent({ name })])));
		await settle(client.getEventsByVenue('V1'));
		name = 'Second';
		const [plain, refreshed] = await settle(
			Promise.all([client.getEventsByVenue('V1'), client.getEventsByVenue('V1', { refresh: true })]),
		);
		expect(plain.events[0]?.name).toBe('First');
		expect(refreshed.events[0]?.name).toBe('Second');
		expect(calls).toHaveLength(2);
	});
});

function storeOptions(maxStaleMs: number): TicketmasterStoreOptions {
	return { maxStaleMs, staleOnError: 'reads', now: Date.now, keep: true, ownsCache: true };
}

describe('a stored miss', () => {
	const down = (): Promise<never> => Promise.reject(new Error('down'));

	it('never answers a failure: not on the first failed read and not on the second', async () => {
		const store = createTicketmasterStore(createMemoryCache(), storeOptions(24 * HOUR));
		const isMiss = (value: string[]): boolean => value.length === 0;
		await store.cached('k', HOUR, async () => [], { kind: 'event', isMiss });
		vi.setSystemTime(NOW + 2 * HOUR);
		await expect(store.cached('k', HOUR, down, { kind: 'event', isMiss })).rejects.toThrow('down');
		await expect(store.cached('k', HOUR, down, { kind: 'event', isMiss })).rejects.toThrow('down');
		vi.setSystemTime(NOW + 2 * HOUR + 60_000);
		await expect(store.cached('k', HOUR, down, { kind: 'event', isMiss })).rejects.toThrow('down');
		await expect(store.cached('k', HOUR, down, { kind: 'event', isMiss, refresh: true })).rejects.toThrow(
			'down',
		);
	});

	it('never answers a failure when it is a stored null, on any read', async () => {
		const store = createTicketmasterStore(createMemoryCache(), storeOptions(24 * HOUR));
		await store.cached<string | null>('k', HOUR, async () => null, { kind: 'event' });
		await expect(
			store.cached<string | null>('k', HOUR, down, { kind: 'event', refresh: true }),
		).rejects.toThrow('down');
		vi.setSystemTime(NOW + 2 * HOUR);
		await expect(store.cached<string | null>('k', HOUR, down, { kind: 'event' })).rejects.toThrow('down');
		await expect(store.cached<string | null>('k', HOUR, down, { kind: 'event' })).rejects.toThrow('down');
	});

	it('still lets a stored value answer, and re-checks its age on every read', async () => {
		const store = createTicketmasterStore(createMemoryCache(), storeOptions(3 * HOUR));
		await store.cached('k', HOUR, async () => ['x'], { kind: 'event' });
		vi.setSystemTime(NOW + 2 * HOUR);
		expect((await store.cached('k', HOUR, down, { kind: 'event' })).value).toEqual(['x']);
		expect(await store.cached('k', HOUR, down, { kind: 'event' })).toEqual({
			value: ['x'],
			fromNetwork: false,
		});
		// Inside the cache's hold after that failure, yet past the bound: the copy is refused.
		vi.setSystemTime(NOW + 3 * HOUR + 1000);
		await expect(store.cached('k', HOUR, down, { kind: 'event' })).rejects.toThrow('down');
	});

	it('is an empty candidate list on the second failed resolve too', async () => {
		const { client, calls } = testClient(
			firstThen(respond(200, attractionsBody([])), () => respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		expect(await settle(client.resolveAttraction({ name: 'Nova Lark' }))).toBeNull();
		vi.setSystemTime(NOW + 25 * HOUR);
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(settle(client.resolveAttraction({ name: 'Nova Lark' }))).rejects.toMatchObject({
				status: 500,
			});
		}
		expect(calls).toHaveLength(4);
	});

	it('is an empty list, an empty page, an empty keyword result and an all-zero tally', async () => {
		let down = false;
		const { client } = testClient(
			({ path }) => {
				if (down) return respond(500, {});
				if (path === '/attractions.json') return respond(200, attractionsBody([]));
				return respond(200, path === '/venues.json' ? venuesBody([]) : eventsBody([]));
			},
			{ retry: { attempts: 1 } },
		);
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		const reads: [string, () => Promise<unknown>][] = [
			['getEventsByVenue', () => client.getEventsByVenue('V1')],
			['searchEvents', () => client.searchEvents({ countryCode: 'DE' })],
			['getEventsForArtist', () => client.getEventsForArtist({ name: 'Nova Lark' })],
			['countEventsByVenue', () => client.countEventsByVenue(['V1'])],
			['searchVenuesNear', () => client.searchVenuesNear(near)],
		];
		for (const [, read] of reads) await settle(read());
		down = true;
		vi.setSystemTime(NOW + 7 * HOUR);
		for (const [name, read] of reads) {
			await expect(settle(read()), name).rejects.toMatchObject({ status: 500 });
			await expect(settle(read()), `${name}, second read`).rejects.toMatchObject({ status: 500 });
		}
	});
});

describe('configuration in cache keys', () => {
	const IMAGES = [
		{ url: 'https://img.example/a.jpg', width: 2048, height: 1152, ratio: '16_9' },
		{ url: 'https://img.example/b.jpg', width: 300, height: 200, ratio: '3_2' },
	];

	it('keeps answers trimmed by one image selection away from a client with another', async () => {
		const cache = createMemoryCache();
		const route: Router = ({ path }) => {
			if (path === '/events.json') return respond(200, eventsBody([rawEvent({ images: IMAGES })]));
			if (path.startsWith('/events/')) return respond(200, rawEvent({ id: 'E9', images: IMAGES }));
			if (path === '/venues.json') return respond(200, venuesBody([rawVenue({ images: IMAGES })]));
			if (path.startsWith('/venues/')) return respond(200, rawVenue({ images: IMAGES }));
			return respond(200, rawAttraction({ images: IMAGES }));
		};
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		const bare = testClient(route, { cache, images: 'none' });
		const full = testClient(route, { cache });
		const picked = testClient(route, { cache, images: [{ maxWidth: 400 }] });
		for (const { client } of [bare, full, picked]) {
			const counts = [
				(await settle(client.getEventsByVenue('V1'))).events[0]?.images.length,
				(await settle(client.searchEvents({ countryCode: 'DE' }))).items[0]?.images.length,
				(await settle(client.getEvent('E9')))?.images.length,
				(await settle(client.searchVenuesNear(near))).items[0]?.images.length,
				(await settle(client.getVenue('V1')))?.images.length,
				(await settle(client.getAttraction('A1')))?.images.length,
				(await settle(client.getEventsForArtist({ name: 'Nova Lark' }))).events[0]?.images.length,
			];
			const expected = client === bare.client ? 0 : client === full.client ? 2 : 1;
			expect(counts).toEqual(Array.from({ length: 7 }, () => expected));
		}
		// An equal selection shares the entries.
		const again = testClient(route, { cache, images: [{ maxWidth: 400, prefer: 'largest' }] });
		await settle(again.client.getEventsByVenue('V1'));
		expect(again.calls).toHaveLength(0);
	});

	it('keeps a tally counted with one collapse setting away from a client with another', async () => {
		const cache = createMemoryCache();
		const route: Router = () =>
			respond(
				200,
				eventsBody([
					rawEvent({ id: 'S', venue: rawVenue({ id: 'V7' }) }),
					rawEvent({
						id: 'U',
						name: 'Nova Lark - Tidewater Tour | VIP',
						venue: rawVenue({ id: 'V7' }),
					}),
				]),
			);
		const raw = testClient(route, { cache, collapseUpsells: false });
		const folded = testClient(route, { cache });
		expect(await settle(raw.client.countEventsByVenue(['V7']))).toMatchObject({ counts: { V7: 2 } });
		expect(await settle(folded.client.countEventsByVenue(['V7']))).toMatchObject({ counts: { V7: 1 } });
		// The number next to a venue equals the length of its list.
		expect((await settle(folded.client.getEventsByVenue('V7'))).events).toHaveLength(1);
		expect((await settle(raw.client.getEventsByVenue('V7'))).events).toHaveLength(2);

		const samePolicy = testClient(route, { cache, collapseUpsells: true });
		expect(await settle(samePolicy.client.countEventsByVenue(['V7']))).toMatchObject({
			counts: { V7: 1 },
		});
		expect(samePolicy.calls).toHaveLength(0);
	});

	it('keeps the answers of one API root away from a client on another', async () => {
		const cache = createMemoryCache();
		const fetchOf = (name: string) => vi.fn(async () => respond(200, eventsBody([rawEvent({ name })])));
		const options = { apiKey: API_KEY, cache, rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 } };
		const live = fetchOf('Live');
		const staging = fetchOf('Staging');
		const one = createTicketmasterClient({ ...options, fetch: live });
		const two = createTicketmasterClient({
			...options,
			fetch: staging,
			baseUrl: 'https://staging.example/v2/',
		});
		expect((await settle(one.getEventsByVenue('V1'))).events[0]?.name).toBe('Live');
		expect((await settle(two.getEventsByVenue('V1'))).events[0]?.name).toBe('Staging');
		expect(staging).toHaveBeenCalledTimes(1);

		// The same root, spelled with or without the trailing slash, shares the entries.
		const third = fetchOf('Third');
		const three = createTicketmasterClient({
			...options,
			fetch: third,
			baseUrl: 'https://staging.example/v2',
		});
		expect((await settle(three.getEventsByVenue('V1'))).events[0]?.name).toBe('Staging');
		expect(third).not.toHaveBeenCalled();
	});
});

describe('TTL configuration', () => {
	it('refuses more than 24 h for anything that holds Event Content', () => {
		const over = 24 * HOUR + 1;
		for (const ttl of [
			{ eventsMs: over },
			{ eventMs: over },
			{ searchMs: over },
			{ emptyArtistEventsMs: over },
			// The terms do not say whether a venue record is Event Content: the ceiling applies.
			{ venuesMs: over },
		]) {
			expect(() => createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), ttl })).toThrow(
				ConfigError,
			);
		}
		expect(() =>
			createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), ttl: { maxStaleMs: over } }),
		).toThrow(ConfigError);
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: {
					maxStaleMs: 24 * HOUR,
					eventsMs: 24 * HOUR,
					eventMs: 24 * HOUR,
					searchMs: 24 * HOUR,
					emptyArtistEventsMs: 24 * HOUR,
					venuesMs: 24 * HOUR,
					// Treated by this library as not being Event Content: no bound.
					attractionsMs: 30 * 24 * HOUR,
					attractionMissMs: 3 * 24 * HOUR,
				},
			}),
		).not.toThrow();
	});

	it('reads every TTL from its `…Ms` field', async () => {
		const quartet = rawAttraction({ id: 'Q1', name: 'Quay Quartet' });
		// "Nobody" has no attraction and no keyword hit; "Quay Quartet" has no attraction and a
		// keyword hit with the act in its lineup.
		const { client, calls } = testClient(
			(request, index) => {
				const keyword = request.params.get('keyword');
				if (keyword === 'Nobody') {
					return request.path === '/attractions.json'
						? respond(200, attractionsBody([]))
						: respond(200, eventsBody([]));
				}
				if (keyword === 'Quay Quartet') {
					return request.path === '/attractions.json'
						? respond(200, attractionsBody([]))
						: respond(200, eventsBody([rawEvent({ id: 'Q-E1', attractions: [quartet] })]));
				}
				return anything(request, index);
			},
			{
				ttl: {
					eventMs: 1000,
					venuesMs: 2000,
					attractionsMs: 3000,
					searchMs: 4000,
					eventsMs: 5000,
					attractionMissMs: 6000,
					emptyArtistEventsMs: 7000,
				},
			},
		);
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		// [ttl, read, the path whose requests count]
		const reads: [number, () => Promise<unknown>, string?][] = [
			[1000, () => client.getEvent('E1')],
			[2000, () => client.getVenue('V1')],
			[2000, () => client.searchVenuesNear(near)],
			[3000, () => client.resolveAttraction({ name: 'Nova Lark', mbid: MBID })],
			[4000, () => client.searchVenues('arena')],
			[3000, () => client.getAttraction('A1')],
			[4000, () => client.searchAttractions('nova')],
			[4000, () => client.searchEvents({ keyword: 'Nova Lark' })],
			[5000, () => client.searchEvents({ countryCode: 'DE' })],
			[5000, () => client.getEventsByVenue('V1')],
			[5000, () => client.getEventsByAttraction('A1')],
			[5000, () => client.getEventsNear(near)],
			[5000, () => client.countEventsByVenue(['V1'])],
			[6000, () => client.resolveAttraction({ name: 'Nobody' })],
			[7000, () => client.getEventsForArtist({ name: 'Nobody' }), '/events.json'],
			[5000, () => client.getEventsForArtist({ name: 'Quay Quartet' }), '/events.json'],
		];
		for (const [ttl, read, path] of reads) {
			const counted = (): number =>
				calls.filter((call) => path === undefined || call.path === path).length;
			vi.setSystemTime(NOW);
			client.reset();
			const before = counted();
			await settle(read());
			vi.setSystemTime(NOW + ttl - 1);
			await settle(read());
			expect(counted() - before, `${String(ttl)} ${read.toString()}`).toBe(1);
			vi.setSystemTime(NOW + ttl + 1);
			await settle(read());
			expect(counted() - before, `${String(ttl)} ${read.toString()}`).toBe(2);
		}
	});
});

describe('onStale', () => {
	const failing = (): Router => firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {}));

	it('is called when a failed read is answered from a stored copy, with the kind, the error and the age', async () => {
		const onStale = vi.fn();
		const { client } = testClient(failing(), { retry: { attempts: 1 }, onStale });
		await settle(client.getEventsByVenue('V1'));
		expect(onStale).not.toHaveBeenCalled();
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEventsByVenue('V1'))).events).toHaveLength(1);
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(onStale.mock.calls[0]?.[0]).toMatchObject({
			provider: 'ticketmaster',
			kind: 'events:list',
			key: expect.stringMatching(/^ticketmaster:/) as unknown,
			ageMs: 4 * HOUR,
			error: { status: 500 },
		});
	});

	it('is called again for a later read the held copy answers without a request', async () => {
		const onStale = vi.fn();
		const { client, calls } = testClient(failing(), { retry: { attempts: 1 }, onStale });
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR + 60_000);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(2);
		expect(onStale).toHaveBeenCalledTimes(2);
		expect(onStale.mock.calls[1]?.[0]).toMatchObject({ kind: 'events:list', ageMs: 4 * HOUR + 60_000 });
	});

	it('is not called for a fresh hit, a failed refresh or a failure that surfaces', async () => {
		const onStale = vi.fn();
		const { client } = testClient(failing(), { retry: { attempts: 1 }, onStale });
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getEventsByVenue('V1'));
		await expect(settle(client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});
		vi.setSystemTime(NOW + 25 * HOUR);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
		expect(onStale).not.toHaveBeenCalled();
	});

	it('names the kind of a bare return: a single venue and a venue tally', async () => {
		const onStale = vi.fn();
		let down = false;
		const { client } = testClient(
			(request, index) => (down ? respond(500, {}) : anything(request, index)),
			{
				retry: { attempts: 1 },
				onStale,
			},
		);
		await settle(client.getVenue('V1'));
		await settle(client.countEventsByVenue(['V1']));
		down = true;
		vi.setSystemTime(NOW + 7 * HOUR);
		expect((await settle(client.getVenue('V1')))?.id).toBeDefined();
		await settle(client.countEventsByVenue(['V1']));
		expect(onStale.mock.calls.map((call) => (call[0] as { kind: string }).kind)).toEqual([
			'venue',
			'venue-counts',
		]);
	});

	it('is called when the session event index answers a failed getEvent', async () => {
		const onStale = vi.fn();
		const { client } = testClient(
			({ path }) =>
				path === '/events.json' ? respond(200, eventsBody([rawEvent()])) : respond(500, {}),
			{ retry: { attempts: 1 }, onStale },
		);
		const list = await settle(client.getEventsByVenue('V1'));
		const id = list.events[0]?.id ?? '';
		vi.setSystemTime(NOW + 5 * HOUR);
		expect((await settle(client.getEvent(id)))?.id).toBe(id);
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(onStale.mock.calls[0]?.[0]).toMatchObject({
			kind: 'event',
			ageMs: 5 * HOUR,
			error: { status: 500 },
		});
	});

	it('does not fail the read when the callback throws', async () => {
		const { client } = testClient(failing(), {
			retry: { attempts: 1 },
			onStale: () => {
				throw new Error('callback');
			},
		});
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEventsByVenue('V1'))).events).toHaveLength(1);
	});
});

describe('an invalid call argument', () => {
	it('is never answered from a stored copy: an unknown priority rejects with TypeError', async () => {
		const onStale = vi.fn();
		const { client, calls } = testClient(anything, { onStale });
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		await expect(
			settle(client.getEventsByVenue('V1', { priority: 'urgent' as never })),
		).rejects.toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(1);
		expect(onStale).not.toHaveBeenCalled();
	});
});

describe('the exported ceilings', () => {
	it('names the Event Content ceiling the configuration is checked against', () => {
		expect(TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS).toBe(24 * HOUR);
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: { eventsMs: TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS + 1 },
			}),
		).toThrow(ConfigError);
		// The message names the ceiling as the library's own, never as a figure from the terms.
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: { maxStaleMs: TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS + 1 },
			}),
		).toThrow(
			"`ttl.maxStaleMs` exceeds this library's 24-hour ceiling for Event Content (the provider's terms name no figure).",
		);
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: { eventsMs: TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS },
			}),
		).not.toThrow();
	});

	it('refuses coordinateDecimals outside 0 to 6 instead of capping it', () => {
		expect(TICKETMASTER_MAX_COORDINATE_DECIMALS).toBe(6);
		for (const coordinateDecimals of [7, 12, -1, 1.5, Number.NaN]) {
			expect(() =>
				createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), coordinateDecimals }),
			).toThrow(ConfigError);
		}
		for (const coordinateDecimals of [0, 6]) {
			expect(() =>
				createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), coordinateDecimals }),
			).not.toThrow();
		}
	});
});

describe('cache: false', () => {
	const LISTED = [
		rawEvent({ id: 'E1' }),
		rawEvent({ id: 'E2', name: 'Nova Lark - Tidewater Tour | Box Seat' }),
	];
	const route: Router = ({ path }) =>
		path === '/events.json' ? respond(200, eventsBody(LISTED)) : respond(200, rawEvent({ id: 'E1' }));

	it('keeps no keyword search: a repeat asks again, concurrent ones still share a request', async () => {
		const { client, calls } = testClient(anything, { cache: false });
		await settle(client.searchVenues('arena'));
		await settle(client.searchVenues('arena'));
		await settle(client.searchEvents({ keyword: 'Nova Lark' }));
		await settle(client.searchEvents({ keyword: 'Nova Lark' }));
		await settle(client.searchAttractions('Nova Lark'));
		await settle(client.searchAttractions('Nova Lark'));
		expect(calls).toHaveLength(6);
		await settle(Promise.all([client.searchVenues('hall'), client.searchVenues('hall')]));
		expect(calls).toHaveLength(7);
	});

	it('keeps no event index: a detail read after a list asks the API', async () => {
		const { client, calls } = testClient(route, { cache: false });
		await settle(client.getEventsByVenue('V1'));
		await settle(client.searchEvents({ venueId: 'V1' }));
		expect((await settle(client.getEvent('E1')))?.id).toBe('E1');
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events.json', '/events/E1.json']);
	});

	it('keeps no package memo and answers no failure from memory', async () => {
		let up = true;
		const { client } = testClient((request, index) => (up ? route(request, index) : respond(500, {})), {
			cache: false,
			retry: { attempts: 1 },
		});
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.packages).toHaveLength(1);
		expect((await settle(client.getEvent('E1')))?.packages).toBeUndefined();
		up = false;
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
	});
});

describe('reset()', () => {
	it('empties the default cache of the client: the next read asks again', async () => {
		const { client, calls } = testClient(anything);
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(3);
		client.reset();
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(6);
	});

	it('leaves no copy that could answer a failure afterwards', async () => {
		let up = true;
		const { client } = testClient(
			(request, index) => (up ? anything(request, index) : respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getEvent('E1'));
		client.reset();
		up = false;
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
	});

	it('removes the Ticketmaster entries of an injected cache and nothing else in it', async () => {
		const cache = createMemoryCache();
		await cache.wrap('wikidata:entity:v1:Q1', HOUR, async () => 'kept');
		const { client, calls } = testClient(anything, { cache });
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		client.reset();
		expect((await cache.peek('wikidata:entity:v1:Q1'))?.value).toBe('kept');
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		expect(calls).toHaveLength(4);
	});

	it('lets no read made after it join a request still in flight', async () => {
		let answers: { promise: Promise<FetchResponseLike> }[] = [];
		const { client, calls } = testClient(async (_request, index) => {
			const answer = answers[index];
			if (answer === undefined) throw new Error('an unexpected request');
			return answer.promise;
		});
		const reads: (() => Promise<string[]>)[] = [
			async () => (await client.getEventsByVenue('V1')).events.map((entry) => entry.id),
			async () => (await client.searchEvents({ keyword: 'Nova Lark' })).items.map((entry) => entry.id),
		];
		for (const read of reads) {
			calls.length = 0;
			const pair = [deferred<FetchResponseLike>(), deferred<FetchResponseLike>()] as const;
			answers = [...pair];
			const before = read();
			await vi.advanceTimersByTimeAsync(0);
			client.reset();
			const after = read();
			await vi.advanceTimersByTimeAsync(0);
			expect(calls).toHaveLength(2);
			pair[0].resolve(respond(200, eventsBody([rawEvent({ id: 'OLD' })])));
			pair[1].resolve(respond(200, eventsBody([rawEvent({ id: 'NEW' })])));
			expect(await settle(before)).toEqual(['OLD']);
			expect(await settle(after)).toEqual(['NEW']);
		}
	});

	it('keeps the quota block', async () => {
		const { client } = testClient(() =>
			throttled('QuotaViolation', { 'Rate-Limit-Reset': String(NOW + HOUR) }),
		);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ resetAtMs: NOW + HOUR });
		client.reset();
		expect(client.quotaBlockedUntil()).toBe(NOW + HOUR);
	});
});

describe('the injected clock', () => {
	it('dates the upcoming filter and every age the client keeps itself', async () => {
		let clock = Date.parse('2031-05-01T08:00:00Z');
		const { client, calls } = testClient(
			({ path }) =>
				path === '/events.json'
					? respond(200, eventsBody([rawEvent({ id: 'E1' })]))
					: respond(200, rawEvent({ id: 'E1', name: 'Single' })),
			{ now: () => clock },
		);
		await settle(client.getEventsByVenue('V1', { upcomingOnly: true }));
		expect(calls[0]?.params.get('startDateTime')).toBe('2031-05-01T08:00:00Z');
		// The index answers by the injected clock: the system clock has not moved at all.
		clock += 2 * HOUR;
		expect((await settle(client.getEvent('E1')))?.name).not.toBe('Single');
		clock += 2 * HOUR;
		expect((await settle(client.getEvent('E1')))?.name).toBe('Single');

		// The keyword memo expires by it as well.
		await settle(client.searchVenues('arena'));
		await settle(client.searchVenues('arena'));
		expect(calls).toHaveLength(3);
		clock += 3 * HOUR + 1;
		await settle(client.searchVenues('arena'));
		expect(calls).toHaveLength(4);
	});

	it('must be a function', () => {
		expect(() => createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), now: 5 as never })).toThrow(
			ConfigError,
		);
	});
});

describe('retry configuration', () => {
	it('refuses counts below one and nonsense delays', () => {
		for (const retry of [
			{ attempts: 0 },
			{ attempts: 1.5 },
			{ throttleAttempts: 0 },
			{ baseDelayMs: -1 },
			{ maxDelayMs: Number.NaN },
			{ throttleBaseDelayMs: Number.POSITIVE_INFINITY },
		]) {
			expect(
				() => createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), retry }),
				JSON.stringify(retry),
			).toThrow(ConfigError);
		}
	});

	it('sends a throttled request `throttleAttempts` times and caps each wait at `maxDelayMs`', async () => {
		const sentAt: number[] = [];
		const { client } = testClient(
			() => {
				sentAt.push(Date.now() - NOW);
				return throttled('SpikeArrestViolation');
			},
			{
				rateLimit: { requestsPerSecond: 500, minIntervalMs: 0, spikeCooldownMs: 0 },
				retry: { throttleAttempts: 3, throttleBaseDelayMs: 4000, maxDelayMs: 5000 },
			},
		);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 429 });
		// 4 s, then 8 s cut to the 5 s ceiling.
		expect(sentAt).toEqual([0, 4000, 9000]);
	});

	it('waits `baseDelayMs`, doubled per attempt and capped, before re-sending a 5xx', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		try {
			const sentAt: number[] = [];
			const { client } = testClient(
				() => {
					sentAt.push(Date.now() - NOW);
					return respond(503, {});
				},
				{ retry: { attempts: 4, baseDelayMs: 1000, maxDelayMs: 1500 } },
			);
			await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 503 });
			expect(sentAt).toEqual([0, 1000, 2500, 4000]);
		} finally {
			vi.restoreAllMocks();
		}
	});
});
