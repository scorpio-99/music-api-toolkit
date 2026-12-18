import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError, RateLimitError, TimeoutError, createMemoryCache } from '../../src/core/index';
import {
	TicketmasterDeepPagingError,
	TicketmasterIncompleteResultError,
	TicketmasterQuotaError,
} from '../../src/ticketmaster/index';
import type { TicketmasterRawEvent } from '../../src/ticketmaster/raw';
import { deferred } from '../core/helpers';
import {
	NOW,
	event,
	eventsBody,
	pagelessEventsBody,
	rawAttraction,
	rawEvent,
	rawVenue,
	recordingCache,
	respond,
	settle,
	testClient,
	throttled,
} from './fixtures';
import type { Router } from './fixtures';

function manyIds(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `K${String(1000 + index)}`);
}

function page(prefix: string, count: number): TicketmasterRawEvent[] {
	return Array.from({ length: count }, (_, index) => rawEvent({ id: `${prefix}${String(index)}` }));
}

/** The standard event E1 and its box-seat sibling E2, as a list publishes them. */
const WITH_UPSELL = [
	rawEvent({ id: 'E1' }),
	rawEvent({ id: 'E2', name: 'Nova Lark - Tidewater Tour | Box Seat' }),
];

/** Lists answer with `list`; the single-event endpoint with `single` (a function of the call
 *  count of that endpoint, so a test can change the answer). */
function listAndSingle(
	list: TicketmasterRawEvent[],
	single: (call: number) => ReturnType<typeof respond>,
): Router {
	let singles = 0;
	return ({ path }) => (path === '/events.json' ? respond(200, eventsBody(list)) : single(singles++));
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('getEventsByAttraction', () => {
	it('drains pages until a short one and dedupes ids across pages', async () => {
		const { client, calls } = testClient(({ params }) => {
			const number = Number(params.get('page') ?? '0');
			const place = { totalElements: 440, size: 200, number };
			if (number === 0) return respond(200, eventsBody(page('P0-', 200), place));
			// The snapshot shifted: the first event of this page was the last of the previous.
			if (number === 1)
				return respond(200, eventsBody([rawEvent({ id: 'P0-199' }), ...page('P1-', 199)], place));
			return respond(200, eventsBody(page('P2-', 40), place));
		});
		const list = await settle(client.getEventsByAttraction(['K1', 'K2']));
		expect(calls.map((call) => call.params.get('page'))).toEqual([null, '1', '2']);
		// A list read to its end asks for the API's largest page.
		expect(
			calls.every(
				(call) => call.params.get('size') === '200' && call.params.get('attractionId') === 'K1,K2',
			),
		).toBe(true);
		expect(list.events).toHaveLength(439);
		expect(new Set(list.events.map((entry) => entry.id)).size).toBe(439);
		expect(list.truncated).toBe(false);
	});

	it('keeps the common case at one request', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()], 1)));
		const list = await settle(client.getEventsByAttraction('K1'));
		expect(calls).toHaveLength(1);
		expect(list).toMatchObject({ total: 1, truncated: false });
	});

	it('returns nothing, without a request, for no ids', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		expect(await settle(client.getEventsByAttraction([]))).toEqual({ events: [], truncated: false });
		expect(calls).toHaveLength(0);
	});

	it('returns the full list, sorted by start, when every chunk loads', async () => {
		const { client, calls } = testClient((_request, index) =>
			respond(
				200,
				eventsBody(
					index === 0
						? [
								rawEvent({
									id: 'LATE',
									dates: {
										start: { dateTime: '2027-06-01T19:00:00Z', localDate: '2027-06-01' },
									},
								}),
							]
						: [
								rawEvent({
									id: 'EARLY',
									dates: {
										start: { dateTime: '2027-02-01T19:00:00Z', localDate: '2027-02-01' },
									},
								}),
							],
				),
			),
		);
		const list = await settle(client.getEventsByAttraction(manyIds(60)));
		expect(calls).toHaveLength(2);
		expect(list.events.map((entry) => entry.id)).toEqual(['EARLY', 'LATE']);
	});

	it('reports a failed chunk as an incomplete result that carries the loaded part', async () => {
		const { client, calls } = testClient(
			(_request, index) =>
				index === 0 ? respond(200, eventsBody([rawEvent({ id: 'E1' })])) : respond(500, {}),
			{
				retry: { attempts: 1 },
			},
		);
		const error = await settle(client.getEventsByAttraction(manyIds(60))).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(TicketmasterIncompleteResultError);
		const incomplete = error as TicketmasterIncompleteResultError;
		expect(incomplete.partial.map((entry) => entry.id)).toEqual(['E1']);
		expect(incomplete).toMatchObject({ failed: 1, total: 2 });
		expect(incomplete.cause).toBeInstanceOf(HttpError);

		// The failed chunk was not stored as empty: the next call asks for it again, and only it.
		await settle(client.getEventsByAttraction(manyIds(60))).catch(() => undefined);
		expect(calls).toHaveLength(3);
	});

	it('throws the cause itself when every chunk failed: a 401 is not "no events"', async () => {
		const { client } = testClient(() => respond(401, {}));
		const error = await settle(client.getEventsByAttraction(manyIds(60))).catch(
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(HttpError);
		expect(error).not.toBeInstanceOf(TicketmasterIncompleteResultError);
		expect((error as HttpError).status).toBe(401);
	});

	it('stops at a quota error without sending the other chunks', async () => {
		const { client, calls } = testClient(() => throttled('QuotaViolation'));
		const error = await settle(client.getEventsByAttraction(manyIds(120))).catch(
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(TicketmasterQuotaError);
		expect(calls).toHaveLength(1);
	});

	it('is upcoming-only by default and can ask for everything', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		await settle(client.getEventsByAttraction('K1'));
		await settle(client.getEventsByAttraction('K1', { upcomingOnly: false }));
		expect(calls.map((call) => call.params.get('startDateTime'))).toEqual(['2027-01-10T12:00:00Z', null]);
	});
});

