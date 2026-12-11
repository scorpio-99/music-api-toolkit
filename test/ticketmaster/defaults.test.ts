import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BACKOFF_MAX_DELAY_MS, DEFAULT_TIMEOUT_MS } from '../../src/core/index';
import {
	TICKETMASTER_ADDON_PATTERN,
	TICKETMASTER_DEFAULT_GENRE_RULES,
	TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS,
	TICKETMASTER_MAX_COORDINATE_DECIMALS,
	TICKETMASTER_MUSIC_SEGMENT_ID,
	TICKETMASTER_TRIBUTE_PATTERN,
	TICKETMASTER_UPSELL_PATTERN,
	TicketmasterQuotaError,
	createTicketmasterClient,
} from '../../src/ticketmaster/index';
import { resolveTicketmasterConfig } from '../../src/ticketmaster/config';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../core/helpers';
import {
	API_KEY,
	BASE_URL,
	MBID,
	NOW,
	attractionsBody,
	eventsBody,
	rawAttraction,
	rawEvent,
	rawVenue,
	respond,
	settle,
	testClient,
	throttled,
	venuesBody,
} from './fixtures';
import type { Router } from './fixtures';

// Every default of the module in one place: a changed default is a public change and must
// show here, whatever else still passes.

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('the exported constants', () => {
	it('keep their values', () => {
		expect(TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS).toBe(24 * HOUR_MS);
		expect(TICKETMASTER_MAX_COORDINATE_DECIMALS).toBe(6);
		expect(TICKETMASTER_MUSIC_SEGMENT_ID).toBe('KZFzniwnSyZfZ7v7nJ');
		expect(DEFAULT_TIMEOUT_MS).toBe(15_000);
		expect(DEFAULT_BACKOFF_MAX_DELAY_MS).toBe(10_000);
	});

	it('keep the default genre rules, word for word', () => {
		expect(TICKETMASTER_DEFAULT_GENRE_RULES).toEqual({
			discriminativeMarkers: [
				'hip-hop',
				'hip hop',
				'hiphop',
				'rap',
				'jazz',
				'classical',
				'opera',
				'k-pop',
				'j-pop',
				'latin',
				'reggaeton',
				'reggae',
				'country',
				'metal',
				'electronic',
				'dance',
				'edm',
				'house',
				'techno',
			],
			aliasGroups: [
				['rap', 'hip', 'hop', 'hiphop', 'grime', 'drill'],
				['r&b', 'rnb', 'soul', 'funk'],
				['dance', 'electronic', 'edm', 'house', 'techno', 'dubstep'],
				['latin', 'reggaeton'],
				['folk', 'songwriter', 'singer'],
				['metal', 'hardcore'],
			],
			stopWords: ['music', 'and', 'the', 'a', 'de', 'la'],
		});
	});

	it('keep the default name patterns', () => {
		expect([TICKETMASTER_UPSELL_PATTERN.source, TICKETMASTER_UPSELL_PATTERN.flags]).toEqual([
			String.raw`\b(vip|box[ -]?seats?|premium|platinum|packages?|comfort seats?|vinyl room|lounge|suites?|upgrades?|hospitality|meet\s*&\s*greet|ticket not includ\w*|not incl|fast[ -]?track|shuttle\w*|parking)\b`,
			'i',
		]);
		expect([TICKETMASTER_ADDON_PATTERN.source, TICKETMASTER_ADDON_PATTERN.flags]).toEqual([
			String.raw`\b(vinyl room|shuttle\w*|parking|ticket not includ\w*|not incl)\b`,
			'i',
		]);
		expect([TICKETMASTER_TRIBUTE_PATTERN.source, TICKETMASTER_TRIBUTE_PATTERN.flags]).toEqual([
			String.raw`\b(?:tribut\w*|hommage|homage|cover\s?band|the music of|celebrating|celebration of|salute to|in the style of|experience)\b`,
			'i',
		]);
	});
});

