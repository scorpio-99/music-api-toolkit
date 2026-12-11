import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dedupeTicketmasterVenues } from '../../src/ticketmaster/index';
import { toTicketmasterVenue } from '../../src/ticketmaster/transform';
import { ParseError } from '../../src/core/index';
import type { TicketmasterClient } from '../../src/ticketmaster/index';
import { API_KEY, NOW, rawVenue, recordingCache, respond, settle, testClient, venuesBody } from './fixtures';

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('searchVenues', () => {
	it('passes the country code that biases the ranking', async () => {
		const { client, calls } = testClient(() => respond(200, venuesBody([rawVenue()])));
		const page = await settle(
			client.searchVenues(' arena ', { countryCode: 'DE', size: 6, sort: 'name,asc' }),
		);
		expect(calls[0]?.path).toBe('/venues.json');
		expect(calls[0]?.params.get('keyword')).toBe('arena');
		expect(calls[0]?.params.get('countryCode')).toBe('DE');
		expect(calls[0]?.params.get('size')).toBe('6');
		expect(calls[0]?.params.get('sort')).toBe('name,asc');
		expect(page.items[0]).toMatchObject({
			id: 'V1',
			name: 'Quillmere Arena',
			city: 'Harborview',
			countryCode: 'DE',
		});

		await settle(client.searchVenues('arena'));
		expect(calls[1]?.params.has('countryCode')).toBe(false);
	});

	it('throws when the search fails', async () => {
		const { client } = testClient(() => respond(500, {}), { retry: { attempts: 1 } });
		await expect(settle(client.searchVenues('arena'))).rejects.toMatchObject({ status: 500 });
	});

	it('returns an empty page for no result', async () => {
		const { client } = testClient(() => respond(200, {}));
		expect(await settle(client.searchVenues('zzzz'))).toEqual({
			items: [],
			page: { size: 20, number: 0, totalElements: 0, totalPages: 0 },
		});
	});

	it('stays in instance memory', async () => {
		const recorded = recordingCache();
		const { client, calls } = testClient(() => respond(200, venuesBody([rawVenue()])), {
			cache: recorded.cache,
		});
		await settle(client.searchVenues('arena', { countryCode: 'DE' }));
		await settle(client.searchVenues('arena', { countryCode: 'DE' }));
		expect(calls).toHaveLength(1);
		expect(recorded.keys).toEqual([]);
	});

	it('skips records without an id and keeps nameless ones', async () => {
		const { client } = testClient(() =>
			respond(
				200,
				venuesBody([rawVenue({ id: '' }), rawVenue({ id: 'V2', name: undefined, url: undefined })]),
			),
		);
		const page = await settle(client.searchVenues('arena'));
		expect(page.items.map((venue) => [venue.id, venue.name])).toEqual([['V2', undefined]]);
	});
});

describe('where a venue page is kept', () => {
	it('stores a page around a point in the injected cache, and a keyword page in instance memory only', async () => {
		const recorded = recordingCache();
		const { client, calls } = testClient(() => respond(200, venuesBody([rawVenue()])), {
			cache: recorded.cache,
		});
		await settle(client.searchVenues('arena'));
		expect(recorded.keys).toEqual([]);
		await settle(client.searchVenuesNear({ latitude: 52.5, longitude: 13.4, radius: 10 }));
		expect(recorded.keys).toHaveLength(1);
		expect(recorded.keys[0]).toContain('venues:near');

		// A second client on the same cache answers the point from it and sends the keyword again.
		const second = testClient(() => respond(200, venuesBody([rawVenue()])), { cache: recorded.cache });
		await settle(second.client.searchVenuesNear({ latitude: 52.5, longitude: 13.4, radius: 10 }));
		await settle(second.client.searchVenues('arena'));
		expect(second.calls.map((call) => call.path)).toEqual(['/venues.json']);
		expect(second.calls[0]?.params.get('keyword')).toBe('arena');
		expect(calls).toHaveLength(2);
	});
});

describe('searchVenuesNear', () => {
	it('sends the rounded point, a whole radius and the unit, and caches the page', async () => {
		const { client, calls } = testClient(() =>
			respond(200, venuesBody([rawVenue({ upcomingEvents: { _total: 12 } })])),
		);
		const page = await settle(
			client.searchVenuesNear(
				{ latitude: 52.520008, longitude: 13.404954, radius: 24.6 },
				{ size: 100 },
			),
		);
		const params = calls[0]?.params;
		expect(params?.get('geoPoint')).toBe('52.52,13.4');
		expect(params?.get('radius')).toBe('25');
		expect(params?.get('unit')).toBe('km');
		expect(params?.get('sort')).toBe('relevance,desc');
		expect(params?.get('size')).toBe('100');
		expect(page.items[0]?.upcomingEventsTotal).toBe(12);

		await settle(
			client.searchVenuesNear({ latitude: 52.5199, longitude: 13.4041, radius: 25 }, { size: 100 }),
		);
		expect(calls).toHaveLength(1);
	});
});

describe('getVenue', () => {
	it('is null on 404 and 410', async () => {
		for (const status of [404, 410]) {
			const { client, calls } = testClient(() => respond(status, {}));
			expect(await settle(client.getVenue('V404'))).toBeNull();
			expect(calls[0]?.path).toBe('/venues/V404.json');
		}
	});

	it('returns the venue and throws on other failures', async () => {
		const found = testClient(() => respond(200, rawVenue()));
		expect(await settle(found.client.getVenue('V1'))).toMatchObject({
			id: 'V1',
			latitude: 52.5,
			timezone: 'Europe/Berlin',
		});
		const failing = testClient(() => respond(403, {}));
		await expect(settle(failing.client.getVenue('V1'))).rejects.toMatchObject({ status: 403 });
	});
});