describe('lists', () => {
	it('keep undated events by default, sorted last, and drop them on request', async () => {
		const events = [
			rawEvent({ id: 'TBA', dates: { start: { dateTBA: true } } }),
			rawEvent({ id: 'DATED-1' }),
			rawEvent({ id: 'NO-DATES', dates: undefined }),
			rawEvent({ id: 'DATED-2', dates: { start: { localDate: '2027-04-01' } } }),
		];
		const { client, calls } = testClient(() => respond(200, eventsBody(events)));
		const all = await settle(client.getEventsByAttraction('K1'));
		expect(all.events.map((entry) => entry.id)).toEqual(['DATED-1', 'DATED-2', 'TBA', 'NO-DATES']);
		expect(all.events[2]?.start.dateUndetermined).toBe(true);

		const dated = await settle(client.getEventsByAttraction('K1', { includeUndated: false }));
		expect(dated.events.map((entry) => entry.id)).toEqual(['DATED-1', 'DATED-2']);
		// One stored list serves both option sets.
		expect(calls).toHaveLength(1);
	});

	it('fold upsell listings by default and return them as published on request', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody(WITH_UPSELL)));
		const collapsed = await settle(client.getEventsByVenue('V1'));
		expect(collapsed.events.map((entry) => entry.id)).toEqual(['E1']);
		expect(collapsed.events[0]?.packages?.[0]).toMatchObject({ id: 'E2', label: 'Box Seat' });

		const published = await settle(client.getEventsByVenue('V1', { collapseUpsells: false }));
		expect(published.events.map((entry) => entry.id)).toEqual(['E1', 'E2']);
		expect(calls).toHaveLength(1);

		const off = testClient(() => respond(200, eventsBody(WITH_UPSELL)), { collapseUpsells: false });
		expect((await settle(off.client.getEventsByVenue('V1'))).events).toHaveLength(2);
	});

	it('read events near a point by relevance in one request', async () => {
		const { client, calls } = testClient(() =>
			respond(200, eventsBody(page('N', 100), { totalElements: 340, size: 100 })),
		);
		const list = await settle(client.getEventsNear({ latitude: 50.94, longitude: 6.96, radius: 50 }));
		expect(calls).toHaveLength(1);
		const params = calls[0]?.params;
		expect(params?.get('geoPoint')).toBe('50.94,6.96');
		expect(params?.get('sort')).toBe('relevance,desc');
		expect(params?.get('size')).toBe('100');
		expect(params?.has('startDateTime')).toBe(false);
		// The total says more exist and the read stopped there.
		expect(list.truncated).toBe(true);

		// Off contract, no `page`: a full page alone says there may be more.
		const pageless = testClient(() => respond(200, pagelessEventsBody(page('N', 100))));
		const guessed = await settle(
			pageless.client.getEventsNear({ latitude: 50.94, longitude: 6.96, radius: 50 }),
		);
		expect(guessed.truncated).toBe(true);
	});

	it('read the events of a venue by date through the server-side filter', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
		await settle(client.getEventsByVenue('V1'));
		expect(calls[0]?.params.get('venueId')).toBe('V1');
		expect(calls[0]?.params.get('sort')).toBe('date,asc');
	});

	it('keep the configured image picks only', async () => {
		const images = [
			{ url: 'https://img.example/2048.jpg', width: 2048, ratio: '16_9' },
			{ url: 'https://img.example/640.jpg', width: 640, ratio: '3_2' },
		];
		const { client } = testClient(() => respond(200, eventsBody([rawEvent({ images })])), {
			images: [{ maxWidth: 700 }],
		});
		const list = await settle(client.getEventsByVenue('V1'));
		expect(list.events[0]?.images.map((image) => image.width)).toEqual([640]);
	});
});

