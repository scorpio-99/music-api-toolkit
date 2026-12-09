import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	cacheKey,
	eventParams,
	formatDateTime,
	geoParams,
	idList,
	queryString,
} from '../../src/ticketmaster/params';
import type { EventParamDefaults } from '../../src/ticketmaster/params';
import { NOW, eventsBody, rawEvent, recordingCache, respond, settle, testClient } from './fixtures';

const DEFAULTS: EventParamDefaults = {
	locale: '*',
	segmentId: 'SEG',
	coordinateDecimals: 2,
	now: Date.parse('2027-01-10T12:00:00.789Z'),
	size: 100,
};

describe('date-time parameters', () => {
	it('carry no milliseconds', () => {
		expect(formatDateTime(Date.parse('2027-03-05T19:30:15.123Z'))).toBe('2027-03-05T19:30:15Z');
		expect(formatDateTime(new Date('2027-03-05T19:30:15.999Z'))).toBe('2027-03-05T19:30:15Z');
		const { params } = eventParams(
			{ startDateTime: DEFAULTS.now, endDateTime: new Date(DEFAULTS.now + 1500) },
			DEFAULTS,
		);
		expect(params.startDateTime).toBe('2027-01-10T12:00:00Z');
		expect(params.endDateTime).toBe('2027-01-10T12:00:02Z');
	});

	it('send now for upcomingOnly, while the cache key holds only the flag', () => {
		const built = eventParams({ attractionId: 'A1', upcomingOnly: true }, DEFAULTS);
		expect(built.params.startDateTime).toBe('2027-01-10T12:00:00Z');
		expect(built.keyParams.startDateTime).toBeUndefined();
		expect(built.keyParams.upcomingOnly).toBe('1');

		const later = eventParams(
			{ attractionId: 'A1', upcomingOnly: true },
			{ ...DEFAULTS, now: DEFAULTS.now + 60_000 },
		);
		expect(later.params.startDateTime).not.toBe(built.params.startDateTime);
		expect(cacheKey('events:list', later.keyParams)).toBe(cacheKey('events:list', built.keyParams));
	});

	it('keep an explicit start in the key and let it win over the flag', () => {
		const built = eventParams(
			{ startDateTime: DEFAULTS.now, upcomingOnly: true },
			{ ...DEFAULTS, now: 0 },
		);
		expect(built.params.startDateTime).toBe('2027-01-10T12:00:00Z');
		expect(built.keyParams).toMatchObject({ startDateTime: '2027-01-10T12:00:00Z' });
		expect(built.keyParams.upcomingOnly).toBeUndefined();
	});
});

describe('the geo filter', () => {
	it('rounds coordinates identically in the request and the key', () => {
		const built = eventParams(
			{ near: { latitude: 50.937531, longitude: 6.960279, radius: 50 } },
			DEFAULTS,
		);
		expect(built.params.geoPoint).toBe('50.94,6.96');
		expect(built.keyParams.geoPoint).toBe(built.params.geoPoint);

		// A fix a few metres away asks for the same point and shares the entry.
		const nearby = eventParams({ near: { latitude: 50.9401, longitude: 6.9649, radius: 50 } }, DEFAULTS);
		expect(nearby.params.geoPoint).toBe('50.94,6.96');
		expect(cacheKey('events:list', nearby.keyParams)).toBe(cacheKey('events:list', built.keyParams));
	});

	it('honours the configured precision', () => {
		expect(geoParams({ latitude: 50.937531, longitude: -6.960279, radius: 10 }, 1).geoPoint).toBe(
			'50.9,-7',
		);
		expect(geoParams({ latitude: -0.001, longitude: 0.001, radius: 10 }, 2).geoPoint).toBe('0,0');
	});

	it('sends the radius as a whole number of at least 1 and the unit, km by default', () => {
		expect(geoParams({ latitude: 1, longitude: 2, radius: 49.6 }, 2)).toMatchObject({
			radius: '50',
			unit: 'km',
		});
		expect(geoParams({ latitude: 1, longitude: 2, radius: 0.2 }, 2).radius).toBe('1');
		expect(geoParams({ latitude: 1, longitude: 2, radius: 30, unit: 'miles' }, 2).unit).toBe('miles');
	});

	it('refuses a point that is not a number', () => {
		expect(() => geoParams({ latitude: Number.NaN, longitude: 2, radius: 5 }, 2)).toThrow(/finite/);
	});
});

