import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import { TicketmasterQuotaError } from '../../src/ticketmaster/index';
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
				transientRetries: 0,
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
			ttl: { events: 60_000 },
		});
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 61_000);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(2);
	});

	it('shares one request between concurrent identical calls', async () => {
		const gate = deferred<ReturnType<typeof respond>>();
		const { client, calls } = testClient(() => gate.promise);
		const both = Promise.all([
			client.getEventsByVenue('V1'),
			client.getEventsByVenue('V1'),
			client.getEvent('E9'),
			client.getEvent('E9'),
		]);
		await vi.advanceTimersByTimeAsync(0);
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E9.json']);
		gate.resolve(respond(200, eventsBody([rawEvent()])));
		await settle(both);
		expect(calls).toHaveLength(2);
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
				transientRetries: 0,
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

	it('answers with the stored copy when the request fails, and keeps it', async () => {
		const { client, calls } = testClient(
			firstThen(respond(200, eventsBody([rawEvent({ name: 'Stored' })])), () => respond(500, {})),
			{
				transientRetries: 0,
			},
		);
		await settle(client.getEventsByVenue('V1'));
		expect((await settle(client.getEventsByVenue('V1', { refresh: true }))).events[0]?.name).toBe(
			'Stored',
		);
		expect(calls).toHaveLength(2);
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.name).toBe('Stored');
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
			{ transientRetries: 0 },
		);
		await settle(failing.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(failing.client.getEventsByVenue('V1'))).events).toHaveLength(1);

		vi.setSystemTime(NOW);
		const stalled = testClient(
			(_request, index) =>
				index === 0 ? respond(200, eventsBody([rawEvent()])) : deferred<never>().promise,
			{
				transientRetries: 0,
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
			{ transientRetries: 0 },
		);
		expect(await settle(expired.client.getEvent('E1'))).toBeNull();
		vi.setSystemTime(NOW + 4 * HOUR);
		await expect(settle(expired.client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });

		// A fresh one, skipped by a refresh that fails.
		vi.setSystemTime(NOW);
		const fresh = testClient(
			firstThen(respond(404, {}), () => respond(500, {})),
			{ transientRetries: 0 },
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
			{ transientRetries: 0 },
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
		const single = testClient(
			firstThen(respond(200, rawEvent({ id: 'E1' })), () => respond(500, {})),
			{ transientRetries: 0 },
		);
		await settle(single.client.getEvent('E1'));
		single.client.reset();
		vi.setSystemTime(NOW + 4 * HOUR);
		expect(await settle(single.client.getEvent('E1'))).toMatchObject({ id: 'E1' });

		vi.setSystemTime(NOW);
		const resolve = testClient(
			firstThen(respond(200, attractionsBody([rawAttraction()])), () => respond(500, {})),
			{
				transientRetries: 0,
				staleIfErrorMs: 30 * 24 * HOUR,
			},
		);
		await settle(resolve.client.resolveAttraction({ name: 'Nova Lark' }));
		expect(
			(await settle(resolve.client.resolveAttraction({ name: 'Nova Lark' }, { refresh: true })))
				?.attraction.id,
		).toBe('A1');
	});

	it('does not answer from a copy older than staleIfErrorMs', async () => {
		const { client } = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{ transientRetries: 0 },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 24 * HOUR + 60_000);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });

		vi.setSystemTime(NOW);
		const short = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{
				transientRetries: 0,
				staleIfErrorMs: 4 * HOUR,
			},
		);
		await settle(short.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 3.5 * HOUR);
		expect((await settle(short.client.getEventsByVenue('V1'))).events).toHaveLength(1);
		vi.setSystemTime(NOW + 4.5 * HOUR);
		await expect(settle(short.client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
	});

	it('never answers from a stored copy with staleIfErrorMs: 0', async () => {
		const { client } = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
			{
				transientRetries: 0,
				staleIfErrorMs: 0,
			},
		);
		await settle(client.getEventsByVenue('V1'));
		await expect(settle(client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});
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
		await settle(client.getVenuesNear(near));
		await settle(client.getVenue('V1'));
		await settle(client.resolveAttraction({ name: 'Nova Lark', mbid: MBID }));
		await settle(client.getEventsForArtist({ name: 'The Harbor Lights' }));

		expect(new Set(recorded.keys).size).toBeGreaterThanOrEqual(12);
		for (const key of recorded.keys) {
			expect(key.startsWith('ticketmaster:v1:'), key).toBe(true);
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
