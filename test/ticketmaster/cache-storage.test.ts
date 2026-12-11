// The Ticketmaster cache: what is stored and under which key, refresh, an injected cache and
// `cache: false`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import { createTicketmasterClient } from '../../src/ticketmaster/index';
import { HOUR_MS as HOUR, deferred } from '../core/helpers';
import {
	API_KEY,
	MBID,
	NOW,
	anyEndpoint as anything,
	eventsBody,
	firstThen,
	rawAttraction,
	rawEvent,
	rawVenue,
	recordingCache,
	respond,
	settle,
	testClient,
	venuesBody,
} from './fixtures';
import type { Router } from './fixtures';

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
