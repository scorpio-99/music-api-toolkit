import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TicketmasterDeepPagingError } from '../../src/ticketmaster/index';
import type { TicketmasterGeoCircle } from '../../src/ticketmaster/index';
import { NOW, eventsBody, rawEvent, respond, settle, testClient, venuesBody } from './fixtures';
import { rawVenue } from './fixtures';

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

function client() {
	return testClient(({ path }) =>
		path.startsWith('/venues')
			? respond(200, venuesBody([rawVenue()]))
			: respond(200, eventsBody([rawEvent()])),
	);
}

describe('an empty or blank id', () => {
	it('is a TypeError before any request, on every single-resource read', async () => {
		const { client: tm, calls } = client();
		for (const id of ['', '   ']) {
			await expect(settle(tm.getEvent(id))).rejects.toBeInstanceOf(TypeError);
			await expect(settle(tm.getVenue(id))).rejects.toBeInstanceOf(TypeError);
			await expect(settle(tm.getAttraction(id))).rejects.toBeInstanceOf(TypeError);
		}
		await expect(settle(tm.getEvent(5 as never))).rejects.toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(0);
	});

	it('is trimmed when it has content: one request and one key for " E1 " and "E1"', async () => {
		const { client: tm, calls } = testClient(() => respond(200, rawEvent()));
		await settle(tm.getEvent(' E1 '));
		await settle(tm.getEvent('E1'));
		expect(calls.map((call) => call.path)).toEqual(['/events/E1.json']);
	});

	it('names no id in an id filter: a TypeError, never a query without the filter', async () => {
		const { client: tm, calls } = client();
		await expect(settle(tm.getEventsByVenue('  '))).rejects.toBeInstanceOf(TypeError);
		await expect(settle(tm.listEvents({ attractionId: [' '] }))).rejects.toBeInstanceOf(TypeError);
		await expect(settle(tm.listEvents({ venueId: [5 as never] }))).rejects.toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(0);
	});
});

describe('text with half of a surrogate pair', () => {
	it('is a TypeError before any request, on every read that takes caller text', async () => {
		const { client: tm, calls } = client();
		const text = 'Nova \ud83d';
		const reads: [string, () => Promise<unknown>][] = [
			['searchEvents', () => tm.searchEvents({ keyword: text })],
			['listEvents', () => tm.listEvents({ keyword: text })],
			['extra', () => tm.searchEvents({ extra: { classificationName: text } })],
			['searchAttractions', () => tm.searchAttractions(text)],
			['searchVenues', () => tm.searchVenues(text)],
			['resolveAttraction', () => tm.resolveAttraction({ name: text })],
			['getEventsForArtist', () => tm.getEventsForArtist({ name: text })],
			['getEvent', () => tm.getEvent(text)],
			['getAttraction', () => tm.getAttraction(text)],
			['getVenue', () => tm.getVenue(text)],
			['getEventsByAttraction', () => tm.getEventsByAttraction(text)],
			['getEventsByVenue', () => tm.getEventsByVenue(text)],
			['countEventsByVenue', () => tm.countEventsByVenue([text])],
		];
		for (const [name, read] of reads) {
			await expect(settle(read()), name).rejects.toBeInstanceOf(TypeError);
		}
		expect(calls).toHaveLength(0);
	});
});

describe('read options', () => {
	it('refuse an unknown priority on a cache hit too', async () => {
		const { client: tm, calls } = client();
		await settle(tm.getEventsByVenue('V1'));
		await expect(
			settle(tm.getEventsByVenue('V1', { priority: 'urgent' as never })),
		).rejects.toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(1);
	});

	it('refuse an unknown field of the per-call retry, and a figure out of range', async () => {
		const { client: tm, calls } = client();
		await expect(settle(tm.getEventsByVenue('V1', { retry: { attemps: 1 } as never }))).rejects.toThrow(
			/unknown option `retry.attemps`/,
		);
		await expect(settle(tm.getEvent('E1', { retry: { attempts: 0 } }))).rejects.toBeInstanceOf(
			RangeError,
		);
		await expect(settle(tm.getEvent('E1', { retry: { maxDelayMs: -1 } }))).rejects.toBeInstanceOf(
			RangeError,
		);
		await expect(settle(tm.getEvent('E1', 'fast' as never))).rejects.toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(0);
	});
});

