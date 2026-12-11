import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConfigError,
	DEFAULT_RATE_MARGIN_MS,
	HttpError,
	NetworkError,
	RateLimitError,
	TimeoutError,
} from '../../src/core/index';
import {
	TICKETMASTER_MUSIC_SEGMENT_ID,
	TicketmasterQuotaError,
	createTicketmasterClient,
} from '../../src/ticketmaster/index';
import type { TicketmasterQuotaSnapshot, TicketmasterRateLimitEvent } from '../../src/ticketmaster/index';
import { deferred } from '../core/helpers';
import {
	API_KEY,
	BASE_URL,
	NOW,
	attractionsBody,
	errorsBody,
	eventsBody,
	faultBody,
	rawEvent,
	rawVenue,
	recordingLogger,
	respond,
	settle,
	testClient,
	throttled,
	venuesBody,
} from './fixtures';

const HOUR = 60 * 60 * 1000;

async function failure(promise: Promise<unknown>): Promise<unknown> {
	return settle(promise).then(
		() => {
			throw new Error('expected a rejection');
		},
		(error: unknown) => error,
	);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('configuration', () => {
	it('refuses to create a client without an API key', () => {
		expect(() => createTicketmasterClient({ apiKey: '' })).toThrow(ConfigError);
		expect(() => createTicketmasterClient({ apiKey: '   ' })).toThrow(ConfigError);
		expect(() => createTicketmasterClient({} as never)).toThrow(/apiKey/);
	});

	it('refuses nonsense limits', () => {
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				rateLimit: { requestsPerSecond: 0 },
			}),
		).toThrow(ConfigError);
		expect(() =>
			createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), retry: { attempts: 0 } }),
		).toThrow(ConfigError);
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: { maxStaleMs: Number.NaN },
			}),
		).toThrow(ConfigError);
		for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '4000' as never]) {
			expect(
				() => createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), timeoutMs }),
				String(timeoutMs),
			).toThrow(ConfigError);
		}
	});

	it('throws RangeError, not ConfigError, for a bad argument of a call', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		const center = { latitude: Number.NaN, longitude: 13.4, radius: 30 };
		const reads: (() => Promise<unknown>)[] = [
			() => client.getEventsNear(center),
			() => client.searchVenuesNear(center),
		];
		for (const read of reads) {
			const error = await settle(
				Promise.resolve()
					.then(read)
					.catch((caught: unknown) => caught),
			);
			expect(error).toBeInstanceOf(RangeError);
			expect(error).not.toBeInstanceOf(ConfigError);
		}
		expect(calls).toHaveLength(0);
	});
});