describe('getEvent', () => {
	it('is null for 404 and 410, and for nothing else', async () => {
		for (const status of [404, 410]) {
			const { client, calls } = testClient(() => respond(status, {}));
			expect(await settle(client.getEvent('GONE'))).toBeNull();
			expect(calls[0]?.path).toBe('/events/GONE.json');
		}
	});

	it('throws on 429, 401, 500 and a timeout', async () => {
		const throttledClient = testClient(() => throttled('SpikeArrestViolation'));
		await expect(settle(throttledClient.client.getEvent('E1'))).rejects.toBeInstanceOf(RateLimitError);

		for (const status of [401, 500]) {
			const { client } = testClient(() => respond(status, {}), { retry: { attempts: 1 } });
			await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status });
		}

		const stalled = testClient(() => deferred<never>().promise, {
			timeoutMs: 2000,
			retry: { attempts: 1 },
		});
		await expect(settle(stalled.client.getEvent('E1'))).rejects.toBeInstanceOf(TimeoutError);
	});

	it('fetches a single event with the locale and without a segment', async () => {
		const { client, calls } = testClient(() => respond(200, rawEvent({ id: 'E 1' })));
		const event = await settle(client.getEvent('E 1'));
		expect(event).toMatchObject({ id: 'E 1', url: 'https://tickets.example/event/E1' });
		expect(calls[0]?.path).toBe('/events/E%201.json');
		expect(calls[0]?.params.get('locale')).toBe('*');
		expect(calls[0]?.params.has('segmentId')).toBe(false);
	});

	it('answers from the session index after a network list, without a request', async () => {
		const { client, calls } = testClient(listAndSingle([rawEvent({ id: 'E1' })], () => respond(500, {})));
		await settle(client.getEventsByVenue('V1'));
		expect(await settle(client.getEvent('E1'))).toMatchObject({ id: 'E1' });
		expect(calls.map((call) => call.path)).toEqual(['/events.json']);
	});

	it('does not let a list served from the cache replace a fresher single-event fetch', async () => {
		const { client, calls } = testClient(
			listAndSingle([rawEvent({ id: 'E1', name: 'As listed' })], () =>
				respond(200, rawEvent({ id: 'E1', name: 'As fetched later' })),
			),
		);
		await settle(client.getEventsByVenue('V1'));
		expect((await settle(client.getEvent('E1', { refresh: true })))?.name).toBe('As fetched later');
		// Served from the cache: must not write the index.
		await settle(client.getEventsByVenue('V1'));
		expect((await settle(client.getEvent('E1')))?.name).toBe('As fetched later');
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
	});

	it('asks past the index on refresh, and a failed refresh surfaces', async () => {
		const { client, calls } = testClient(
			listAndSingle([rawEvent({ id: 'E1', name: 'As listed' })], () => respond(500, {})),
			{
				retry: { attempts: 1 },
			},
		);
		await settle(client.getEventsByVenue('V1'));
		await expect(settle(client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({ status: 500 });
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
		// The indexed copy is still there for a read that does not ask for the network.
		expect((await settle(client.getEvent('E1')))?.name).toBe('As listed');
		expect(calls).toHaveLength(2);
	});

	it('lets a later list replace an earlier single fetch in the index; a failed refresh surfaces past both', async () => {
		let listed = 'Listed first';
		let singles = 0;
		const { client } = testClient(
			({ path }) => {
				if (path === '/events.json')
					return respond(200, eventsBody([rawEvent({ id: 'E1', name: listed })]));
				return singles++ === 0
					? respond(200, rawEvent({ id: 'E1', name: 'Stored copy' }))
					: respond(500, {});
			},
			{ retry: { attempts: 1 } },
		);
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getEvent('E1', { refresh: true }));
		listed = 'Listed again';
		await settle(client.getEventsByVenue('V2'));
		expect((await settle(client.getEvent('E1')))?.name).toBe('Listed again');
		await expect(settle(client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({ status: 500 });
	});

	it('drops the index entry when a refresh finds the event gone', async () => {
		const { client, calls } = testClient(listAndSingle([rawEvent({ id: 'E1' })], () => respond(404, {})));
		await settle(client.getEventsByVenue('V1'));
		expect(await settle(client.getEvent('E1', { refresh: true }))).toBeNull();
		// Not answered from the index any more; the remembered miss answers without a request.
		expect(await settle(client.getEvent('E1'))).toBeNull();
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
	});

	it('throws on a failed refresh of an event nothing is known about', async () => {
		const { client } = testClient(() => respond(500, {}), { retry: { attempts: 1 } });
		await expect(settle(client.getEvent('E1', { refresh: true }))).rejects.toMatchObject({ status: 500 });
	});
});

describe('packages on a single event', () => {
	it('come from a list that was served from the cache', async () => {
		const cache = createMemoryCache();
		const route = listAndSingle(WITH_UPSELL, () => respond(200, rawEvent({ id: 'E1' })));
		const first = testClient(route, { cache });
		await settle(first.client.getEventsByVenue('V1'));

		// A second instance on the same store: its list is a cache hit, so nothing is indexed.
		const second = testClient(route, { cache });
		await settle(second.client.getEventsByVenue('V1'));
		const event = await settle(second.client.getEvent('E1'));
		expect(second.calls.map((call) => call.path)).toEqual(['/events/E1.json']);
		expect(event?.packages?.map((entry) => entry.id)).toEqual(['E2']);
	});

	it('survive a refresh, although the single-event endpoint has none', async () => {
		const { client } = testClient(
			listAndSingle(WITH_UPSELL, () => respond(200, rawEvent({ id: 'E1', name: 'Fresh' }))),
		);
		await settle(client.getEventsByVenue('V1'));
		const event = await settle(client.getEvent('E1', { refresh: true }));
		expect(event?.name).toBe('Fresh');
		expect(event?.packages?.map((entry) => entry.id)).toEqual(['E2']);
	});

	it('reach an event fetched before any list once a list is read', async () => {
		const { client } = testClient(listAndSingle(WITH_UPSELL, () => respond(200, rawEvent({ id: 'E1' }))));
		expect((await settle(client.getEvent('E1')))?.packages).toBeUndefined();
		await settle(client.getEventsByVenue('V1'));
		expect((await settle(client.getEvent('E1')))?.packages?.map((entry) => entry.id)).toEqual(['E2']);
	});

	it('are forgotten by reset(), like the index', async () => {
		const { client, calls } = testClient(
			listAndSingle(WITH_UPSELL, () => respond(200, rawEvent({ id: 'E1' }))),
		);
		await settle(client.getEventsByVenue('V1'));
		client.reset();
		const event = await settle(client.getEvent('E1'));
		expect(calls.map((call) => call.path)).toEqual(['/events.json', '/events/E1.json']);
		expect(event?.packages).toBeUndefined();
	});
});

describe('searchEvents', () => {
	it('returns one page with the page object and indexes its events', async () => {
		const { client, calls } = testClient(() =>
			respond(200, {
				_embedded: { events: [rawEvent({ id: 'E1' })] },
				page: { size: 50, totalElements: 420, totalPages: 9, number: 2 },
			}),
		);
		const result = await settle(
			client.searchEvents({ keyword: ' Nova Lark ', size: 50, page: 2, sort: 'relevance,desc' }),
		);
		expect(result.page).toEqual({ size: 50, totalElements: 420, totalPages: 9, number: 2 });
		expect(calls[0]?.params.get('keyword')).toBe('Nova Lark');
		expect(calls[0]?.params.get('page')).toBe('2');
		expect(await settle(client.getEvent('E1'))).toMatchObject({ id: 'E1' });
		expect(calls).toHaveLength(1);
	});
});

describe('the order of a searchEvents page', () => {
	it('is the order of the API, undated events included', async () => {
		const { client } = testClient(() =>
			respond(
				200,
				eventsBody([
					rawEvent({ id: 'UNDATED', dates: { start: { dateTBA: true } } }),
					rawEvent({ id: 'LATE', dates: { start: { localDate: '2027-06-01' } } }),
					rawEvent({ id: 'EARLY', dates: { start: { localDate: '2027-03-01' } } }),
				]),
			),
		);
		const found = await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(found.items.map((entry) => entry.id)).toEqual(['UNDATED', 'LATE', 'EARLY']);
	});
});

describe('countEventsByVenue', () => {
	it('counts collapsed events per venue and reports zero for venues without events', async () => {
		const { client, calls } = testClient(() =>
			respond(
				200,
				eventsBody([
					rawEvent({ id: 'E1', venue: rawVenue({ id: 'V1' }) }),
					rawEvent({
						id: 'E2',
						name: 'Nova Lark - Tidewater Tour | VIP Packages',
						venue: rawVenue({ id: 'V1' }),
					}),
					rawEvent({
						id: 'E3',
						dates: { start: { localDate: '2027-03-09' } },
						venue: rawVenue({ id: 'V1' }),
					}),
					rawEvent({
						id: 'E4',
						venue: rawVenue({ id: 'V2' }),
						attractions: [rawAttraction({ name: 'The Harbor Lights' })],
					}),
					rawEvent({ id: 'E5', venue: rawVenue({ id: 'V-OTHER' }) }),
					rawEvent({ id: 'E6', venue: null }),
				]),
			),
		);
		expect(await settle(client.countEventsByVenue(['V2', 'V1', 'V3', 'V1']))).toEqual({
			counts: { V1: 2, V2: 1, V3: 0 },
			truncated: false,
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.params.get('venueId')).toBe('V1,V2,V3');

		// The number equals what the venue's own list returns, on the same answer: the venue
		// read of one venue gets that venue's events only.
		for (const venueId of ['V1', 'V2', 'V3']) {
			const own = await settle(client.getEventsByVenue(venueId, { upcomingOnly: true }));
			const listed = own.events.filter((entry) => entry.venue?.id === venueId);
			const counted = (await settle(client.countEventsByVenue([venueId]))).counts[venueId];
			expect(counted, venueId).toBe(listed.length);
		}
	});

	it('asks for 15 venue ids per request and caches the tally', async () => {
		const ids = Array.from({ length: 32 }, (_, index) => `V${String(100 + index)}`);
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		const { counts } = await settle(client.countEventsByVenue(ids));
		expect(calls.map((call) => (call.params.get('venueId') ?? '').split(',').length)).toEqual([
			15, 15, 2,
		]);
		expect(Object.keys(counts)).toHaveLength(32);
		await settle(client.countEventsByVenue([...ids].reverse()));
		expect(calls).toHaveLength(3);
	});

	it('answers no ids with nothing and throws instead of reporting zeros on a failure', async () => {
		const empty = testClient(() => respond(200, eventsBody([])));
		expect(await settle(empty.client.countEventsByVenue([]))).toEqual({ counts: {}, truncated: false });
		expect(empty.calls).toHaveLength(0);

		const failing = testClient(() => respond(500, {}), { retry: { attempts: 1 } });
		await expect(settle(failing.client.countEventsByVenue(['V1']))).rejects.toMatchObject({
			status: 500,
		});
	});
});

describe('countEventsByVenue: what is counted', () => {
	it('counts UPCOMING events: the request carries the start filter, the key only the flag', async () => {
		const recorded = recordingCache();
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])), {
			cache: recorded.cache,
		});
		await settle(client.countEventsByVenue(['V1']));
		expect(calls[0]?.params.get('startDateTime')).toBe('2027-01-10T12:00:00Z');
		expect(calls[0]?.params.get('sort')).toBe('date,asc');
		expect(recorded.keys[0]).toContain('~upcoming=1');
		expect(recorded.keys[0]).not.toContain('startDateTime');
	});

	it('says truncated when the deep-paging cap cut the tally, and not otherwise', async () => {
		let serial = 0;
		const full = (): ReturnType<typeof respond> =>
			respond(
				200,
				eventsBody(
					Array.from({ length: 200 }, () => rawEvent({ id: `E${String(serial++)}` })),
					5000,
				),
			);
		const capped = testClient(full);
		const tally = await settle(capped.client.countEventsByVenue(['V1']));
		// Pages of 200: the cap of 1 000 events is reached in five requests.
		expect(capped.calls).toHaveLength(5);
		expect(capped.calls.every((call) => call.params.get('size') === '200')).toBe(true);
		expect(tally.truncated).toBe(true);
		expect(tally.counts.V1).toBe(1000);
		// The stored tally keeps the flag.
		expect((await settle(capped.client.countEventsByVenue(['V1']))).truncated).toBe(true);
		expect(capped.calls).toHaveLength(5);

		const whole = testClient(() => respond(200, eventsBody([rawEvent()])));
		expect(await settle(whole.client.countEventsByVenue(['V1']))).toEqual({
			counts: { V1: 1 },
			truncated: false,
		});
	});
});

