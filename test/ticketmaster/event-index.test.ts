import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import type { TicketmasterRawEvent } from '../../src/ticketmaster/raw';
import { deferred } from '../core/helpers';
import { NOW, eventsBody, rawEvent, respond, settle, testClient, throttled } from './fixtures';
import type { Router } from './fixtures';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function withStatus(id: string, code: string): TicketmasterRawEvent {
	return rawEvent({ id, dates: { start: { localDate: '2027-03-05' }, status: { code } } });
}

/** A list of E1 (`onsale`); the single-event endpoint answers what `single` returns. */
function listThen(single: () => ReturnType<typeof respond>): Router {
	return ({ path }) =>
		path === '/events.json' ? respond(200, eventsBody([withStatus('E1', 'onsale')])) : single();
}

function ids(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `A${String(index).padStart(2, '0')}`);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('the session event index: age', () => {
	it('answers a detail read only inside the single-event TTL', async () => {
		const { client, calls } = testClient(listThen(() => respond(200, withStatus('E1', 'canceled'))));
		await settle(client.getEventsByVenue('V1'));

		vi.setSystemTime(NOW + 3 * HOUR - 1000);
		expect((await settle(client.getEvent('E1')))?.status).toBe('onsale');
		expect(calls).toHaveLength(1);

		vi.setSystemTime(NOW + 3 * HOUR);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
	});

	it('follows a configured single-event TTL, and answers nothing with 0', async () => {
		const short = testClient(
			listThen(() => respond(200, withStatus('E1', 'canceled'))),
			{ ttl: { eventMs: 60_000 } },
		);
		await settle(short.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 59_000);
		expect((await settle(short.client.getEvent('E1')))?.status).toBe('onsale');
		vi.setSystemTime(NOW + 61_000);
		expect((await settle(short.client.getEvent('E1')))?.status).toBe('canceled');

		vi.setSystemTime(NOW);
		const off = testClient(
			listThen(() => respond(200, withStatus('E1', 'canceled'))),
			{ ttl: { eventMs: 0 } },
		);
		await settle(off.client.getEventsByVenue('V1'));
		expect((await settle(off.client.getEvent('E1')))?.status).toBe('canceled');
	});

	it('does not serve a 30-day-old list entry: the request is made', async () => {
		const { client, calls } = testClient(listThen(() => respond(200, withStatus('E1', 'canceled'))));
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 30 * DAY);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect(calls).toHaveLength(2);
	});
});

describe('the session event index: a plain read beside a refresh', () => {
	it('feeds it with the answer of the refresh: the detail read after it needs no request', async () => {
		const { client, calls } = testClient(listThen(() => respond(200, withStatus('E1', 'onsale'))));
		const refreshed = client.getEventsByVenue('V1', { refresh: true });
		const detail = client.getEventsByVenue('V1').then(() => client.getEvent('E1'));
		expect((await settle(detail))?.id).toBe('E1');
		await settle(refreshed);
		expect(calls.map((call) => call.path)).toEqual(['/events.json']);
	});

	it('feeds it with the events the refresh itself leaves out', async () => {
		const { client, calls } = testClient(({ path }) =>
			path === '/events.json'
				? respond(200, eventsBody([rawEvent({ id: 'E1', dates: { start: { dateTBA: true } } })]))
				: respond(200, rawEvent({ id: 'E1' })),
		);
		const [refreshed, plain] = await settle(
			Promise.all([
				client.getEventsByVenue('V1', { refresh: true, includeUndated: false }),
				client.getEventsByVenue('V1'),
			]),
		);
		expect(refreshed.events).toHaveLength(0);
		expect(plain.events).toHaveLength(1);
		await settle(client.getEvent('E1'));
		expect(calls.map((call) => call.path)).toEqual(['/events.json']);
	});
});

describe('the session event index: size', () => {
	it('holds 2,000 events and drops the oldest beyond them', async () => {
		const { client, calls } = testClient(({ path, params }) => {
			if (path !== '/events.json') return respond(200, rawEvent({ id: 'SINGLE' }));
			const prefix = params.get('countryCode') ?? '';
			const events = Array.from({ length: 200 }, (_, index) =>
				rawEvent({ id: `${prefix}-${String(index)}` }),
			);
			return respond(200, eventsBody(events));
		});
		const countries = ['DE', 'FR', 'NL', 'BE', 'AT', 'CH', 'PL', 'DK', 'SE', 'NO'];
		for (const countryCode of countries) await settle(client.searchEvents({ countryCode, size: 200 }));
		await settle(client.getEvent('NO-199'));
		expect(calls).toHaveLength(10);

		// One page more pushes the first page out, and only that.
		await settle(client.searchEvents({ countryCode: 'FI', size: 200 }));
		await settle(client.getEvent('FR-0'));
		expect(calls).toHaveLength(11);
		await settle(client.getEvent('DE-199'));
		expect(calls.at(-1)?.path).toBe('/events/DE-199.json');
	});
});

