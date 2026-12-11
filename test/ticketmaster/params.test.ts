import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketmasterDeepPagingError, createTicketmasterClient } from '../../src/ticketmaster/index';
import type {
	TicketmasterCollapseUpsellOptions,
	TicketmasterImageSelection,
} from '../../src/ticketmaster/index';
import {
	DEFAULT_BASE_URL,
	createTicketmasterKeys,
	eventParams,
	formatTicketmasterDateTime,
	geoParams,
} from '../../src/ticketmaster/params';
import { queryString } from '../../src/core/internal';
import type { EventParamDefaults, TicketmasterParams } from '../../src/ticketmaster/params';
import { NOW, eventsBody, rawEvent, recordingCache, respond, settle, testClient } from './fixtures';

const DEFAULTS: EventParamDefaults = {
	locale: '*',
	segmentId: 'SEG',
	coordinateDecimals: 2,
	now: Date.parse('2027-01-10T12:00:00.789Z'),
	size: 100,
};

const STANDARD = { baseUrl: DEFAULT_BASE_URL, images: 'all', collapseUpsells: true } as const;

/** A key of a client with the default settings. */
function cacheKey(scope: string, params: TicketmasterParams): string {
	return createTicketmasterKeys(STANDARD).key(scope, params);
}

/** How an image selection shows in a key. */
function imagesSignature(images: TicketmasterImageSelection): string {
	return createTicketmasterKeys({ ...STANDARD, images }).imageKey('x', {});
}

/** How a collapse setting shows in a key. */
function collapseSignature(collapseUpsells: boolean | TicketmasterCollapseUpsellOptions): string {
	return createTicketmasterKeys({ ...STANDARD, collapseUpsells }).collapseKey('x', {});
}

/** `extra` as the query builder checks it. */
function assertExtraParams(extra: Readonly<Record<string, string>>): void {
	eventParams({ extra }, DEFAULTS);
}