describe('duplicates', () => {
	it('are dropped across the pages of ONE drained query', async () => {
		const { client, calls } = testClient(({ params }) =>
			Number(params.get('page') ?? '0') === 0
				? respond(200, eventsBody(page('P0-', 200), { totalElements: 221, size: 200 }))
				: // The snapshot shifted between the two requests.
					respond(
						200,
						eventsBody([rawEvent({ id: 'P0-199' }), ...page('P1-', 20)], {
							totalElements: 221,
							size: 200,
							number: 1,
						}),
					),
		);
		const list = await settle(client.getEventsByVenue('V1', { collapseUpsells: false }));
		expect(calls).toHaveLength(2);
		expect(list.events).toHaveLength(220);
		expect(new Set(list.events.map((entry) => entry.id)).size).toBe(220);
	});

	it('are dropped across the chunks of an attraction list', async () => {
		// An event with attractions in both chunks comes back from both requests.
		const { client, calls } = testClient((_request, index) =>
			respond(200, eventsBody([rawEvent({ id: 'SHARED' }), rawEvent({ id: `OWN-${String(index)}` })])),
		);
		const list = await settle(client.getEventsByAttraction(manyIds(60), { collapseUpsells: false }));
		expect(calls).toHaveLength(2);
		expect(list.events.map((entry) => entry.id).sort()).toEqual(['OWN-0', 'OWN-1', 'SHARED']);
	});
});