describe('the resolved configuration of a client given only a key', () => {
	const resolved = resolveTicketmasterConfig({ apiKey: API_KEY });

	it('paces 2 requests per second, 500 ms apart, with the documented cool-downs', () => {
		expect(resolved.rateLimit).toEqual({
			requestsPerSecond: 2,
			minIntervalMs: 500,
			spikeCooldownMs: 1000,
			unknownCooldownMs: 1500,
			quotaBlockFallbackMs: 30 * MINUTE_MS,
		});
		// The gap follows a configured rate unless it is set itself.
		expect(
			resolveTicketmasterConfig({ apiKey: API_KEY, rateLimit: { requestsPerSecond: 3 } }).rateLimit,
		).toMatchObject({ requestsPerSecond: 3, minIntervalMs: 334 });
	});

	it('re-sends little: 2 sends of a failure, 4 of a throttle answer', () => {
		expect(resolved.retry).toEqual({
			attempts: 2,
			baseDelayMs: 500,
			maxDelayMs: 10_000,
			throttleAttempts: 4,
			throttleBaseDelayMs: 2000,
		});
	});

	it('keeps answers for hours, attractions for 7 days, a stale copy for at most 24 hours', () => {
		expect(resolved.ttl).toEqual({
			eventsMs: 3 * HOUR_MS,
			eventMs: 3 * HOUR_MS,
			searchMs: 3 * HOUR_MS,
			attractionsMs: 7 * DAY_MS,
			attractionMissMs: DAY_MS,
			emptyArtistEventsMs: 6 * HOUR_MS,
			venuesMs: 6 * HOUR_MS,
			maxStaleMs: DAY_MS,
		});
	});

	it('fills in everything else', () => {
		expect(resolved).toMatchObject({
			apiKey: API_KEY,
			keep: true,
			baseUrl: BASE_URL,
			locale: '*',
			segmentId: TICKETMASTER_MUSIC_SEGMENT_ID,
			timeoutMs: 15_000,
			maxQueueMs: false,
			stallBreaker: undefined,
			coordinateDecimals: 2,
			collapseUpsells: true,
			images: 'all',
			tributePattern: TICKETMASTER_TRIBUTE_PATTERN,
			getArtistGenres: undefined,
			onQuota: undefined,
			onRateLimit: undefined,
			onStale: undefined,
			staleOnError: 'reads',
			keywordFallbackPageSize: 50,
		});
		// Read when the client is made: the driven clock of this file is in force then.
		expect(resolveTicketmasterConfig({ apiKey: API_KEY }).now).toBe(Date.now);
	});
});

describe('the default lifetimes, observed', () => {
	/** "Nobody" has no attraction and no keyword hit; "Quay Quartet" has no attraction and a
	 *  keyword hit with the act in its lineup; everything else answers. */
	const router: Router = ({ path, params }) => {
		const keyword = params.get('keyword');
		const quartet = rawAttraction({ id: 'Q1', name: 'Quay Quartet' });
		if (path === '/attractions.json') {
			return respond(
				200,
				attractionsBody(keyword === 'Nobody' || keyword === 'Quay Quartet' ? [] : [rawAttraction()]),
			);
		}
		if (path === '/events.json') {
			if (keyword === 'Nobody') return respond(200, eventsBody([]));
			if (keyword === 'Quay Quartet')
				return respond(200, eventsBody([rawEvent({ attractions: [quartet] })]));
			return respond(200, eventsBody([rawEvent()]));
		}
		if (path.startsWith('/events/')) return respond(200, rawEvent());
		if (path.startsWith('/attractions/')) return respond(200, rawAttraction());
		if (path === '/venues.json') return respond(200, venuesBody([rawVenue()]));
		return respond(200, rawVenue());
	};

	const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
	// [what, lifetime, read, the path whose requests count]
	const reads: [
		string,
		number,
		(client: ReturnType<typeof testClient>['client']) => Promise<unknown>,
		string?,
	][] = [
		['eventMs', 3 * HOUR_MS, (client) => client.getEvent('E1')],
		['eventsMs', 3 * HOUR_MS, (client) => client.getEventsByVenue('V1')],
		['eventsMs', 3 * HOUR_MS, (client) => client.countEventsByVenue(['V1'])],
		['searchMs', 3 * HOUR_MS, (client) => client.searchEvents({ keyword: 'Nova Lark' })],
		['searchMs', 3 * HOUR_MS, (client) => client.searchAttractions('nova')],
		['searchMs', 3 * HOUR_MS, (client) => client.searchVenues('arena')],
		['venuesMs', 6 * HOUR_MS, (client) => client.getVenue('V1')],
		['venuesMs', 6 * HOUR_MS, (client) => client.searchVenuesNear(near)],
		['attractionsMs', 7 * DAY_MS, (client) => client.getAttraction('A1')],
		[
			'attractionsMs',
			7 * DAY_MS,
			(client) => client.resolveAttraction({ name: 'Nova Lark', mbid: MBID }),
		],
		['attractionMissMs', DAY_MS, (client) => client.resolveAttraction({ name: 'Nobody' })],
		[
			'emptyArtistEventsMs',
			6 * HOUR_MS,
			(client) => client.getEventsForArtist({ name: 'Nobody' }),
			'/events.json',
		],
		[
			'eventsMs',
			3 * HOUR_MS,
			(client) => client.getEventsForArtist({ name: 'Quay Quartet' }),
			'/events.json',
		],
	];

	it.each(reads)('%s: %d ms', async (_what, lifetime, read, path) => {
		const { client, calls } = testClient(router);
		const counted = (): number => calls.filter((call) => path === undefined || call.path === path).length;
		await settle(read(client));
		vi.setSystemTime(NOW + lifetime - 1);
		await settle(read(client));
		expect(counted()).toBe(1);
		vi.setSystemTime(NOW + lifetime + 1);
		await settle(read(client));
		expect(counted()).toBe(2);
	});
});

