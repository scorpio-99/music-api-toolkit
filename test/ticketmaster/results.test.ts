import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../src/core/index';
import { TicketmasterIncompleteResultError, createTicketmasterClient } from '../../src/ticketmaster/index';
import type { TicketmasterVenue } from '../../src/ticketmaster/index';
import {
	API_KEY,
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

const route: Router = ({ path }) => {
	if (path === '/venues.json')
		return respond(200, venuesBody([rawVenue({ id: 'V1' }), rawVenue({ id: 'V2' })]));
	if (path === '/attractions.json') return respond(200, attractionsBody([rawAttraction()]));
	if (path.startsWith('/events/')) return respond(200, rawEvent());
	if (path.startsWith('/venues/')) return respond(200, rawVenue());
	if (path.startsWith('/attractions/')) return respond(200, rawAttraction());
	return respond(200, eventsBody([rawEvent({ id: 'E1' }), rawEvent({ id: 'E2' })]));
};

/** Every read of the client, each answered once from the network and once from what it stored. */
const READS: Record<string, (tm: ReturnType<typeof testClient>['client']) => Promise<unknown>> = {
	searchEvents: (tm: ReturnType<typeof testClient>['client']) => tm.searchEvents({ venueId: 'V1' }),
	searchEventsByKeyword: (tm: ReturnType<typeof testClient>['client']) =>
		tm.searchEvents({ keyword: 'nova' }),
	listEvents: (tm: ReturnType<typeof testClient>['client']) => tm.listEvents({ venueId: 'V1' }),
	getEventsByAttraction: (tm: ReturnType<typeof testClient>['client']) => tm.getEventsByAttraction('A1'),
	getEventsNear: (tm: ReturnType<typeof testClient>['client']) =>
		tm.getEventsNear({ latitude: 52.5, longitude: 13.4, radius: 10 }),
	getEventsByVenue: (tm: ReturnType<typeof testClient>['client']) => tm.getEventsByVenue('V1'),
	getEvent: (tm: ReturnType<typeof testClient>['client']) => tm.getEvent('E9'),
	countEventsByVenue: (tm: ReturnType<typeof testClient>['client']) => tm.countEventsByVenue(['V1']),
	searchAttractions: (tm: ReturnType<typeof testClient>['client']) => tm.searchAttractions('nova'),
	getAttraction: (tm: ReturnType<typeof testClient>['client']) => tm.getAttraction('A1'),
	searchVenues: (tm: ReturnType<typeof testClient>['client']) => tm.searchVenues('arena'),
	searchVenuesNear: (tm: ReturnType<typeof testClient>['client']) =>
		tm.searchVenuesNear({ latitude: 52.5, longitude: 13.4, radius: 10 }),
	getVenue: (tm: ReturnType<typeof testClient>['client']) => tm.getVenue('V1'),
	resolveAttraction: (tm: ReturnType<typeof testClient>['client']) =>
		tm.resolveAttraction({ name: 'Nova Lark' }),
	getEventsForArtist: (tm: ReturnType<typeof testClient>['client']) =>
		tm.getEventsForArtist({ name: 'Nova Lark' }),
};

describe('a result', () => {
	for (const [name, read] of Object.entries(READS)) {
		it(`of ${name} is deep-frozen, from the network and from the cache`, async () => {
			const { client } = testClient(route, { cache: recordingCache().cache });
			for (let pass = 0; pass < 2; pass++) {
				const result = await settle(read(client));
				expect(Object.isFrozen(result), `pass ${String(pass)}`).toBe(true);
				const nested = JSON.stringify(result, (_key, value: unknown) => {
					if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
						throw new Error('an unfrozen part');
					}
					return value;
				});
				expect(nested.length).toBeGreaterThan(0);
			}
		});
	}

	it('cannot be changed by one caller for the next: an in-place sort throws and the next read is intact', async () => {
		const { client, calls } = testClient(route);
		const near = { latitude: 52.5, longitude: 13.4, radius: 10 };
		const first = await settle(client.searchVenuesNear(near));
		expect(() => (first.items as TicketmasterVenue[]).reverse()).toThrow(TypeError);
		expect(() => (first.items as TicketmasterVenue[]).pop()).toThrow(TypeError);
		const second = await settle(client.searchVenuesNear(near));
		expect(second.items.map((venue) => venue.id)).toEqual(['V1', 'V2']);
		expect(calls).toHaveLength(1);
	});

	it('of a list shares its events with the event index without letting a caller change them', async () => {
		const { client, calls } = testClient(route);
		const list = await settle(client.getEventsByVenue('V1'));
		const event = list.events[0];
		expect(() => {
			(event as { name: string }).name = 'changed';
		}).toThrow(TypeError);
		const detail = await settle(client.getEvent('E1'));
		expect(detail?.name).toBe('Nova Lark - Tidewater Tour');
		expect(calls).toHaveLength(1);
	});

	it('of an incomplete list carries a frozen partial list', async () => {
		const ids = Array.from({ length: 60 }, (_, index) => `A${String(index)}`);
		const { client } = testClient(
			({ params }) =>
				(params.get('attractionId') ?? '').includes('A59')
					? respond(500, {})
					: respond(200, eventsBody([rawEvent()])),
			{ retry: { attempts: 1 } },
		);
		const error = await settle(client.getEventsByAttraction(ids)).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(TicketmasterIncompleteResultError);
		expect(Object.isFrozen((error as TicketmasterIncompleteResultError).partial)).toBe(true);
	});
});

describe('page info a response sends in the wrong shape', () => {
	it('falls back to what was asked for and to the items received, never passes strings on', async () => {
		const { client } = testClient(() =>
			respond(200, {
				_embedded: { venues: [rawVenue()] },
				page: { size: '20', totalElements: 'many', totalPages: null, number: {} },
			}),
		);
		const near = await settle(
			client.searchVenuesNear({ latitude: 52.5, longitude: 13.4, radius: 10 }, { page: 2 }),
		);
		expect(near.page).toEqual({ size: 20, totalElements: 1, totalPages: 3, number: 2 });
		for (const value of Object.values(near.page)) expect(typeof value).toBe('number');
	});
});

describe('a response whose headers cannot be read', () => {
	it('is a NetworkError that does not carry the key', async () => {
		const fetch = vi.fn(async () => ({
			ok: true,
			status: 200,
			headers: {
				get: (): string | null => {
					throw new Error(`header read failed for https://app.example/?apikey=${API_KEY}`);
				},
			},
			json: async () => eventsBody([rawEvent()]),
			text: async () => JSON.stringify(eventsBody([rawEvent()])),
		}));
		const client = createTicketmasterClient({
			apiKey: API_KEY,
			fetch,
			retry: { attempts: 1 },
			rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
		});
		const error = await settle(client.getEventsByVenue('V1')).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(NetworkError);
		const shown = `${String(error)} ${String((error as Error).cause)}`;
		expect(shown).not.toContain(API_KEY);
	});
});