describe('date order', () => {
	const instant = (id: string, dateTime: string): TicketmasterRawEvent =>
		rawEvent({ id, dates: { start: { dateTime, localDate: dateTime.slice(0, 10) } } });
	const dayOnly = (id: string, localDate: string): TicketmasterRawEvent =>
		rawEvent({ id, dates: { start: { localDate } } });
	// As a server could order them: the date-only event behind the evening of its own day.
	// The instants are far enough from midnight to hold in every time zone the suite runs in.
	const SHUFFLED = [
		instant('EVENING-0306', '2027-03-06T23:00:00Z'),
		dayOnly('DAY-0306', '2027-03-06'),
		rawEvent({ id: 'TBA', dates: { start: { dateTBA: true } } }),
		instant('EVENING-0305', '2027-03-05T02:00:00Z'),
	];
	const SORTED = ['EVENING-0305', 'DAY-0306', 'EVENING-0306', 'TBA'];

	it('is compareTicketmasterEventsByStart for a single-request attraction list', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody(SHUFFLED)));
		const list = await settle(client.getEventsByAttraction('K1', { collapseUpsells: false }));
		expect(calls).toHaveLength(1);
		expect(list.events.map((entry) => entry.id)).toEqual(SORTED);
	});

	it('is compareTicketmasterEventsByStart for a venue list and any list asked for by date', async () => {
		const { client } = testClient(() => respond(200, eventsBody(SHUFFLED)));
		const options = { collapseUpsells: false };
		expect(
			(await settle(client.getEventsByVenue('V1', options))).events.map((entry) => entry.id),
		).toEqual(SORTED);
		expect(
			(await settle(client.listEvents({ countryCode: 'DE', sort: 'date,asc' }, options))).events.map(
				(entry) => entry.id,
			),
		).toEqual(SORTED);
	});

	it("stays the server's for every other sort, with the undated events last", async () => {
		const { client } = testClient(() => respond(200, eventsBody(SHUFFLED)));
		const kept = ['EVENING-0306', 'DAY-0306', 'EVENING-0305', 'TBA'];
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		const options = { collapseUpsells: false };
		expect((await settle(client.getEventsNear(near, options))).events.map((entry) => entry.id)).toEqual(
			kept,
		);
		expect(
			(await settle(client.getEventsByVenue('V1', { ...options, sort: 'name,asc' }))).events.map(
				(entry) => entry.id,
			),
		).toEqual(kept);
		expect(
			(await settle(client.listEvents({ countryCode: 'DE' }, options))).events.map((entry) => entry.id),
		).toEqual(kept);
	});
});