describe('date-time parameters', () => {
	it('carry no milliseconds', () => {
		expect(formatTicketmasterDateTime(Date.parse('2027-03-05T19:30:15.123Z'))).toBe(
			'2027-03-05T19:30:15Z',
		);
		expect(formatTicketmasterDateTime(new Date('2027-03-05T19:30:15.999Z'))).toBe('2027-03-05T19:30:15Z');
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
		expect(built.keyParams['~upcoming']).toBe('1');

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
		expect(built.keyParams['~upcoming']).toBeUndefined();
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

	it('refuses a point that is not a number with a RangeError', () => {
		expect(() => geoParams({ latitude: Number.NaN, longitude: 2, radius: 5 }, 2)).toThrow(/finite/);
		expect(() => geoParams({ latitude: Number.NaN, longitude: 2, radius: 5 }, 2)).toThrow(RangeError);
		for (const longitude of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(() => geoParams({ latitude: 50.94, longitude, radius: 5 }, 2), String(longitude)).toThrow(
				RangeError,
			);
		}
		expect(() => geoParams({ latitude: 1, longitude: 2, radius: Number.POSITIVE_INFINITY }, 2)).toThrow(
			RangeError,
		);
	});
});

describe('id lists and the query', () => {
	it('sorts, de-duplicates and comma-joins id lists', () => {
		expect(eventParams({ attractionId: ['B', 'A', ' C ', 'A', ''] }, DEFAULTS).params.attractionId).toBe(
			'A,B,C',
		);
		expect(eventParams({ venueId: 'Z9' }, DEFAULTS).params.venueId).toBe('Z9');
		const one = eventParams({ attractionId: ['K2', 'K1'], venueId: ['V2', 'V1'] }, DEFAULTS);
		const other = eventParams({ attractionId: ['K1', 'K2'], venueId: ['V1', 'V2'] }, DEFAULTS);
		expect(one.params).toMatchObject({ attractionId: 'K1,K2', venueId: 'V1,V2' });
		expect(cacheKey('x', one.keyParams)).toBe(cacheKey('x', other.keyParams));
	});

	it('merges extra last and makes it part of the key', () => {
		const plain = eventParams({ countryCode: 'DE', sort: 'date,asc' }, DEFAULTS);
		const extra = eventParams(
			{ countryCode: 'DE', sort: 'date,asc', extra: { classificationName: 'jazz', dmaId: '7' } },
			DEFAULTS,
		);
		expect(extra.params).toMatchObject({
			classificationName: 'jazz',
			dmaId: '7',
			sort: 'date,asc',
			countryCode: 'DE',
		});
		expect(Object.keys(extra.params).at(-1)).toBe('dmaId');
		expect(cacheKey('x', extra.keyParams)).not.toBe(cacheKey('x', plain.keyParams));
		expect(cacheKey('x', extra.keyParams)).toContain('classificationName=jazz');
	});

	it('pins the segment unless the query sets another one or null', () => {
		expect(eventParams({}, DEFAULTS).params.segmentId).toBe('SEG');
		expect(eventParams({ segmentId: 'OTHER' }, DEFAULTS).params.segmentId).toBe('OTHER');
		expect(eventParams({ segmentId: null }, DEFAULTS).params.segmentId).toBeUndefined();
		expect(eventParams({}, { ...DEFAULTS, segmentId: null }).params.segmentId).toBeUndefined();
	});

	it('refuses a page size outside 1..200 or not whole, and takes the default when it is left out', () => {
		for (const size of [500, 201, 0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => eventParams({ size }, DEFAULTS)).toThrow(RangeError);
		}
		expect(eventParams({ size: 200 }, DEFAULTS).params.size).toBe('200');
		expect(eventParams({ size: 1 }, DEFAULTS).params.size).toBe('1');
		expect(eventParams({}, DEFAULTS).params.size).toBe('100');
		expect(eventParams({ size: undefined }, DEFAULTS).params.size).toBe('100');
	});

	it('percent-encodes the query and keeps the locale wildcard readable', () => {
		expect(queryString({ locale: '*', keyword: 'Nova Lark & Friends', geoPoint: '1.5,2.5' })).toBe(
			'locale=*&keyword=Nova%20Lark%20%26%20Friends&geoPoint=1.5%2C2.5',
		);
	});

	it('builds keys under the module prefix, independent of the parameter order', () => {
		expect(cacheKey('events:list', { b: '2', a: '1' })).toBe('ticketmaster:events:list:v1:a=1&b=2');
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

describe('extra parameters', () => {
	const RESERVED = [
		'apikey',
		'size',
		'page',
		'locale',
		'segmentId',
		'sort',
		'keyword',
		'attractionId',
		'venueId',
		'geoPoint',
		'latlong',
		'radius',
		'unit',
		'countryCode',
		'startDateTime',
		'endDateTime',
	];

	it('refuses every name the client sets itself, in any casing, with a TypeError', () => {
		for (const name of RESERVED) {
			for (const spelled of [name, name.toUpperCase(), ` ${name} `]) {
				expect(() => assertExtraParams({ [spelled]: '1' }), spelled).toThrow(TypeError);
			}
		}
	});

	it('refuses an empty name and a value that is not a string', () => {
		expect(() => assertExtraParams({ '': 'x' })).toThrow(TypeError);
		expect(() => assertExtraParams({ dmaId: 7 as never })).toThrow(TypeError);
		expect(() => assertExtraParams({ classificationName: 'jazz', dmaId: '7' })).not.toThrow();
	});

	describe('through the client', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('cannot pass the deep-paging cap: nothing is sent', async () => {
			const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
			await expect(
				settle(client.searchEvents({ extra: { page: '9', size: '200' } })),
			).rejects.toBeInstanceOf(TypeError);
			await expect(settle(client.listEvents({ extra: { size: '200' } }))).rejects.toBeInstanceOf(
				TypeError,
			);
			await expect(settle(client.listEvents({ extra: { Page: '9' } }))).rejects.toBeInstanceOf(
				TypeError,
			);
			expect(calls).toHaveLength(0);
			// The typed fields still meet the cap.
			await expect(settle(client.searchEvents({ size: 200, page: 5 }))).rejects.toBeInstanceOf(
				TicketmasterDeepPagingError,
			);
			expect(calls).toHaveLength(0);
		});

		it('cannot replace the API key', async () => {
			const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
			await expect(settle(client.searchEvents({ extra: { apikey: 'other' } }))).rejects.toBeInstanceOf(
				TypeError,
			);
			await expect(settle(client.listEvents({ extra: { APIKEY: 'other' } }))).rejects.toBeInstanceOf(
				TypeError,
			);
			expect(calls).toHaveLength(0);
		});

		it('still sends a parameter the type does not model', async () => {
			const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
			await settle(client.searchEvents({ extra: { classificationName: 'jazz' } }));
			expect(calls[0]?.params.get('classificationName')).toBe('jazz');
		});
	});
});

describe('configuration in cache keys', () => {
	it('gives equal selections equal text and different ones different text', () => {
		expect(imagesSignature('all')).toBe('ticketmaster:x:v1:~images=all');
		expect(imagesSignature('none')).toBe('ticketmaster:x:v1:~images=none');
		expect(imagesSignature([{ minWidth: 300 }])).toBe(
			imagesSignature([{ minWidth: 300, maxWidth: Number.POSITIVE_INFINITY, prefer: 'largest' }]),
		);
		expect(imagesSignature([{ ratio: '16_9' }])).toBe(imagesSignature([{ ratio: ['16_9'] }]));
		const distinct = [
			imagesSignature('all'),
			imagesSignature('none'),
			imagesSignature([]),
			imagesSignature([{ minWidth: 300 }]),
			imagesSignature([{ minWidth: 301 }]),
			imagesSignature([{ minWidth: 300, maxWidth: 900 }]),
			imagesSignature([{ minWidth: 300, ratio: '16_9' }]),
			imagesSignature([{ minWidth: 300, ratio: ['16_9', '3_2'] }]),
			imagesSignature([{ minWidth: 300, prefer: 'smallest' }]),
			imagesSignature([{ minWidth: 300, excludeFallback: true }]),
			imagesSignature([{ minWidth: 300 }, { minWidth: 300 }]),
		];
		expect(new Set(distinct).size).toBe(distinct.length);
	});

	it('tells the collapse settings apart', () => {
		const distinct = [
			collapseSignature(true),
			collapseSignature(false),
			collapseSignature({}),
			collapseSignature({ dropOrphanAddOns: false }),
			collapseSignature({ upsellPattern: /vip/i }),
			collapseSignature({ upsellPattern: /vip/ }),
			collapseSignature({ addOnPattern: /vip/i }),
		];
		expect(new Set(distinct).size).toBe(distinct.length);
	});

	it('keeps the default root out of the key and a credential of another root too', () => {
		const settings = { images: 'all', collapseUpsells: true } as const;
		const standard = createTicketmasterKeys({
			...settings,
			baseUrl: 'https://app.ticketmaster.com/discovery/v2',
		});
		expect(standard.key('venue', { id: 'V1' })).toBe('ticketmaster:venue:v1:id=V1');
		expect(standard.imageKey('venue', { id: 'V1' })).toBe('ticketmaster:venue:v1:id=V1&~images=all');
		expect(standard.collapseKey('venue-counts', { venueId: 'V1' })).toBe(
			'ticketmaster:venue-counts:v1:venueId=V1&~collapse=on',
		);

		const proxied = createTicketmasterKeys({
			...settings,
			baseUrl: 'https://user:hunter2@proxy.example/tm?token=hunter3',
		});
		const key = proxied.key('venue', { id: 'V1' });
		expect(key).not.toBe(standard.key('venue', { id: 'V1' }));
		expect(key).toContain(encodeURIComponent('https://proxy.example/tm'));
		expect(key).not.toContain('hunter');
	});

	it('puts a configured base URL into every key the client asks for, and never the key', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		try {
			const recorded = recordingCache();
			const fetch = vi.fn(async () => respond(200, eventsBody([rawEvent()])));
			const client = createTicketmasterClient({
				apiKey: 'synthetic-key',
				baseUrl: 'https://proxy.example/tm',
				fetch,
				cache: recorded.cache,
				rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
			});
			await settle(client.getEventsByVenue('V1'));
			await settle(client.countEventsByVenue(['V1']));
			expect(recorded.keys.length).toBeGreaterThanOrEqual(2);
			for (const key of recorded.keys) {
				expect(key).toContain(`~base=${encodeURIComponent('https://proxy.example/tm')}`);
				expect(key).not.toContain('synthetic-key');
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it('refuses a base URL that carries a credential, so none can reach a key or a request', () => {
		expect(() =>
			createTicketmasterClient({
				apiKey: 'synthetic-key',
				baseUrl: 'https://user:hunter2@proxy.example/tm',
			}),
		).toThrow(/user name or password/);
	});
});

describe('what the image selection key holds', () => {
	it("tells outOfBand 'none' from 'nearest': two clients on one cache keep their own answers", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		try {
			const recorded = recordingCache();
			const images = [{ url: 'https://img.example/w640.jpg', width: 640, height: 360 }];
			const fetch = vi.fn(async () => respond(200, rawEvent({ images })));
			const common = { apiKey: 'synthetic-key', fetch, cache: recorded.cache };
			const nearest = createTicketmasterClient({ ...common, images: [{ maxWidth: 300 }] });
			const none = createTicketmasterClient({
				...common,
				images: [{ maxWidth: 300, outOfBand: 'none' }],
			});
			expect((await settle(nearest.getEvent('E1')))?.images).toHaveLength(1);
			expect((await settle(none.getEvent('E1')))?.images).toHaveLength(0);
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('the key parts the client writes itself', () => {
	it('cannot be posed by an extra parameter', () => {
		expect(() => eventParams({ venueId: 'V1', extra: { '~upcoming': '1' } }, DEFAULTS)).toThrow(
			TypeError,
		);
		expect(() => eventParams({ venueId: 'V1', extra: { ' ~images': 'all' } }, DEFAULTS)).toThrow(
			TypeError,
		);
	});

	it('keep an upcoming list and one with an extra parameter of the same name apart', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		try {
			const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
			await settle(client.listEvents({ venueId: 'V1', upcomingOnly: true }));
			await settle(client.listEvents({ venueId: 'V1', extra: { upcomingOnly: '1' } }));
			await settle(client.listEvents({ venueId: 'V1' }, { maxItems: 100 }));
			await settle(client.listEvents({ venueId: 'V1', extra: { maxItems: '100' } }));
			expect(calls).toHaveLength(4);
		} finally {
			vi.useRealTimers();
		}
	});
});
