import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dedupeTicketmasterVenues, toTicketmasterVenue } from '../../src/ticketmaster/index';
import { NOW, rawVenue, recordingCache, respond, settle, testClient, venuesBody } from './fixtures';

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
			name: 'Northgate Arena',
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

describe('getVenuesNear', () => {
	it('sends the rounded point, a whole radius and the unit, and caches the page', async () => {
		const { client, calls } = testClient(() =>
			respond(200, venuesBody([rawVenue({ upcomingEvents: { _total: 12 } })])),
		);
		const page = await settle(
			client.getVenuesNear({ latitude: 52.520008, longitude: 13.404954, radius: 24.6 }, { size: 100 }),
		);
		const params = calls[0]?.params;
		expect(params?.get('geoPoint')).toBe('52.52,13.4');
		expect(params?.get('radius')).toBe('25');
		expect(params?.get('unit')).toBe('km');
		expect(params?.get('sort')).toBe('relevance,desc');
		expect(params?.get('size')).toBe('100');
		expect(page.items[0]?.upcomingEventsTotal).toBe(12);

		await settle(
			client.getVenuesNear({ latitude: 52.5199, longitude: 13.4041, radius: 25 }, { size: 100 }),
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

describe('dedupeTicketmasterVenues', () => {
	it('merges same name and city and keeps the record with the larger total', () => {
		const venues = [
			toTicketmasterVenue(rawVenue({ id: 'V1', name: 'Gloria', upcomingEvents: { _total: 2 } })),
			toTicketmasterVenue(rawVenue({ id: 'V2', name: ' gloria ', upcomingEvents: { _total: 9 } })),
			toTicketmasterVenue(rawVenue({ id: 'V3', name: 'Gloria', upcomingEvents: undefined })),
			toTicketmasterVenue(
				rawVenue({
					id: 'V4',
					name: 'Gloria',
					city: { name: 'Eastmoor' },
					upcomingEvents: { _total: 1 },
				}),
			),
			toTicketmasterVenue(
				rawVenue({ id: 'V5', name: 'Gloria Theater', upcomingEvents: { _total: 4 } }),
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