describe('error classes', () => {
	it('take a message and an options object', () => {
		const quota = new TicketmasterQuotaError('spent', {
			resetAtMs: NOW + 1000,
			url: 'https://app.ticketmaster.com/discovery/v2/events.json?apikey=synthetic',
			code: 'policies.ratelimit.QuotaViolation',
		});
		expect(quota).toBeInstanceOf(RateLimitError);
		expect(quota).toMatchObject({
			name: 'TicketmasterQuotaError',
			message: 'spent',
			provider: 'ticketmaster',
			status: 429,
			resetAtMs: NOW + 1000,
			url: 'https://app.ticketmaster.com/discovery/v2/events.json',
			code: 'policies.ratelimit.QuotaViolation',
		});

		const paging = new TicketmasterDeepPagingError('too deep', { size: 200, page: 5 });
		expect(paging).toMatchObject({
			name: 'TicketmasterDeepPagingError',
			message: 'too deep',
			provider: 'ticketmaster',
			size: 200,
			page: 5,
		});

		const cause = new Error('last failure');
		const partial = [event({ id: 'E1' })];
		const incomplete = new TicketmasterIncompleteResultError('1 of 2 failed', {
			partial,
			failed: 1,
			total: 2,
			cause,
		});
		expect(incomplete).toMatchObject({
			name: 'TicketmasterIncompleteResultError',
			message: '1 of 2 failed',
			provider: 'ticketmaster',
			failed: 1,
			total: 2,
		});
		expect(incomplete.partial).toBe(partial);
		expect(incomplete.cause).toBe(cause);
	});

	it('are thrown by the client with their fields set', async () => {
		const { client } = testClient(
			(_request, index) => (index === 0 ? respond(200, eventsBody([rawEvent()])) : respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		const incomplete = (await settle(
			client.getEventsByAttraction(manyIds(60)).catch((error: unknown) => error),
		)) as TicketmasterIncompleteResultError;
		expect(incomplete).toBeInstanceOf(TicketmasterIncompleteResultError);
		expect(incomplete).toMatchObject({ failed: 1, total: 2, cause: { status: 500 } });
		expect(incomplete.message).toContain('1 of 2');
		expect(incomplete.partial).toHaveLength(1);

		const paging = (await settle(
			client.searchEvents({ size: 200, page: 5 }).catch((error: unknown) => error),
		)) as TicketmasterDeepPagingError;
		expect(paging).toBeInstanceOf(TicketmasterDeepPagingError);
		expect(paging).toMatchObject({ size: 200, page: 5 });
		expect(paging.message).toContain('page 5 at size 200');
	});
});

describe('maxItems on the attraction path', () => {
	it('asks for that many events, as listEvents does, and returns no more', async () => {
		const { client, calls } = testClient(({ params }) =>
			respond(200, eventsBody(page('E', Number(params.get('size'))), 300)),
		);
		const list = await settle(client.getEventsByAttraction('A1', { maxItems: 5 }));
		expect(calls[0]?.params.get('size')).toBe('5');
		expect(list.events).toHaveLength(5);
		expect(list.truncated).toBe(true);

		const viaArtist = await settle(
			client.getEventsForArtist({ name: 'Nova Lark', attractionId: 'A2' }, { maxItems: 5 }),
		);
		expect(calls.at(-1)?.params.get('size')).toBe('5');
		expect(viaArtist.events).toHaveLength(5);
	});
});

describe('total of an attraction list', () => {
	it('is the total of the one request for 50 ids or fewer', async () => {
		const { client } = testClient(() => respond(200, eventsBody([rawEvent()], 1)));
		expect((await settle(client.getEventsByAttraction(manyIds(50)))).total).toBe(1);
	});

	it('is left out across several requests, whose totals overlap', async () => {
		// The same event belongs to attractions in both requests: their totals add up to 2.
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent({ id: 'SHARED' })], 1)));
		const list = await settle(client.getEventsByAttraction(manyIds(60)));
		expect(calls).toHaveLength(2);
		expect(list.events.map((entry) => entry.id)).toEqual(['SHARED']);
		expect(list.total).toBeUndefined();
	});
});

