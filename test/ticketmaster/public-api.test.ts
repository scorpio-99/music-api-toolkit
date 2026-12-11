import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, createMemoryCache } from '../../src/core/index';
import type * as ErrorsModule from '../../src/ticketmaster/errors';
import {
	TicketmasterDeepPagingError,
	TicketmasterIncompleteResultError,
	TicketmasterQuotaError,
	collapseTicketmasterUpsells,
	createTicketmasterClient,
	isTicketmasterDeepPagingError,
	isTicketmasterIncompleteResultError,
	isTicketmasterNamesakeEvent,
	isTicketmasterQuotaError,
	pickTicketmasterImage,
	ticketmasterGenresConflict,
} from '../../src/ticketmaster/index';
import type { TicketmasterGenreRules } from '../../src/ticketmaster/index';
import { matchTicketmasterAttraction } from '../../src/ticketmaster/artist-match';
import { toTicketmasterAttraction } from '../../src/ticketmaster/transform';
import {
	API_KEY,
	MBID,
	NOW,
	attractionsBody,
	event,
	eventsBody,
	rawAttraction,
	rawEvent,
	respond,
	settle,
	testClient,
	venuesBody,
} from './fixtures';
import type { Router } from './fixtures';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const URL_OF_REQUEST = 'https://app.ticketmaster.com/discovery/v2/events.json';

const anything: Router = ({ path }) => {
	if (path === '/events.json') return respond(200, eventsBody([rawEvent()]));
	if (path.startsWith('/events/')) return respond(200, rawEvent());
	if (path === '/attractions.json') return respond(200, attractionsBody([rawAttraction()]));
	if (path.startsWith('/attractions/')) return respond(200, rawAttraction());
	return respond(200, venuesBody([]));
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

/** A second copy of the module's errors, as a process that loads the ESM and the CommonJS
 *  build has. */
async function secondCopy(): Promise<typeof ErrorsModule> {
	vi.resetModules();
	return import('../../src/ticketmaster/errors');
}

describe('error guards', () => {
	it('answer for their class only', () => {
		const quota = new TicketmasterQuotaError('m', { resetAtMs: NOW + HOUR, url: URL_OF_REQUEST });
		const paging = new TicketmasterDeepPagingError('m', { size: 200, page: 5 });
		const incomplete = new TicketmasterIncompleteResultError('m', { partial: [], failed: 1, total: 2 });
		expect([quota, paging, incomplete].map(isTicketmasterQuotaError)).toEqual([true, false, false]);
		expect([quota, paging, incomplete].map(isTicketmasterDeepPagingError)).toEqual([false, true, false]);
		expect([quota, paging, incomplete].map(isTicketmasterIncompleteResultError)).toEqual([
			false,
			false,
			true,
		]);
		for (const other of [new Error('m'), null, undefined, 'TicketmasterQuotaError', {}]) {
			expect(isTicketmasterQuotaError(other)).toBe(false);
		}
	});

	it('hold for an error of another copy of the package, where instanceof does not', async () => {
		const other = await secondCopy();
		const quota = new other.TicketmasterQuotaError('m', { resetAtMs: NOW + HOUR, url: URL_OF_REQUEST });
		expect(quota).not.toBeInstanceOf(TicketmasterQuotaError);
		expect(isTicketmasterQuotaError(quota)).toBe(true);
		expect(
			isTicketmasterDeepPagingError(new other.TicketmasterDeepPagingError('m', { size: 1, page: 1 })),
		).toBe(true);
		expect(
			isTicketmasterIncompleteResultError(
				new other.TicketmasterIncompleteResultError('m', { partial: [], failed: 1, total: 2 }),
			),
		).toBe(true);
	});

	it('carry the provider of the module, or the one given', () => {
		expect(new TicketmasterDeepPagingError('m', { size: 1, page: 1 }).provider).toBe('ticketmaster');
		expect(new TicketmasterDeepPagingError('m', { size: 1, page: 1, provider: 'other' }).provider).toBe(
			'other',
		);
	});
});

describe('option objects of the exported functions', () => {
	it('refuse a field the function does not read', () => {
		expect(() => pickTicketmasterImage([], { minWidht: 100 } as never)).toThrow(TypeError);
		expect(() => collapseTicketmasterUpsells([], { upselPattern: /x/ } as never)).toThrow(TypeError);
		expect(() => ticketmasterGenresConflict(['Pop'], ['Rock'], { stopWord: [] } as never)).toThrow(
			TypeError,
		);
		expect(() =>
			isTicketmasterNamesakeEvent(event(), 'Nova Lark', ['Pop'], { alias: [] } as never),
		).toThrow(TypeError);
	});

	it('take every known field, and a field left out as the default', () => {
		const rules: TicketmasterGenreRules = { stopWords: undefined, aliasGroups: [['pop', 'popmusik']] };
		expect(ticketmasterGenresConflict(['Popmusik'], ['Pop'], rules)).toBe(false);
		expect(collapseTicketmasterUpsells([event()], { dropOrphanAddOns: undefined })).toHaveLength(1);
	});

	it('a read refuses a collapse setting with a field the client does not read', async () => {
		const { client, calls } = testClient(anything);
		await expect(
			client.listEvents({ countryCode: 'DE' }, { collapseUpsells: { addonPattern: /x/ } as never }),
		).rejects.toThrow(TypeError);
		expect(calls).toHaveLength(0);
	});
});

describe('page sizes', () => {
	it('outside 1..200 or not whole are refused before any request', async () => {
		const { client, calls } = testClient(anything);
		await expect(client.searchEvents({ size: 201 })).rejects.toThrow(RangeError);
		await expect(client.listEvents({ size: 0 })).rejects.toThrow(RangeError);
		await expect(client.searchAttractions('nova', { size: 2.5 })).rejects.toThrow(RangeError);
		await expect(client.searchVenues('arena', { size: Number.NaN })).rejects.toThrow(RangeError);
		await expect(
			client.searchVenuesNear({ latitude: 52.5, longitude: 13.4, radius: 10 }, { size: 500 }),
		).rejects.toThrow(RangeError);
		expect(calls).toHaveLength(0);
	});
});

describe('the configuration', () => {
	it('reads a field set to undefined as left out, and refuses null', () => {
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				cache: undefined,
				ttl: { eventMs: undefined, attractionsMs: undefined },
				retry: { attempts: undefined },
				rateLimit: undefined,
				genreRules: { stopWords: undefined },
				onStale: undefined,
			}),
		).not.toThrow();
		expect(() =>
			createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), ttl: { eventMs: null as never } }),
		).toThrow(ConfigError);
	});

	it('a ttl of 0 stores nothing: every read is a request', async () => {
		const { client, calls } = testClient(anything, { ttl: { eventMs: 0, attractionsMs: 0 } });
		await settle(client.getEvent('E1'));
		await settle(client.getEvent('E1'));
		expect(calls.filter(({ path }) => path.startsWith('/events/'))).toHaveLength(2);
		await settle(client.getAttraction('A1'));
		await settle(client.getAttraction('A1'));
		expect(calls.filter(({ path }) => path.startsWith('/attractions/'))).toHaveLength(2);
	});

	it('ttl.attractionsMs governs a single attraction, past 24 hours', async () => {
		const { client, calls } = testClient(anything, {
			cache: createMemoryCache(),
			ttl: { attractionsMs: 3 * DAY },
		});
		await settle(client.getAttraction('A1'));
		vi.setSystemTime(NOW + 2 * DAY);
		await settle(client.getAttraction('A1'));
		expect(calls).toHaveLength(1);
		vi.setSystemTime(NOW + 3 * DAY + 1);
		await settle(client.getAttraction('A1'));
		expect(calls).toHaveLength(2);
	});
});