describe('request hygiene', () => {
	it('sends the key as `apikey`, locale=* and the Music segment pin', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([rawEvent()])));
		await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(calls[0]?.url.startsWith(`${BASE_URL}/events.json?apikey=${API_KEY}&`)).toBe(true);
		expect(calls[0]?.params.get('apikey')).toBe(API_KEY);
		expect(calls[0]?.params.get('locale')).toBe('*');
		expect(calls[0]?.params.get('segmentId')).toBe(TICKETMASTER_MUSIC_SEGMENT_ID);
		expect(calls[0]?.url).toContain('locale=*');
	});

	it('removes the pin with segmentId: null, on the client or on the call', async () => {
		const unpinned = testClient(() => respond(200, eventsBody([])), { segmentId: null });
		await settle(unpinned.client.searchEvents({ countryCode: 'DE' }));
		await settle(unpinned.client.searchAttractions('Nova Lark'));
		expect(unpinned.calls.map((call) => call.params.has('segmentId'))).toEqual([false, false]);

		const pinned = testClient(() => respond(200, eventsBody([])));
		await settle(pinned.client.searchEvents({ countryCode: 'DE', segmentId: null }));
		await settle(pinned.client.searchAttractions('Nova Lark', { segmentId: null }));
		await settle(pinned.client.searchAttractions('The Harbor Lights', { segmentId: 'SEG-2' }));
		expect(pinned.calls.map((call) => call.params.get('segmentId'))).toEqual([null, null, 'SEG-2']);
	});

	it('sends the key without the white space around it', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])), {
			apiKey: ` ${API_KEY}\n`,
		});
		await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(calls[0]?.params.get('apikey')).toBe(API_KEY);
		expect(calls[0]?.url).toContain(`apikey=${API_KEY}&`);
	});

	it('sends no segment on venue requests, and the locale on every endpoint', async () => {
		const { client, calls } = testClient(({ path }) => {
			if (path === '/venues.json') return respond(200, venuesBody([rawVenue()]));
			if (path.startsWith('/venues/')) return respond(200, rawVenue());
			if (path.startsWith('/events/')) return respond(200, rawEvent());
			return respond(200, attractionsBody([]));
		});
		await settle(client.searchVenues('arena'));
		await settle(client.searchVenuesNear({ latitude: 52.5, longitude: 13.4, radius: 20 }));
		await settle(client.getVenue('V1'));
		await settle(client.getEvent('E1'));
		expect(calls.map((call) => call.path)).toEqual([
			'/venues.json',
			'/venues.json',
			'/venues/V1.json',
			'/events/E1.json',
		]);
		expect(calls.slice(0, 3).map((call) => call.params.has('segmentId'))).toEqual([false, false, false]);
		expect(calls.map((call) => call.params.get('locale'))).toEqual(['*', '*', '*', '*']);
		expect(calls.map((call) => call.params.get('apikey'))).toEqual([API_KEY, API_KEY, API_KEY, API_KEY]);
	});

	it('honours a configured locale and base URL', async () => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])), {
			locale: 'de-de',
			baseUrl: 'https://proxy.example/tm/',
		});
		await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(calls[0]?.url.startsWith('https://proxy.example/tm/events.json?')).toBe(true);
		expect(calls[0]?.params.get('locale')).toBe('de-de');
	});
});

describe('the API key stays in the request URL', () => {
	it('appears in no log line', async () => {
		const { logger, lines } = recordingLogger();
		const onQuota = vi.fn(() => {
			throw new Error('listener broke');
		});
		const { client } = testClient(
			(_request, index) => {
				if (index === 0) return throttled('SpikeArrestViolation');
				if (index === 1)
					return respond(200, eventsBody([rawEvent()]), {
						'Rate-Limit': '5000',
						'Rate-Limit-Available': '10',
					});
				if (index === 2) return respond(500, { fault: { faultstring: 'boom' } });
				return throttled('QuotaViolation');
			},
			{ logger, onQuota, retry: { attempts: 1 } },
		);
		await settle(client.searchEvents({ countryCode: 'DE' }));
		await failure(client.searchEvents({ countryCode: 'FR' }));
		await failure(client.searchEvents({ countryCode: 'NL' }));
		expect(lines.length).toBeGreaterThan(3);
		for (const line of lines) expect(line).not.toContain(API_KEY);
		expect(lines.some((line) => line.includes('/events.json'))).toBe(true);
	});

	it('appears in no error message or field', async () => {
		const responses = [
			respond(401, {
				fault: { faultstring: 'Invalid ApiKey', detail: { errorcode: 'oauth.v2.InvalidApiKey' } },
			}),
			respond(500, {}),
			throttled('QuotaViolation'),
		];
		for (const response of responses) {
			const { client } = testClient(() => response, { retry: { attempts: 1 } });
			const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as HttpError;
			expect(error).toBeInstanceOf(HttpError);
			expect(error.url).toBe(`${BASE_URL}/events.json`);
			expect(error.message).not.toContain(API_KEY);
			expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain(
				API_KEY,
			);
		}
	});

	it('is scrubbed from a fetch rejection that quotes the URL', async () => {
		const { client } = testClient(
			({ url }) => {
				throw new TypeError(`request to ${url} failed, reason: socket hang up`);
			},
			{ retry: { attempts: 1 } },
		);
		const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as NetworkError;
		expect(error).toBeInstanceOf(NetworkError);
		expect(error.message).not.toContain(API_KEY);
		expect((error.cause as Error).message).toContain('socket hang up');
		expect((error.cause as Error).message).not.toContain(API_KEY);
	});

	it('appears in no onRateLimit payload', async () => {
		const events: TicketmasterRateLimitEvent[] = [];
		const { client } = testClient(
			(_request, index) =>
				index === 0 ? throttled('SpikeArrestViolation') : throttled('QuotaViolation'),
			{
				onRateLimit: (event) => events.push(event),
			},
		);
		await failure(client.searchEvents({ countryCode: 'DE' }));
		expect(events).toHaveLength(2);
		expect(JSON.stringify(events)).not.toContain(API_KEY);
		expect(events.map((event) => event.path)).toEqual(['/events.json', '/events.json']);
	});
});