describe('id lists and the query', () => {
	it('sorts, de-duplicates and comma-joins id lists', () => {
		expect(idList(['B', 'A', ' C ', 'A', ''])).toBe('A,B,C');
		expect(idList('Z9')).toBe('Z9');
		const one = eventParams({ attractionId: ['K2', 'K1'], venueId: ['V2', 'V1'] }, DEFAULTS);
		const other = eventParams({ attractionId: ['K1', 'K2'], venueId: ['V1', 'V2'] }, DEFAULTS);
		expect(one.params).toMatchObject({ attractionId: 'K1,K2', venueId: 'V1,V2' });
		expect(cacheKey('x', one.keyParams)).toBe(cacheKey('x', other.keyParams));
	});

	it('merges extra last and makes it part of the key', () => {
		const plain = eventParams({ countryCode: 'DE', sort: 'date,asc' }, DEFAULTS);
		const extra = eventParams(
			{ countryCode: 'DE', sort: 'date,asc', extra: { classificationName: 'jazz', sort: 'name,asc' } },
			DEFAULTS,
		);
		expect(extra.params).toMatchObject({
			classificationName: 'jazz',
			sort: 'name,asc',
			countryCode: 'DE',
		});
		expect(Object.keys(extra.params).at(-1)).toBe('classificationName');
		expect(cacheKey('x', extra.keyParams)).not.toBe(cacheKey('x', plain.keyParams));
		expect(cacheKey('x', extra.keyParams)).toContain('classificationName=jazz');
	});

	it('pins the segment unless the query sets another one or null', () => {
		expect(eventParams({}, DEFAULTS).params.segmentId).toBe('SEG');
		expect(eventParams({ segmentId: 'OTHER' }, DEFAULTS).params.segmentId).toBe('OTHER');
		expect(eventParams({ segmentId: null }, DEFAULTS).params.segmentId).toBeUndefined();
		expect(eventParams({}, { ...DEFAULTS, segmentId: null }).params.segmentId).toBeUndefined();
	});

	it('clamps the page size to 1..200', () => {
		expect(eventParams({ size: 500 }, DEFAULTS).params.size).toBe('200');
		expect(eventParams({ size: 0 }, DEFAULTS).params.size).toBe('1');
		expect(eventParams({}, DEFAULTS).params.size).toBe('100');
	});

	it('percent-encodes the query and keeps the locale wildcard readable', () => {
		expect(queryString({ locale: '*', keyword: 'Nova Lark & Friends', geoPoint: '1.5,2.5' })).toBe(
			'locale=*&keyword=Nova%20Lark%20%26%20Friends&geoPoint=1.5%2C2.5',
		);
	});

	it('builds keys under the module prefix, independent of the parameter order', () => {
		expect(cacheKey('events:list', { b: '2', a: '1' })).toBe('ticketmaster:v1:events:list:a=1&b=2');
		expect(cacheKey('events:list', { a: '1', b: '2' })).toBe(cacheKey('events:list', { b: '2', a: '1' }));
	});
});

describe('requests built by the client', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('folds 120 attraction ids into 3 requests of 50, 50 and 20 sorted ids', async () => {
		const ids = Array.from({ length: 120 }, (_, index) => `K${String(1000 - index)}`);
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		await settle(client.getEventsByAttraction(ids));
		const lists = calls.map((call) => (call.params.get('attractionId') ?? '').split(','));
		expect(lists.map((list) => list.length)).toEqual([50, 50, 20]);
		expect(lists.flat()).toEqual([...ids].sort());
	});

	it('sends the rounded point and a second-precision start for an attraction query', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
		await settle(
			client.getEventsByAttraction('K1', {
				near: { latitude: 50.937531, longitude: 6.960279, radius: 75.4 },
				countryCode: 'DE',
			}),
		);
		const params = calls[0]?.params;
		expect(params?.get('geoPoint')).toBe('50.94,6.96');
		expect(params?.get('radius')).toBe('75');
		expect(params?.get('unit')).toBe('km');
		expect(params?.get('countryCode')).toBe('DE');
		expect(params?.get('sort')).toBe('date,asc');
		expect(params?.get('startDateTime')).toBe('2027-01-10T12:00:00Z');
		expect(params?.has('latlong')).toBe(false);
	});

	it('shares one cache entry between two nearby fixes and two instants', async () => {
		const recorded = recordingCache();
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])), {
			cache: recorded.cache,
		});
		await settle(
			client.getEventsNear(
				{ latitude: 50.937531, longitude: 6.960279, radius: 50 },
				{ upcomingOnly: true },
			),
		);
		vi.setSystemTime(NOW + 90_000);
		await settle(
			client.getEventsNear(
				{ latitude: 50.9401, longitude: 6.9649, radius: 50 },
				{ upcomingOnly: true },
			),
		);
		expect(calls).toHaveLength(1);
		expect(new Set(recorded.keys).size).toBe(1);
		expect(recorded.keys[0]).toContain(encodeURIComponent('50.94,6.96'));
		expect(recorded.keys[0]).not.toContain('2027-01-10');
	});
});
