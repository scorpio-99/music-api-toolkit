import { vi } from 'vitest';
import { createMemoryCache } from '../../src/core/index';
import type { Cache, CacheWrapOptions, FetchLike, FetchResponseLike, Logger } from '../../src/core/index';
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
		name: 'Quillmere Arena',
		url: 'https://tickets.example/venue/quillmere-arena-tickets/V1',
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

/** Where a list body stands in the whole result, as its `page` object says it. */
export interface PagePlace {
	/** Default: the items of this body, i.e. a result that fits into one page. */
	totalElements?: number;
	/** The page size the API echoes. Default 20, the API's default size. */
	size?: number;
	/** Zero-based. Default 0. */
	number?: number;
}

/** A Discovery list body as the API sends it: `_embedded` (left out when there is no item),
 *  `_links` and `page` (`size`, `totalElements`, `totalPages`, `number`). The href shape is
 *  unverified; the client reads neither it nor `_links`. `place` as a number is
 *  `totalElements`. */
function listBody(collection: string, items: readonly unknown[], place: PagePlace | number = {}): unknown {
	const {
		totalElements = items.length,
		size = 20,
		number = 0,
	} = typeof place === 'number' ? { totalElements: place } : place;
	return {
		...(items.length > 0 ? { _embedded: { [collection]: items } } : {}),
		_links: {
			self: { href: `/discovery/v2/${collection}.json?page=${String(number)}&size=${String(size)}` },
		},
		page: { size, totalElements, totalPages: Math.ceil(totalElements / size), number },
	};
}

export function eventsBody(events: TicketmasterRawEvent[], place?: PagePlace | number): unknown {
	return listBody('events', events, place);
}

/** Off contract: an events body without `page` and `_links`, for the client's fallbacks. */
export function pagelessEventsBody(events: TicketmasterRawEvent[]): unknown {
	return events.length > 0 ? { _embedded: { events } } : {};
}

export function attractionsBody(
	attractions: TicketmasterRawAttraction[],
	place?: PagePlace | number,
): unknown {
	return listBody('attractions', attractions, place);
}

export function venuesBody(venues: TicketmasterRawVenue[], place?: PagePlace | number): unknown {
	return listBody('venues', venues, place);
}

/** The gateway's error body for a refused key (Apigee `fault`), e.g. 401
 *  `oauth.v2.InvalidApiKey`. Observed shape; the exact strings are unverified. */
export function faultBody(errorcode: string, faultstring = 'Invalid ApiKey'): unknown {
	return { fault: { faultstring, detail: { errorcode } } };
}

/** The API's own error body (`errors[]` with `code`, `detail`, `status`), e.g. 404 `DIS1004`.
 *  Unverified: written from the API documentation's examples, not from a live answer. */
export function errorsBody(code: string, detail: string, status: number): unknown {
	return {
		errors: [{ code, detail, status: String(status), _links: { self: { href: '/discovery/v2/' } } }],
	};
}

export function respond(status: number, body?: unknown, headers?: Record<string, string>): FetchResponseLike {
	return fakeResponse({ status, body, headers });
}

/** A 429 as the gateway words it. */
export function throttled(
	code: 'SpikeArrestViolation' | 'QuotaViolation',
	headers?: Record<string, string>,
): FetchResponseLike {
	return respond(429, faultBody(`policies.ratelimit.${code}`, 'Rate limit quota violation'), headers);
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

/** A logger that keeps every line, its context as JSON. */
export function recordingLogger(): { logger: Logger; lines: string[] } {
	const lines: string[] = [];
	function record(message: string, context?: Record<string, unknown>): void {
		lines.push(`${message} ${JSON.stringify(context ?? {})}`);
	}
	return { logger: { debug: record, warn: record }, lines };
}

export interface RecordingCache {
	cache: Cache;
	/** Every key `wrap` was called with. */
	keys: string[];
	/** The options of every `wrap` call, in the order of `keys`. */
	options: (CacheWrapOptions<unknown> | undefined)[];
}

/** A memory cache that notes the keys and options it is asked for. */
export function recordingCache(): RecordingCache {
	const inner = createMemoryCache();
	const keys: string[] = [];
	const options: (CacheWrapOptions<unknown> | undefined)[] = [];
	const cache: Cache = {
		wrap: (key, ttlMs, fetcher, wrapOptions) => {
			keys.push(key);
			options.push(wrapOptions as CacheWrapOptions<unknown> | undefined);
			return inner.wrap(key, ttlMs, fetcher, wrapOptions);
		},
		peek: (key) => inner.peek(key),
		clear: (prefixes) => inner.clear(prefixes),
	};
	return { cache, keys, options };
}

/** Answers with `first` once and with `later` from then on. */
export function firstThen(
	first: ReturnType<typeof respond>,
	later: () => ReturnType<typeof respond>,
): Router {
	return (_request, index) => (index === 0 ? first : later());
}

/** Any endpoint, a plausible answer. */
export const anyEndpoint: Router = ({ path }) => {
	if (path === '/events.json') return respond(200, eventsBody([rawEvent()]));
	if (path.startsWith('/events/')) return respond(200, rawEvent());
	if (path === '/attractions.json') return respond(200, attractionsBody([rawAttraction()]));
	if (path.startsWith('/attractions/')) return respond(200, rawAttraction());
	if (path === '/venues.json') return respond(200, venuesBody([rawVenue()]));
	return respond(200, rawVenue());
};