describe('429 handling', () => {
	it('re-sends once after a spike and resolves', async () => {
		const events: TicketmasterRateLimitEvent[] = [];
		const { client, calls } = testClient(
			(_request, index) =>
				index === 0 ? throttled('SpikeArrestViolation') : respond(200, eventsBody([rawEvent()])),
			{ onRateLimit: (event) => events.push(event) },
		);
		const page = await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(page.items).toHaveLength(1);
		expect(calls).toHaveLength(2);
		expect(events).toEqual([
			{
				kind: 'spike',
				errorCode: 'policies.ratelimit.SpikeArrestViolation',
				path: '/events.json',
				willRetry: true,
			},
		]);
	});

	it('waits out the shared cooldown and a growing back-off before each re-send', async () => {
		const sentAt: number[] = [];
		const { client } = testClient(
			(_request, index) => {
				sentAt.push(Date.now() - NOW);
				return index < 2 ? throttled('SpikeArrestViolation') : respond(200, eventsBody([]));
			},
			{ retry: { throttleBaseDelayMs: undefined } },
		);
		await settle(client.searchEvents({ countryCode: 'DE' }));
		// Defaults: 2 s, then 4 s (each longer than the 1 s pause of every lane).
		expect(sentAt).toEqual([0, 2000, 6000]);
	});

	it('holds every other queued request through the ONE shared pause', async () => {
		const sentAt: Record<string, number> = {};
		const { client } = testClient(
			({ params }, index) => {
				sentAt[`${params.get('countryCode') ?? ''}-${String(index)}`] = Date.now() - NOW;
				return index === 0 ? throttled('SpikeArrestViolation') : respond(200, eventsBody([]));
			},
			{ retry: { throttleBaseDelayMs: 5000 } },
		);
		const first = client.searchEvents({ countryCode: 'DE' });
		await vi.advanceTimersByTimeAsync(0);
		const second = client.searchEvents({ countryCode: 'FR' });
		await settle(Promise.all([first, second]));
		// The throttled call keeps its place: its re-send goes first when the pause ends.
		expect(sentAt).toEqual({ 'DE-0': 0, 'DE-1': 5000, 'FR-2': 5000 });
	});

	it('gives up with RateLimitError after three re-sends', async () => {
		const events: TicketmasterRateLimitEvent[] = [];
		const { client, calls } = testClient(() => throttled('SpikeArrestViolation'), {
			onRateLimit: (event) => events.push(event),
		});
		const error = await failure(client.searchEvents({ countryCode: 'DE' }));
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error).not.toBeInstanceOf(TicketmasterQuotaError);
		expect((error as RateLimitError).code).toBe('policies.ratelimit.SpikeArrestViolation');
		expect(calls).toHaveLength(4);
		expect(events.map((event) => event.willRetry)).toEqual([true, true, true, false]);
	});

	it('treats a 429 without a fault body as unknown and still re-sends', async () => {
		const events: TicketmasterRateLimitEvent[] = [];
		const { client, calls } = testClient(
			(_request, index) => (index === 0 ? respond(429, 'slow down') : respond(200, eventsBody([]))),
			{ onRateLimit: (event) => events.push(event) },
		);
		await settle(client.searchEvents({ countryCode: 'DE' }));
		expect(calls).toHaveLength(2);
		expect(events[0]).toMatchObject({ kind: 'unknown', errorCode: null, willRetry: true });
	});

	it('throws TicketmasterQuotaError with the reset of the header, without a re-send', async () => {
		const reset = NOW + 5 * HOUR;
		const events: TicketmasterRateLimitEvent[] = [];
		const { client, calls } = testClient(
			() => throttled('QuotaViolation', { 'Rate-Limit-Reset': String(reset) }),
			{
				onRateLimit: (event) => events.push(event),
			},
		);
		const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as TicketmasterQuotaError;
		expect(error).toBeInstanceOf(TicketmasterQuotaError);
		expect(error).toBeInstanceOf(RateLimitError);
		expect(error.resetAtMs).toBe(reset);
		expect(error.status).toBe(429);
		expect(calls).toHaveLength(1);
		expect(events).toEqual([
			{
				kind: 'quota',
				errorCode: 'policies.ratelimit.QuotaViolation',
				path: '/events.json',
				willRetry: false,
				resetAtMs: reset,
			},
		]);

		// Every later call is refused locally, without a fetch, until the reset.
		expect(client.quotaBlockedUntil()).toBe(reset);
		expect(await failure(client.searchEvents({ countryCode: 'FR' }))).toBe(error);
		expect(await failure(client.getVenue('V1'))).toBe(error);
		expect(calls).toHaveLength(1);

		vi.setSystemTime(reset + 1);
		expect(client.quotaBlockedUntil()).toBe(0);
	});

	it('reads a 429 without a fault body as a spent quota when the headers say nothing is left', async () => {
		const reset = NOW + 2 * HOUR;
		const events: TicketmasterRateLimitEvent[] = [];
		const { client, calls } = testClient(
			() =>
				respond(429, undefined, {
					'Rate-Limit': '5000',
					'Rate-Limit-Available': '0',
					'Rate-Limit-Reset': String(reset),
				}),
			{ onRateLimit: (event) => events.push(event) },
		);
		const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as TicketmasterQuotaError;
		expect(error).toBeInstanceOf(TicketmasterQuotaError);
		expect(error.resetAtMs).toBe(reset);
		expect(calls).toHaveLength(1);
		expect(client.quotaBlockedUntil()).toBe(reset);
		expect(events).toEqual([
			{ kind: 'quota', errorCode: null, path: '/events.json', willRetry: false, resetAtMs: reset },
		]);
		expect(await failure(client.getVenue('V1'))).toBe(error);
		expect(calls).toHaveLength(1);
	});

	it('keeps re-sending an unclassified 429 when budget is left or the reset is not believable', async () => {
		const headerSets: Record<string, string>[] = [
			{
				'Rate-Limit': '5000',
				'Rate-Limit-Available': '12',
				'Rate-Limit-Reset': String(NOW + 2 * HOUR),
			},
			// One unit left is budget left.
			{
				'Rate-Limit': '5000',
				'Rate-Limit-Available': '1',
				'Rate-Limit-Reset': String(NOW + 2 * HOUR),
			},
			{ 'Rate-Limit': '5000', 'Rate-Limit-Available': '0', 'Rate-Limit-Reset': String(NOW - HOUR) },
			{
				'Rate-Limit': '5000',
				'Rate-Limit-Available': '0',
				'Rate-Limit-Reset': String(NOW + 48 * HOUR),
			},
			{ 'Rate-Limit': '5000', 'Rate-Limit-Available': '0' },
		];
		for (const headers of headerSets) {
			const { client, calls } = testClient(() => respond(429, undefined, headers));
			const error = await failure(client.searchEvents({ countryCode: 'DE' }));
			expect(error).toBeInstanceOf(RateLimitError);
			expect(error).not.toBeInstanceOf(TicketmasterQuotaError);
			expect(calls).toHaveLength(4);
			expect(client.quotaBlockedUntil()).toBe(0);
		}
	});

	it('leaves a per-second 429 a per-second 429, whatever the headers say', async () => {
		const { client, calls } = testClient((_request, index) =>
			index === 0
				? throttled('SpikeArrestViolation', {
						'Rate-Limit': '5000',
						'Rate-Limit-Available': '0',
						'Rate-Limit-Reset': String(NOW + 2 * HOUR),
					})
				: respond(200, eventsBody([rawEvent()])),
		);
		expect((await settle(client.searchEvents({ countryCode: 'DE' }))).items).toHaveLength(1);
		expect(calls).toHaveLength(2);
	});

	it('blocks for the fallback when the quota 429 names no usable reset', async () => {
		const { client } = testClient(() =>
			throttled('QuotaViolation', { 'Rate-Limit-Reset': String(NOW + 48 * HOUR) }),
		);
		const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as TicketmasterQuotaError;
		expect(error.resetAtMs).toBe(NOW + 30 * 60 * 1000);
	});
});