describe('a page number', () => {
	it('that is negative or fractional is a RangeError, not a deep-paging error, and sends nothing', async () => {
		const { client: tm, calls } = client();
		for (const page of [-1, 1.5, Number.NaN]) {
			const reads: (() => Promise<unknown>)[] = [
				() => tm.searchEvents({ keyword: 'nova', page }),
				() => tm.searchVenues('arena', { page }),
				() => tm.searchAttractions('nova', { page }),
				() => tm.searchVenuesNear({ latitude: 52.5, longitude: 13.4, radius: 10 }, { page }),
			];
			for (const read of reads) {
				const error = await settle(read()).catch((caught: unknown) => caught);
				expect(error).toBeInstanceOf(RangeError);
				expect(error).not.toBeInstanceOf(TicketmasterDeepPagingError);
			}
		}
		expect(calls).toHaveLength(0);
	});
});

describe('date options', () => {
	it('that are no valid date are a RangeError that names the option', async () => {
		const { client: tm, calls } = client();
		await expect(settle(tm.listEvents({ startDateTime: Number.NaN }))).rejects.toThrow(/`startDateTime`/);
		await expect(settle(tm.listEvents({ endDateTime: new Date('soon') }))).rejects.toThrow(
			/`endDateTime`/,
		);
		await expect(settle(tm.listEvents({ startDateTime: 1e20 }))).rejects.toBeInstanceOf(RangeError);
		expect(calls).toHaveLength(0);
	});
});

describe('a geo circle', () => {
	const bad: [string, TicketmasterGeoCircle][] = [
		['latitude 95', { latitude: 95, longitude: 13.4, radius: 10 }],
		['longitude 400', { latitude: 52.5, longitude: 400, radius: 10 }],
		['a negative radius', { latitude: 52.5, longitude: 13.4, radius: -5 }],
		['a zero radius', { latitude: 52.5, longitude: 13.4, radius: 0 }],
	];

	for (const [what, circle] of bad) {
		it(`with ${what} is a RangeError on every path, the keyword fallback included`, async () => {
			const { client: tm, calls } = client();
			await expect(settle(tm.getEventsNear(circle))).rejects.toBeInstanceOf(RangeError);
			await expect(settle(tm.searchVenuesNear(circle))).rejects.toBeInstanceOf(RangeError);
			await expect(
				settle(tm.getEventsForArtist({ name: 'Nova Lark' }, { near: circle })),
			).rejects.toBeInstanceOf(RangeError);
			expect(calls).toHaveLength(0);
		});
	}

	it('with an unknown unit is a TypeError', async () => {
		const { client: tm } = client();
		await expect(
			settle(
				tm.getEventsNear({ latitude: 52.5, longitude: 13.4, radius: 10, unit: 'parsecs' as never }),
			),
		).rejects.toBeInstanceOf(TypeError);
	});
});

describe('a country code', () => {
	it('is trimmed and upper-cased: one request and one key for "de" and "DE"', async () => {
		const { client: tm, calls } = client();
		await settle(tm.listEvents({ countryCode: ' de ' }));
		await settle(tm.listEvents({ countryCode: 'DE' }));
		expect(calls).toHaveLength(1);
		expect(calls[0]?.params.get('countryCode')).toBe('DE');

		await settle(tm.searchVenues('arena', { countryCode: 'at' }));
		expect(calls.at(-1)?.params.get('countryCode')).toBe('AT');
	});
});

describe('an artist reference', () => {
	it('without a name string is a TypeError before any request', async () => {
		const { client: tm, calls } = client();
		await expect(settle(tm.resolveAttraction({} as never))).rejects.toBeInstanceOf(TypeError);
		await expect(settle(tm.getEventsForArtist({ name: 5 } as never))).rejects.toBeInstanceOf(TypeError);
		await expect(
			settle(tm.getEventsForArtist({ name: 'Nova Lark', attractionId: 7 } as never)),
		).rejects.toBeInstanceOf(TypeError);
		await expect(
			settle(tm.resolveAttraction({ name: 'Nova Lark', genres: 'Rock' } as never)),
		).rejects.toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(0);
	});
});