describe('a page with more records than were asked for', () => {
	it('is cut to its size, and the walk goes on as after a full page', async () => {
		const single = testClient(() => respond(200, eventsBody(page('X', 5))));
		const found = await settle(single.client.searchEvents({ countryCode: 'DE', size: 2 }));
		expect(found.items.map((entry) => entry.id)).toEqual(['X0', 'X1']);

		const walked = testClient((_request, index) =>
			respond(200, eventsBody(page(`P${String(index)}-`, index === 0 ? 5 : 1), 9)),
		);
		const list = await settle(walked.client.listEvents({ countryCode: 'DE', size: 2 }));
		expect(list.events.map((entry) => entry.id)).toEqual(['P0-0', 'P0-1', 'P1-0']);
		expect(walked.calls).toHaveLength(2);
	});

	it('leaves the list truncated: the records cut away were not read', async () => {
		const { client } = testClient(() => respond(200, eventsBody(page('X', 5))));
		const list = await settle(client.listEvents({ countryCode: 'DE' }, { maxItems: 2 }));
		expect(list.events.map((entry) => entry.id)).toEqual(['X0', 'X1']);
		expect(list.truncated).toBe(true);
	});
});

describe('a page with a record that is not an object', () => {
	it('still counts as a full page: the next page is read', async () => {
		const full = [...page('P0-', 199), null] as unknown as TicketmasterRawEvent[];
		const { client, calls } = testClient(({ params }) =>
			params.get('page') === null
				? respond(200, eventsBody(full, { totalElements: 203, size: 200 }))
				: respond(200, eventsBody(page('P1-', 3), { totalElements: 203, size: 200, number: 1 })),
		);
		const list = await settle(client.listEvents({ venueId: 'V1' }));
		expect(calls).toHaveLength(2);
		expect(list.events).toHaveLength(202);
		expect(list.truncated).toBe(false);
	});
});

