import { vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import type { Cache, FetchLike, FetchResponseLike } from '../../src/core/index';
import { createTicketmasterClient } from '../../src/ticketmaster/index';
import type {
	TicketmasterClient,
	TicketmasterClientConfig,
	TicketmasterEvent,
} from '../../src/ticketmaster/index';
import type {
	TicketmasterRawAttraction,
	TicketmasterRawEvent,
	TicketmasterRawVenue,
} from '../../src/ticketmaster/raw';
import { toTicketmasterEvent } from '../../src/ticketmaster/transform';
import { fakeResponse } from '../core/helpers';

// Everything here is invented: ids, names, places.

export const API_KEY = 'synthetic-key-7f3a9c';
export const BASE_URL = 'https://app.ticketmaster.com/discovery/v2';
/** Hex letters in both ids: a lower-casing or a digits-only pattern must show in the tests. */
export const MBID = '1a1a1a1a-2b2b-4c3c-8d4d-5e5e5e5e5e5e';
export const OTHER_MBID = '9f9f9f9f-8e8e-4d7d-8c6c-5b5b5b5b5b5b';
/** The clock every client test starts at. */
export const NOW = Date.parse('2027-01-10T12:00:00Z');

export function rawVenue(overrides: Partial<TicketmasterRawVenue> = {}): TicketmasterRawVenue {
	return {
		id: 'V1',
		name: 'Northgate Arena',
		url: 'https://tickets.example/venue/northgate-arena-tickets/V1',
		timezone: 'Europe/Berlin',
		postalCode: '10115',
		city: { name: 'Harborview' },
		country: { name: 'Germany', countryCode: 'DE' },
		address: { line1: '1 Quay Street' },
		location: { latitude: '52.5', longitude: '13.4' },
		...overrides,
	};
}

export function rawAttraction(overrides: Partial<TicketmasterRawAttraction> = {}): TicketmasterRawAttraction {
	return {
		id: 'A1',
		name: 'Nova Lark',
		url: 'https://tickets.example/artist/A1',
		classifications: [
			{ primary: true, segment: { name: 'Music' }, genre: { name: 'Pop' }, subGenre: { name: 'Pop' } },
		],
		upcomingEvents: { _total: 3 },
		...overrides,
	};
}

export interface RawEventShortcuts {
	/** Replaces the embedded lineup. */
	attractions?: TicketmasterRawAttraction[];
	/** Replaces the embedded venue; `null` removes it. */
	venue?: TicketmasterRawVenue | null;
}

export function rawEvent(
	overrides: Partial<TicketmasterRawEvent> & RawEventShortcuts = {},
): TicketmasterRawEvent {
	const { attractions, venue, ...rest } = overrides;
	return {
		id: 'E1',
		name: 'Nova Lark - Tidewater Tour',
		url: 'https://tickets.example/event/E1',
		dates: {
			start: { localDate: '2027-03-05', localTime: '20:00:00', dateTime: '2027-03-05T19:00:00Z' },
			timezone: 'Europe/Berlin',
			status: { code: 'onsale' },
		},
		classifications: [
			{ primary: true, segment: { name: 'Music' }, genre: { name: 'Pop' }, subGenre: { name: 'Pop' } },
		],
		_embedded: {
			venues: venue === null ? [] : [venue ?? rawVenue()],
			attractions: attractions ?? [rawAttraction()],
		},
		...rest,
	};
}

/** A transformed event, for the pure functions. */
export function event(overrides: Partial<TicketmasterRawEvent> & RawEventShortcuts = {}): TicketmasterEvent {
	return toTicketmasterEvent(rawEvent(overrides));
}

export function eventsBody(events: TicketmasterRawEvent[], totalElements?: number): unknown {
	const body: Record<string, unknown> = {};
	if (events.length > 0) body._embedded = { events };
	if (totalElements !== undefined) {
		body.page = { size: events.length, totalElements, totalPages: 1, number: 0 };
	}
	return body;
}

export function attractionsBody(attractions: TicketmasterRawAttraction[]): unknown {
	return attractions.length > 0 ? { _embedded: { attractions } } : {};
}

export function venuesBody(venues: TicketmasterRawVenue[]): unknown {
	return venues.length > 0 ? { _embedded: { venues } } : {};
}

export function respond(status: number, body?: unknown, headers?: Record<string, string>): FetchResponseLike {
	return fakeResponse({ status, body, headers });
}

/** A 429 as the gateway words it. */
export function throttled(
	code: 'SpikeArrestViolation' | 'QuotaViolation',
	headers?: Record<string, string>,
): FetchResponseLike {
	return respond(
		429,
		{ fault: { faultstring: 'limit', detail: { errorcode: `policies.ratelimit.${code}` } } },
		headers,
	);
}

export interface SeenRequest {
	url: string;
	/** Path below the base URL, e.g. `/events.json`. */
	path: string;
	params: URLSearchParams;
}

export type Router = (request: SeenRequest, index: number) => FetchResponseLike | Promise<FetchResponseLike>;

export interface FakeFetch {
	fetch: FetchLike;
	calls: SeenRequest[];
}

/** A fetch answered by `router`; every call is recorded. Nothing reaches a network. */
export function fakeFetch(router: Router): FakeFetch {
	const calls: SeenRequest[] = [];
	const fetch: FetchLike = async (url) => {
		const parsed = new URL(url);
		const request: SeenRequest = {
			url,
			path: parsed.pathname.replace('/discovery/v2', ''),
			params: parsed.searchParams,
		};
		calls.push(request);
		return router(request, calls.length - 1);
	};
	return { fetch, calls };
}

export interface TestClient extends FakeFetch {
	client: TicketmasterClient;
}

/** A client on a fake fetch. The limiter is opened wide so a test's clock only moves where
 *  the test is about time; pass `rateLimit` to test pacing. */
export function testClient(router: Router, config: Partial<TicketmasterClientConfig> = {}): TestClient {
	const fake = fakeFetch(router);
	const client = createTicketmasterClient({
		apiKey: API_KEY,
		fetch: fake.fetch,
		rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 },
		...config,
		retry: { throttleBaseDelayMs: 10, ...config.retry },
	});
	return { client, ...fake };
}

/** Drives the fake timers until `promise` settles, then returns its outcome. The first turns
 *  advance no time, so a call that needs no waiting leaves the clock where it was. */
export async function settle<T>(promise: Promise<T>): Promise<T> {
	let done = false;
	const mark = (): void => {
		done = true;
	};
	promise.then(mark, mark);
	for (let turn = 0; !done; turn++) {
		if (turn > 4000) throw new Error('the promise did not settle');
		await vi.advanceTimersByTimeAsync(turn < 5 ? 0 : 250);
	}
	return promise;
}

export interface RecordingCache {
	cache: Cache;
	/** Every key `wrap` was called with. */
	keys: string[];
}

/** A memory cache that notes the keys it is asked for. */
export function recordingCache(): RecordingCache {
	const inner = createMemoryCache();
	const keys: string[] = [];
	const cache: Cache = {
		wrap: (key, ttlMs, fetcher, options) => {
			keys.push(key);
			return inner.wrap(key, ttlMs, fetcher, options);
		},
		peek: (key) => inner.peek(key),
		clear: (prefixes) => inner.clear(prefixes),
	};
	return { cache, keys };
}