describe('status mapping', () => {
	it('throws HttpError for 401 and 403 without a re-send', async () => {
		for (const status of [401, 403]) {
			const { client, calls } = testClient(() => respond(status, faultBody('oauth.v2.InvalidApiKey')));
			const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as HttpError;
			expect(error).toBeInstanceOf(HttpError);
			expect(error.status).toBe(status);
			expect(error.code).toBe('oauth.v2.InvalidApiKey');
			expect(error.provider).toBe('ticketmaster');
			expect(calls).toHaveLength(1);
		}
	});

	it("reads HttpError.code from the gateway's fault or from the API's errors list, first non-empty", async () => {
		const bodies: [unknown, string | undefined][] = [
			[{ errors: [{ code: 'DIS1004', detail: 'Resource not found' }] }, 'DIS1004'],
			[faultBody('oauth.v2.InvalidApiKey'), 'oauth.v2.InvalidApiKey'],
			[
				{ fault: { detail: { errorcode: 'gateway.Code' } }, errors: [{ code: 'DIS1004' }] },
				'gateway.Code',
			],
			[{ fault: { detail: { errorcode: '' } }, errors: [{ code: 'DIS1004' }] }, 'DIS1004'],
			[{ errors: [{ code: '' }, { code: 'DIS2000' }] }, undefined],
			[{ errors: [{ code: 42 }] }, undefined],
			[{ errors: 'DIS1004' }, undefined],
			[{ errors: [null] }, undefined],
		];
		for (const [body, code] of bodies) {
			const { client } = testClient(() => respond(400, body), { retry: { attempts: 1 } });
			const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as HttpError;
			expect(error.status).toBe(400);
			expect(error.code, JSON.stringify(body)).toBe(code);
		}
	});

	it("cuts and redacts a code from the API's errors list like the gateway's", async () => {
		const { client } = testClient(
			() => respond(400, { errors: [{ code: `${API_KEY}${'x'.repeat(300)}` }] }),
			{ retry: { attempts: 1 } },
		);
		const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as HttpError;
		expect(error.code).not.toContain(API_KEY);
		expect(error.code?.length).toBeLessThanOrEqual(200);
	});

	it('throws HttpError for a 400 and for a 404 on a collection, without a re-send', async () => {
		for (const status of [400, 404]) {
			const { client, calls } = testClient(() => respond(status, {}));
			const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as HttpError;
			expect(error.status).toBe(status);
			expect(calls).toHaveLength(1);
		}
	});

	it("maps the API's own error body (`errors[]`) by its status, never as a throttle", async () => {
		const notFound = errorsBody('DIS1004', 'Resource not found with provided criteria', 404);
		const badQuery = errorsBody('DIS1015', 'Query param with name size has invalid value', 400);
		for (const [status, body] of [
			[404, notFound],
			[400, badQuery],
		] as const) {
			const { client, calls } = testClient(() => respond(status, body));
			const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as HttpError;
			expect(error).toBeInstanceOf(HttpError);
			expect(error).not.toBeInstanceOf(RateLimitError);
			expect(error.status).toBe(status);
			expect(error.message).not.toContain(API_KEY);
			expect(calls).toHaveLength(1);
			expect(client.quotaBlockedUntil()).toBe(0);
		}
		// On a single resource the 404 is "gone".
		const gone = testClient(() => respond(404, notFound));
		expect(await settle(gone.client.getEvent('E404'))).toBeNull();
	});

	it('re-sends a 500 once by default, then throws it', async () => {
		const failing = testClient(() => respond(500, {}));
		const error = (await failure(failing.client.searchEvents({ countryCode: 'DE' }))) as HttpError;
		expect(error.status).toBe(500);
		expect(failing.calls).toHaveLength(2);

		const recovering = testClient((_request, index) =>
			index === 0 ? respond(503, {}) : respond(200, eventsBody([rawEvent()])),
		);
		expect((await settle(recovering.client.searchEvents({ countryCode: 'DE' }))).items).toHaveLength(1);
		expect(recovering.calls).toHaveLength(2);
	});

	it('sends a 500 as often as retry.attempts says', async () => {
		const none = testClient(() => respond(500, {}), { retry: { attempts: 1 } });
		await failure(none.client.searchEvents({ countryCode: 'DE' }));
		expect(none.calls).toHaveLength(1);

		const three = testClient(() => respond(502, {}), { retry: { attempts: 4 } });
		await failure(three.client.searchEvents({ countryCode: 'DE' }));
		expect(three.calls).toHaveLength(4);
	});

	it('re-sends a failed connection once', async () => {
		const { client, calls } = testClient((_request, index) => {
			if (index === 0) throw new TypeError('fetch failed');
			return respond(200, eventsBody([rawEvent()]));
		});
		expect((await settle(client.searchEvents({ countryCode: 'DE' }))).items).toHaveLength(1);
		expect(calls).toHaveLength(2);
	});

	it('rejects a stalled request with TimeoutError', async () => {
		const { client, calls } = testClient(() => deferred<never>().promise, {
			timeoutMs: 4000,
			retry: { attempts: 1 },
		});
		const started = Date.now();
		const error = (await failure(client.searchEvents({ countryCode: 'DE' }))) as TimeoutError;
		expect(error).toBeInstanceOf(TimeoutError);
		expect(error.timeoutMs).toBe(4000);
		expect(Date.now() - started).toBeGreaterThanOrEqual(4000);
		expect(calls).toHaveLength(1);
	});

	it('reads a collection without `_embedded` as an empty page, not an error', async () => {
		const { client } = testClient(() =>
			respond(200, { page: { size: 100, totalElements: 0, totalPages: 0, number: 0 } }),
		);
		expect(await settle(client.searchEvents({ countryCode: 'DE' }))).toEqual({
			items: [],
			page: { size: 100, totalElements: 0, totalPages: 0, number: 0 },
		});
	});
});