describe('the artist reference', () => {
	it('takes `mbid: null` as no id', async () => {
		const { client } = testClient(({ path }) =>
			path === '/attractions.json'
				? respond(
						200,
						attractionsBody([
							rawAttraction({ id: 'N1', name: 'Nova Lark', externalLinks: undefined }),
						]),
					)
				: respond(200, eventsBody([])),
		);
		await expect(
			settle(client.resolveAttraction({ name: 'Nova Lark', mbid: null })),
		).resolves.toMatchObject({
			matchedBy: 'exact-name',
		});
		await expect(client.resolveAttraction({ name: 'Nova Lark', mbid: 7 as never })).rejects.toThrow(
			TypeError,
		);
	});

	it('the matcher reads the genres from the artist', () => {
		const rapper = toTicketmasterAttraction(
			rawAttraction({
				id: 'J1',
				name: 'Vexa Lumen',
				externalLinks: undefined,
				classifications: [
					{
						primary: true,
						segment: { name: 'Music' },
						genre: { name: 'Hip-Hop/Rap' },
						subGenre: { name: 'Urban' },
					},
				],
			}),
		);
		expect(matchTicketmasterAttraction([rapper], { name: 'Vexa Lumen', genres: ['J-Pop'] })).toBeNull();
		expect(matchTicketmasterAttraction([rapper], { name: 'Vexa Lumen' })?.attraction.id).toBe('J1');
		expect(
			matchTicketmasterAttraction([rapper], { name: 'Vexa Lumen', mbid: MBID, genres: ['J-Pop'] }),
		).toBeNull();
	});
});