describe('a single resource whose ok answer is not a JSON object', () => {
	const MALFORMED: [string, unknown][] = [
		['null', null],
		['a string', 'gone'],
		['a number', 7],
		['an array', [rawVenue()]],
	];

	it.each(MALFORMED)('%s is a ParseError, not "gone", and is not stored', async (_name, body) => {
		const reads: Record<string, (client: TicketmasterClient) => Promise<unknown>> = {
			getVenue: (client: TicketmasterClient) => client.getVenue('V1'),
			getAttraction: (client: TicketmasterClient) => client.getAttraction('A1'),
			getEvent: (client: TicketmasterClient) => client.getEvent('E1'),
		};
		for (const [method, read] of Object.entries(reads)) {
			const { client, calls } = testClient(() => respond(200, body));
			const failure: unknown = await settle(read(client)).catch((error: unknown) => error);
			expect(failure, method).toBeInstanceOf(ParseError);
			expect((failure as ParseError).message).toMatch(/^ticketmaster: /);
			expect((failure as ParseError).url).not.toContain(API_KEY);
			// One send (a malformed body is not re-sent), and the next read asks again: nothing
			// was remembered as a miss.
			expect(calls, method).toHaveLength(1);
			await settle(read(client)).catch(() => undefined);
			expect(calls, method).toHaveLength(2);
		}
	});

	it('a list whose ok answer is not a JSON object is a ParseError, not an empty list', async () => {
		const { client } = testClient(() => respond(200, null));
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toBeInstanceOf(ParseError);
		await expect(
			settle(client.searchVenuesNear({ latitude: 1, longitude: 1, radius: 5 })),
		).rejects.toBeInstanceOf(ParseError);
	});
});

describe('dedupeTicketmasterVenues', () => {
	it('merges same name and city and keeps the record with the larger total', () => {
		const venues = [
			toTicketmasterVenue(rawVenue({ id: 'V1', name: 'Corvia', upcomingEvents: { _total: 2 } })),
			toTicketmasterVenue(rawVenue({ id: 'V2', name: ' corvia ', upcomingEvents: { _total: 9 } })),
			toTicketmasterVenue(rawVenue({ id: 'V3', name: 'Corvia', upcomingEvents: undefined })),
			toTicketmasterVenue(
				rawVenue({
					id: 'V4',
					name: 'Corvia',
					city: { name: 'Eastmoor' },
					upcomingEvents: { _total: 1 },
				}),
			),
			toTicketmasterVenue(
				rawVenue({ id: 'V5', name: 'Corvia Theater', upcomingEvents: { _total: 4 } }),
			),
		];
		expect(dedupeTicketmasterVenues(venues).map((venue) => venue.id)).toEqual(['V2', 'V4', 'V5']);
	});

	it('keeps nameless venues apart', () => {
		const venues = [
			toTicketmasterVenue(rawVenue({ id: 'V1', name: undefined, url: undefined })),
			toTicketmasterVenue(rawVenue({ id: 'V2', name: undefined, url: undefined })),
		];
		expect(dedupeTicketmasterVenues(venues)).toHaveLength(2);
	});
});

describe('dedupeTicketmasterVenues: what is one hall', () => {
	const venue = (id: string, overrides: Parameters<typeof rawVenue>[0]) =>
		toTicketmasterVenue(rawVenue({ id, name: 'Civic Center', ...overrides }));

	it('keeps same-name venues in different states or countries apart', () => {
		const illinois = venue('V1', { city: { name: 'Springfield' }, state: { stateCode: 'IL' } });
		const massachusetts = venue('V2', { city: { name: 'Springfield' }, state: { stateCode: 'MA' } });
		const abroad = venue('V3', { city: { name: 'Springfield' }, country: { countryCode: 'CA' } });
		expect(dedupeTicketmasterVenues([illinois, massachusetts, abroad]).map((entry) => entry.id)).toEqual([
			'V1',
			'V2',
			'V3',
		]);
	});

	it('keeps same-name venues without a city apart', () => {
		const one = venue('V1', { city: undefined, country: { countryCode: 'AT' } });
		const two = venue('V2', { city: undefined, country: { countryCode: 'AT' } });
		expect(dedupeTicketmasterVenues([one, two])).toHaveLength(2);
	});

	it('still merges the same hall written with other case and accents', () => {
		const one = venue('V1', {
			name: 'Stadthalle Wien',
			city: { name: 'Wien' },
			upcomingEvents: { _total: 1 },
		});
		const two = venue('V2', {
			name: 'stadthalle wien ',
			city: { name: 'WIEN' },
			upcomingEvents: { _total: 9 },
		});
		expect(dedupeTicketmasterVenues([one, two]).map((entry) => entry.id)).toEqual(['V2']);
	});
});

describe('a venue page', () => {
	it('is sent as `page` and kept under a key of its own', async () => {
		const { client, calls } = testClient(({ params }) =>
			respond(
				200,
				venuesBody([rawVenue({ id: `V-page-${params.get('page') ?? '0'}` })], {
					totalElements: 81,
					number: Number(params.get('page') ?? '0'),
				}),
			),
		);
		const near = { latitude: 52.5, longitude: 13.4, radius: 10 };
		const first = await settle(client.searchVenuesNear(near));
		const second = await settle(client.searchVenuesNear(near, { page: 2 }));
		const searched = await settle(client.searchVenues('arena', { page: 3 }));
		expect(calls.map((call) => call.params.get('page'))).toEqual([null, '2', '3']);
		expect(first.items[0]?.id).toBe('V-page-0');
		expect(second.items[0]?.id).toBe('V-page-2');
		expect(searched.items[0]?.id).toBe('V-page-3');
		expect(second.page.number).toBe(2);
	});
});