describe('countEventsByVenue: an event at several venues', () => {
	it('is credited to every asked venue it names, as getEventsByVenue would list it there', async () => {
		const shared = rawEvent({ id: 'E1' });
		shared._embedded = { ...shared._embedded, venues: [rawVenue({ id: 'VA' }), rawVenue({ id: 'VB' })] };
		const { client } = testClient(() => respond(200, eventsBody([shared])));
		const { counts } = await settle(client.countEventsByVenue(['VA', 'VB', 'VC']));
		expect(counts).toEqual({ VA: 1, VB: 1, VC: 0 });
	});

	it('answers exactly the asked ids, whatever ids the response names', async () => {
		const odd = rawEvent({ id: 'E1' });
		odd._embedded = {
			...odd._embedded,
			venues: [
				rawVenue({ id: 'constructor' }),
				rawVenue({ id: 'toString' }),
				rawVenue({ id: '__proto__' }),
			],
		};
		const { client } = testClient(() => respond(200, eventsBody([odd])));
		const { counts } = await settle(client.countEventsByVenue(['V1', '__proto__']));
		expect(Object.keys(counts).sort()).toEqual(['V1', '__proto__']);
		expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(counts, '__proto__')?.value).toBe(1);
		expect(Object.hasOwn(counts, 'constructor')).toBe(false);
	});
});