describe('the default pacing after a failure, observed', () => {
	/** A client with the default pacing and retry policy; the send times of its requests. */
	function timed(router: Router, config: Parameters<typeof createTicketmasterClient>[0] | object = {}) {
		const sentAt: number[] = [];
		const started = Date.now();
		const client = createTicketmasterClient({
			apiKey: API_KEY,
			fetch: async (url) => {
				sentAt.push(Date.now() - started);
				return router(
					{
						url,
						path: new URL(url).pathname.replace('/discovery/v2', ''),
						params: new URL(url).searchParams,
					},
					sentAt.length - 1,
				);
			},
			...config,
		});
		return { client, sentAt };
	}

	it('pauses 1500 ms after an unclassified 429 that names a shorter pause', async () => {
		const { client, sentAt } = timed((_request, index) =>
			index === 0 ? respond(429, undefined, { 'Retry-After': '1' }) : respond(200, eventsBody([])),
		);
		await settle(client.getEventsByVenue('V1'));
		expect(sentAt).toEqual([0, 1500]);
	});

	it('pauses 1000 ms after a per-second 429 whose own pause is shorter', async () => {
		// The throttle's own pause is set below the cool-down, so the cool-down shows.
		const { client, sentAt } = timed(
			(_request, index) =>
				index === 0 ? throttled('SpikeArrestViolation') : respond(200, eventsBody([])),
			{ retry: { throttleBaseDelayMs: 100 } },
		);
		await settle(client.getEventsByVenue('V1'));
		expect(sentAt).toEqual([0, 1000]);
	});

	it('waits 500 ms before re-sending a 5xx', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const { client, sentAt } = timed(
			(_request, index) => (index === 0 ? respond(503, {}) : respond(200, eventsBody([]))),
			// Opened wide, so the spacing of the limiter does not hide the back-off.
			{ rateLimit: { requestsPerSecond: 500, minIntervalMs: 0 } },
		);
		await settle(client.getEventsByVenue('V1'));
		expect(sentAt).toEqual([0, 500]);
	});

	it('blocks for 30 minutes after a spent quota without a usable reset, or for the configured time', async () => {
		const spent = (): ReturnType<typeof respond> => throttled('QuotaViolation');
		const standard = timed(spent);
		const error = await settle(standard.client.getEventsByVenue('V1')).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(TicketmasterQuotaError);
		expect((error as TicketmasterQuotaError).resetAtMs).toBe(NOW + 30 * MINUTE_MS);

		const configured = timed(spent, { rateLimit: { quotaBlockFallbackMs: 5 * MINUTE_MS } });
		await settle(configured.client.getEventsByVenue('V1')).catch(() => undefined);
		expect(configured.client.quotaBlockedUntil()).toBe(NOW + 5 * MINUTE_MS);
	});

	it('takes configured cool-downs through the client', async () => {
		const { client, sentAt } = timed(
			(_request, index) =>
				index === 0 ? respond(429, undefined, { 'Retry-After': '1' }) : respond(200, eventsBody([])),
			{ rateLimit: { unknownCooldownMs: 4000 } },
		);
		await settle(client.getEventsByVenue('V1'));
		expect(sentAt).toEqual([0, 4000]);
	});
});

describe('the default page sizes, observed', () => {
	it('asks for 20 per search page, 100 per events page, 200 per drained page and 50 resolve candidates', async () => {
		const { client, calls } = testClient(({ path }) =>
			path === '/venues.json'
				? respond(200, venuesBody([]))
				: path === '/attractions.json'
					? respond(200, attractionsBody([]))
					: respond(200, eventsBody([])),
		);
		const size = async (read: () => Promise<unknown>): Promise<string | null> => {
			const before = calls.length;
			await settle(read());
			return calls[before]?.params.get('size') ?? null;
		};
		expect(await size(() => client.searchAttractions('nova'))).toBe('20');
		expect(await size(() => client.searchVenues('arena'))).toBe('20');
		expect(await size(() => client.searchVenuesNear({ latitude: 1, longitude: 2, radius: 3 }))).toBe(
			'20',
		);
		expect(await size(() => client.searchEvents({ countryCode: 'DE' }))).toBe('100');
		expect(await size(() => client.getEventsNear({ latitude: 1, longitude: 2, radius: 3 }))).toBe('100');
		expect(await size(() => client.listEvents({ venueId: 'V1' }))).toBe('200');
		expect(await size(() => client.getEventsByAttraction('A1'))).toBe('200');
		expect(await size(() => client.resolveAttraction({ name: 'Nova Lark' }))).toBe('50');
		// The keyword fallback after that empty resolve.
		const before = calls.length;
		await settle(client.getEventsForArtist({ name: 'Quay Quartet' }));
		expect(
			calls
				.slice(before)
				.find((call) => call.path === '/events.json')
				?.params.get('size'),
		).toBe('50');
	});
});