describe('the session event index: failures', () => {
	it('answers a failed read past the TTL while the entry is inside maxStaleMs', async () => {
		const { client } = testClient(
			listThen(() => respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 23 * HOUR);
		expect((await settle(client.getEvent('E1')))?.status).toBe('onsale');
		vi.setSystemTime(NOW + 24 * HOUR + 60_000);
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
	});

	it('answers a failed read in place of an OLDER copy of the event in the cache', async () => {
		const onStale = vi.fn();
		let down = false;
		const { client } = testClient(
			({ path }) => {
				if (down) return respond(500, {});
				return path === '/events.json'
					? respond(200, eventsBody([withStatus('E1', 'canceled')]))
					: respond(200, withStatus('E1', 'onsale'));
			},
			{ retry: { attempts: 1 }, onStale },
		);
		expect((await settle(client.getEvent('E1')))?.status).toBe('onsale');
		vi.setSystemTime(NOW + 4 * HOUR);
		await settle(client.getEventsByVenue('V1'));
		down = true;
		vi.setSystemTime(NOW + 8 * HOUR);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(onStale).toHaveBeenCalledWith(expect.objectContaining({ kind: 'event', ageMs: 4 * HOUR }));
	});

	it('lets the cache hold its copy through an outage: five reads cost the requests of one', async () => {
		const onStale = vi.fn();
		let down = false;
		const { client, calls } = testClient(
			async () => {
				if (!down) return respond(200, withStatus('E1', 'onsale'));
				// A failure that takes time: the copy and the index entry of one answer age alike.
				await new Promise((resolve) => setTimeout(resolve, 1000));
				return respond(500, {});
			},
			{ onStale },
		);
		await settle(client.getEvent('E1'));
		down = true;
		vi.setSystemTime(NOW + 5 * HOUR);
		for (let read = 0; read < 5; read++) {
			expect((await settle(client.getEvent('E1')))?.status).toBe('onsale');
			await vi.advanceTimersByTimeAsync(20_000);
		}
		// The first answer, then the two sends of the first failed read.
		expect(calls).toHaveLength(3);
		expect(onStale).toHaveBeenCalledTimes(5);
	});

	it('leaves a failed read to the copy in the cache when that is the younger one', async () => {
		const onStale = vi.fn();
		let down = false;
		const { client } = testClient(
			listThen(() => (down ? respond(500, {}) : respond(200, withStatus('E1', 'canceled')))),
			{ retry: { attempts: 1 }, onStale },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		down = true;
		vi.setSystemTime(NOW + 8 * HOUR);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect(onStale).toHaveBeenCalledWith(expect.objectContaining({ kind: 'event', ageMs: 4 * HOUR }));
	});

	it('answers a spent day quota inside the bound', async () => {
		const { client } = testClient(listThen(() => throttled('QuotaViolation')));
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEvent('E1')))?.id).toBe('E1');
	});

	it('never answers after a 401 or 403, whatever the age of the entry', async () => {
		for (const status of [401, 403]) {
			for (const age of [4 * HOUR, 10 * DAY]) {
				vi.setSystemTime(NOW);
				const { client } = testClient(listThen(() => respond(status, {})));
				await settle(client.getEventsByVenue('V1'));
				vi.setSystemTime(NOW + age);
				await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status });
				await expect(settle(client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({
					status,
				});
			}
		}
	});

	it('never answers a failed refresh, also inside the TTL', async () => {
		for (const status of [401, 500]) {
			const { client, calls } = testClient(
				listThen(() => respond(status, {})),
				{ retry: { attempts: 1 } },
			);
			await settle(client.getEventsByVenue('V1'));
			await expect(settle(client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({ status });
			expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
		}
	});

	it('never answers with maxStaleMs: 0', async () => {
		const { client } = testClient(
			listThen(() => respond(500, {})),
			{ retry: { attempts: 1 }, ttl: { maxStaleMs: 0 } },
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
	});
});

describe('the session event index: fetch time', () => {
	it('keeps a fresher single fetch when a later list is partly served from the cache', async () => {
		let status = 'onsale';
		const { client, calls } = testClient(({ path, params }) => {
			if (path.startsWith('/events/')) return respond(200, withStatus('E1', status));
			const first = (params.get('attractionId') ?? '').includes('A00');
			return respond(200, eventsBody([first ? withStatus('E1', 'onsale') : rawEvent({ id: 'E2' })]));
		});
		await settle(client.getEventsByAttraction(ids(50)));
		vi.setSystemTime(NOW + 60_000);
		status = 'canceled';
		expect((await settle(client.getEvent('E1', { refresh: true })))?.status).toBe('canceled');

		// 60 ids: the first chunk of 50 is the cached entry, the second one a request.
		vi.setSystemTime(NOW + 120_000);
		const list = await settle(client.getEventsByAttraction(ids(60)));
		expect(list.events.map((entry) => entry.id).sort()).toEqual(['E1', 'E2']);
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json', '/events.json']);

		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		// The chunk that did come from the network is indexed.
		expect((await settle(client.getEvent('E2')))?.id).toBe('E2');
		expect(calls).toHaveLength(3);
	});

	it('indexes the network copy of an event that a cached chunk and a network chunk both carry', async () => {
		let name = 'First reading';
		const route: Router = ({ path }) =>
			path === '/events.json'
				? respond(200, eventsBody([rawEvent({ id: 'E1', name })]))
				: respond(500, {});
		// A second client on the same cache: the first chunk is stored, its index is empty.
		const cache = createMemoryCache();
		await settle(testClient(route, { cache }).client.getEventsByAttraction(ids(50)));
		const { client, calls } = testClient(route, { cache });
		vi.setSystemTime(NOW + 60_000);
		name = 'Second reading';
		const list = await settle(client.getEventsByAttraction(ids(60)));
		expect(list.events.map((entry) => entry.name)).toEqual(['Second reading']);
		expect((await settle(client.getEvent('E1')))?.name).toBe('Second reading');
		expect(calls.map((call) => call.path)).toEqual(['/events.json']);
	});

	it('keeps a single fetch that landed while a later chunk of a list was still loading', async () => {
		const secondChunk = deferred<ReturnType<typeof respond>>();
		const { client, calls } = testClient(({ path, params }) => {
			if (path.startsWith('/events/')) return respond(200, withStatus('E1', 'canceled'));
			return (params.get('attractionId') ?? '').includes('A00')
				? respond(200, eventsBody([withStatus('E1', 'onsale')]))
				: secondChunk.promise;
		});
		const list = client.getEventsByAttraction(ids(60));
		await vi.advanceTimersByTimeAsync(10);
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events.json']);

		// The first chunk (E1 `onsale`) is in; the list is not finished. The single event is read now.
		vi.setSystemTime(NOW + 60_000);
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');

		vi.setSystemTime(NOW + 120_000);
		secondChunk.resolve(respond(200, eventsBody([rawEvent({ id: 'E2' })])));
		await settle(list);
		// The list indexes its events on completion, each with the time ITS chunk arrived.
		expect((await settle(client.getEvent('E1')))?.status).toBe('canceled');
		expect((await settle(client.getEvent('E2')))?.id).toBe('E2');
		expect(calls).toHaveLength(3);
	});

	it('does not let a response that arrived earlier replace one that arrived later', async () => {
		let name = 'Listed';
		const { client } = testClient(({ path }) =>
			path === '/events.json'
				? respond(200, eventsBody([rawEvent({ id: 'E1', name })]))
				: respond(200, rawEvent({ id: 'E1', name: 'Single' })),
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 60_000);
		await settle(client.getEvent('E1', { refresh: true }));
		// A list read from the cache (fetched a minute before the single event) writes nothing.
		name = 'Listed again';
		await settle(client.getEventsByVenue('V1'));
		expect((await settle(client.getEvent('E1')))?.name).toBe('Single');
		// A list fetched after it does.
		vi.setSystemTime(NOW + 120_000);
		await settle(client.getEventsByVenue('V1', { refresh: true }));
		expect((await settle(client.getEvent('E1')))?.name).toBe('Listed again');
	});
});

describe('remembered packages', () => {
	it('are not attached once they are older than 24 h', async () => {
		const listed = [
			rawEvent({ id: 'E1' }),
			rawEvent({ id: 'E2', name: 'Nova Lark - Tidewater Tour | Box Seat' }),
		];
		const { client } = testClient(({ path }) =>
			path === '/events.json' ? respond(200, eventsBody(listed)) : respond(200, rawEvent({ id: 'E1' })),
		);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 23 * HOUR);
		expect((await settle(client.getEvent('E1')))?.packages).toHaveLength(1);
		vi.setSystemTime(NOW + 25 * HOUR);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toBeUndefined();
	});

	// Everything below: a package is Event Content, and its age is counted from the response
	// that carried it, whatever was read from a stored copy in between.
	const LISTED = [
		rawEvent({ id: 'E1' }),
		rawEvent({ id: 'E2', name: 'Nova Lark - Tidewater Tour | Box Seat' }),
	];

	/** Lists answer while `up()`; the single-event endpoint always does. */
	function listWhile(up: () => boolean, listed = (): TicketmasterRawEvent[] => LISTED): Router {
		return ({ path }) => {
			if (path !== '/events.json') return respond(200, rawEvent({ id: 'E1' }));
			return up() ? respond(200, eventsBody(listed())) : respond(500, {});
		};
	}

	it('are not made younger by a list answered from a stale copy', async () => {
		let up = true;
		const { client } = testClient(
			listWhile(() => up),
			{ retry: { attempts: 1 } },
		);
		await settle(client.getEventsByVenue('V1'));
		up = false;
		vi.setSystemTime(NOW + 23.9 * HOUR);
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.packages).toHaveLength(1);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toHaveLength(1);
		vi.setSystemTime(NOW + 24 * HOUR + 1);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toBeUndefined();
		vi.setSystemTime(NOW + 47 * HOUR);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toBeUndefined();
	});

	it('are not made younger by a list or a page answered from the cache', async () => {
		const { client, calls } = testClient(
			listWhile(() => true),
			{ ttl: { eventsMs: DAY } },
		);
		await settle(client.getEventsByVenue('V1'));
		await settle(client.searchEvents({ venueId: 'V1' }));
		vi.setSystemTime(NOW + 23 * HOUR);
		await settle(client.getEventsByVenue('V1'));
		await settle(client.searchEvents({ venueId: 'V1' }));
		expect(calls).toHaveLength(2);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toHaveLength(1);
		vi.setSystemTime(NOW + 46 * HOUR);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toBeUndefined();
	});

	it('carry the fetch time of a list another client stored', async () => {
		const cache = createMemoryCache();
		const route = listWhile(() => true);
		await settle(testClient(route, { cache, ttl: { eventsMs: DAY } }).client.getEventsByVenue('V1'));
		const { client, calls } = testClient(route, { cache, ttl: { eventsMs: DAY } });
		vi.setSystemTime(NOW + 23 * HOUR);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(0);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toHaveLength(1);
		vi.setSystemTime(NOW + 25 * HOUR);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages).toBeUndefined();
	});

	it('are not replaced by the older packages of a stored list', async () => {
		const cache = createMemoryCache();
		let seat = 'Box Seat';
		const route = listWhile(
			() => true,
			() => [
				rawEvent({ id: 'E1' }),
				rawEvent({ id: 'E2', name: `Nova Lark - Tidewater Tour | ${seat}` }),
			],
		);
		// Stored at the start: the venue list with the first reading.
		await settle(testClient(route, { cache }).client.getEventsByVenue('V1'));
		const { client } = testClient(route, { cache });
		vi.setSystemTime(NOW + HOUR);
		seat = 'VIP Packages';
		await settle(client.getEventsNear({ latitude: 52.5, longitude: 13.4, radius: 20 }));
		// The venue list comes from the cache and is an hour older than what the memo holds.
		expect((await settle(client.getEventsByVenue('V1'))).events[0]?.packages?.[0]?.label).toBe(
			'Box Seat',
		);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.packages?.[0]?.label).toBe(
			'VIP Packages',
		);
	});

	it('date an indexed event by its oldest part when a package came from a stored chunk', async () => {
		const cache = createMemoryCache();
		// The upsell listing is in the first chunk (stored at the start), the standard event in
		// the second one (fetched 20 h later).
		const route: Router = ({ path, params }) => {
			if (path !== '/events.json') return respond(500, {});
			const first = (params.get('attractionId') ?? '').startsWith('A00');
			return respond(200, eventsBody(first ? [LISTED[1]!] : [LISTED[0]!]));
		};
		await settle(
			testClient(route, { cache, ttl: { eventsMs: DAY } }).client.getEventsByAttraction(ids(50)),
		);
		const { client, calls } = testClient(route, {
			cache,
			retry: { attempts: 1 },
			ttl: { eventsMs: DAY, eventMs: DAY },
		});
		vi.setSystemTime(NOW + 20 * HOUR);
		const list = await settle(client.getEventsByAttraction(ids(60)));
		expect(list.events.map((entry) => entry.id)).toEqual(['E1']);
		expect(list.events[0]?.packages).toHaveLength(1);
		expect(calls).toHaveLength(1);
		// Inside the single-event TTL counted from the OLDER chunk: answered from the index.
		vi.setSystemTime(NOW + 23 * HOUR);
		expect((await settle(client.getEvent('E1')))?.packages).toHaveLength(1);
		expect(calls).toHaveLength(1);
		// 5 h after the event's own fetch, 25 h after the package's: the index does not answer.
		vi.setSystemTime(NOW + 25 * HOUR);
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
	});
});