describe('quota readings', () => {
	it('hands every reading to onQuota and keeps the last one', async () => {
		const readings: TicketmasterQuotaSnapshot[] = [];
		const { client } = testClient(
			(_request, index) =>
				respond(200, eventsBody([]), {
					'Rate-Limit': '5000',
					'Rate-Limit-Available': String(4000 - index),
					'Rate-Limit-Over': '0',
					'Rate-Limit-Reset': String(NOW + HOUR),
				}),
			{ onQuota: (quota) => readings.push(quota) },
		);
		expect(client.getQuota()).toBeNull();
		await settle(client.searchEvents({ countryCode: 'DE' }));
		await settle(client.searchEvents({ countryCode: 'FR' }));
		expect(readings.map((quota) => quota.available)).toEqual([4000, 3999]);
		expect(client.getQuota()).toEqual({
			limit: 5000,
			available: 3999,
			over: 0,
			resetAtMs: NOW + HOUR,
			observedAtMs: NOW,
		});
	});

	it('reads the headers of a failed response too', async () => {
		const { client } = testClient(() =>
			respond(401, {}, { 'Rate-Limit': '5000', 'Rate-Limit-Available': '0' }),
		);
		await failure(client.searchEvents({ countryCode: 'DE' }));
		expect(client.getQuota()).toMatchObject({ limit: 5000, available: 0 });
	});

	it('does not fail a request when a callback throws', async () => {
		const { logger, lines } = recordingLogger();
		const { client } = testClient(
			(_request, index) =>
				index === 0
					? throttled('SpikeArrestViolation')
					: respond(200, eventsBody([rawEvent()]), {
							'Rate-Limit': '5000',
							'Rate-Limit-Available': '1',
						}),
			{
				logger,
				onQuota: () => {
					throw new Error('quota listener broke');
				},
				onRateLimit: () => {
					throw new Error('rate listener broke');
				},
			},
		);
		expect((await settle(client.searchEvents({ countryCode: 'DE' }))).items).toHaveLength(1);
		expect(lines.some((line) => line.includes('onQuota'))).toBe(true);
		expect(lines.some((line) => line.includes('onRateLimit'))).toBe(true);
	});
});

