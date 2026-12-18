// The Ticketmaster cache: a stored copy answering a failure, a failed refresh and a stored
// miss.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import { TicketmasterQuotaError } from '../../src/ticketmaster/index';
import { createTicketmasterStore } from '../../src/ticketmaster/store';
import type { TicketmasterStoreOptions } from '../../src/ticketmaster/store';
import { HOUR_MS as HOUR, deferred } from '../core/helpers';
import {
	NOW,
	anyEndpoint as anything,
	attractionsBody,
	eventsBody,
	firstThen,
	rawAttraction,
	rawEvent,
	respond,
	settle,
	testClient,
	throttled,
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

	it('is reported with the kind of the read: candidates and keyword events of an artist', async () => {
		const onStale = vi.fn();
		let down = false;
		const { client } = testClient(
			({ path }) => {
				if (down) return respond(500, {});
				// No candidate is the artist, so the events come from the keyword search.
				return path === '/attractions.json'
					? respond(200, attractionsBody([rawAttraction({ name: 'Someone Else' })]))
					: respond(200, eventsBody([rawEvent()]));
			},
			{ retry: { attempts: 1 }, ttl: { attractionsMs: 1 * HOUR, eventsMs: 1 * HOUR }, onStale },
		);
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		down = true;
		vi.setSystemTime(NOW + 2 * HOUR);
		const stale = await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(stale.events.map((entry) => entry.id)).toEqual(['E1']);
		expect(onStale.mock.calls.map(([event]) => (event as { kind: string }).kind)).toEqual([
			'attraction-candidates',
			'artist-keyword-events',
		]);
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

	it.each([
		['inside its TTL', 1 * HOUR, 0],
		['past its TTL', 5 * HOUR, 1],
	])(
		'does not reach a plain read made beside it: the stored copy %s answers',
		async (_age, ageMs, staleAnswers) => {
			const onStale = vi.fn();
			const { client, calls } = testClient(
				firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {})),
				{ retry: { attempts: 1 }, onStale },
			);
			await settle(client.getEventsByVenue('V1'));
			vi.setSystemTime(NOW + ageMs);
			const [refreshed, plain] = await settle(
				Promise.allSettled([
					client.getEventsByVenue('V1', { refresh: true }),
					client.getEventsByVenue('V1'),
				]),
			);
			expect(refreshed).toMatchObject({ status: 'rejected', reason: { status: 500 } });
			expect(plain).toMatchObject({ status: 'fulfilled', value: { events: [{ id: 'E1' }] } });
			expect(onStale).toHaveBeenCalledTimes(staleAnswers);
			expect(calls).toHaveLength(2);
		},
	);

	it('rejects a plain read made beside it when no copy is stored: one request for both', async () => {
		const { client, calls } = testClient(() => respond(500, {}), { retry: { attempts: 1 } });
		const results = await settle(
			Promise.allSettled([
				client.getEventsByVenue('V1', { refresh: true }),
				client.getEventsByVenue('V1'),
			]),
		);
		expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
		expect(calls).toHaveLength(1);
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