describe('pacing in the client', () => {
	it('spaces requests at least 500 ms apart by default (2 per second)', async () => {
		const sentAt: number[] = [];
		const fetch = vi.fn(async () => {
			sentAt.push(Date.now() - NOW);
			return respond(200, eventsBody([]));
		});
		const client = createTicketmasterClient({ apiKey: API_KEY, fetch });
		await settle(
			Promise.all(['DE', 'FR', 'NL', 'BE'].map((countryCode) => client.searchEvents({ countryCode }))),
		);
		// 500 ms, plus the safety margin the core limiter adds to every gap.
		const gap = 500 + DEFAULT_RATE_MARGIN_MS;
		expect(sentAt).toEqual([0, gap, 2 * gap, 3 * gap]);
	});

	it('does not make a cache hit wait', async () => {
		const client = createTicketmasterClient({
			apiKey: API_KEY,
			fetch: async () => respond(200, eventsBody([rawEvent()])),
		});
		await settle(client.searchEvents({ countryCode: 'DE' }));
		const before = Date.now();
		// No time is advanced: a hit that queued behind the limiter would still be pending.
		let answered = 0;
		const hits = [client.searchEvents({ countryCode: 'DE' }), client.searchEvents({ countryCode: 'DE' })];
		for (const hit of hits) void hit.then(() => (answered += 1));
		await vi.advanceTimersByTimeAsync(0);
		expect(answered).toBe(2);
		expect(Date.now()).toBe(before);
		await settle(Promise.all(hits));
	});

	it('serves a waiting request before waiting ones of a lower lane', async () => {
		const order: string[] = [];
		const fetch = vi.fn(async (url: string) => {
			order.push(new URL(url).searchParams.get('countryCode') ?? '');
			return respond(200, eventsBody([]));
		});
		const client = createTicketmasterClient({ apiKey: API_KEY, fetch });
		const all = Promise.all([
			client.searchEvents({ countryCode: 'DE' }),
			client.searchEvents({ countryCode: 'B1' }, { priority: 'low' }),
			client.searchEvents({ countryCode: 'B2' }, { priority: 'low' }),
			client.searchEvents({ countryCode: 'FR' }),
			client.searchEvents({ countryCode: 'HI' }, { priority: 'high' }),
		]);
		await settle(all);
		expect(order).toEqual(['DE', 'HI', 'FR', 'B1', 'B2']);
	});
});
