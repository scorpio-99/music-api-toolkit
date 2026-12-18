// The Ticketmaster cache: its lifetimes, `onStale`, the exported ceilings, `reset()`, the
// injected clock and the retry configuration.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, createMemoryCache } from '../../src/core/index';
import type { FetchResponseLike } from '../../src/core/index';
import {
	TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS,
	TICKETMASTER_MAX_COORDINATE_DECIMALS,
	createTicketmasterClient,
} from '../../src/ticketmaster/index';
import { HOUR_MS as HOUR, deferred } from '../core/helpers';
import {
	API_KEY,
	MBID,
	NOW,
	anyEndpoint as anything,
	attractionsBody,
	eventsBody,
	firstThen,
	rawAttraction,
	rawEvent,
	respond,
	settle,
	testClient,
	throttled,
} from './fixtures';
import type { Router } from './fixtures';

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('TTL configuration', () => {
	it('refuses more than 24 h for anything that holds Event Content', () => {
		const over = 24 * HOUR + 1;
		for (const ttl of [
			{ eventsMs: over },
			{ eventMs: over },
			{ searchMs: over },
			{ emptyArtistEventsMs: over },
			// The terms name the venue's name as Event Content: the ceiling covers the whole record.
			{ venuesMs: over },
		]) {
			expect(() => createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), ttl })).toThrow(
				ConfigError,
			);
		}
		expect(() =>
			createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), ttl: { maxStaleMs: over } }),
		).toThrow(ConfigError);
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: {
					maxStaleMs: 24 * HOUR,
					eventsMs: 24 * HOUR,
					eventMs: 24 * HOUR,
					searchMs: 24 * HOUR,
					emptyArtistEventsMs: 24 * HOUR,
					venuesMs: 24 * HOUR,
					// Treated by this library as not being Event Content: no bound.
					attractionsMs: 30 * 24 * HOUR,
					attractionMissMs: 3 * 24 * HOUR,
				},
			}),
		).not.toThrow();
	});

	it('reads every TTL from its `…Ms` field', async () => {
		const quartet = rawAttraction({ id: 'Q1', name: 'Quay Quartet' });
		// "Nobody" has no attraction and no keyword hit; "Quay Quartet" has no attraction and a
		// keyword hit with the act in its lineup.
		const { client, calls } = testClient(
			(request, index) => {
				const keyword = request.params.get('keyword');
				if (keyword === 'Nobody') {
					return request.path === '/attractions.json'
						? respond(200, attractionsBody([]))
						: respond(200, eventsBody([]));
				}
				if (keyword === 'Quay Quartet') {
					return request.path === '/attractions.json'
						? respond(200, attractionsBody([]))
						: respond(200, eventsBody([rawEvent({ id: 'Q-E1', attractions: [quartet] })]));
				}
				return anything(request, index);
			},
			{
				ttl: {
					eventMs: 1000,
					venuesMs: 2000,
					attractionsMs: 3000,
					searchMs: 4000,
					eventsMs: 5000,
					attractionMissMs: 6000,
					emptyArtistEventsMs: 7000,
				},
			},
		);
		const near = { latitude: 52.5, longitude: 13.4, radius: 30 };
		// [ttl, read, the path whose requests count]
		const reads: [number, () => Promise<unknown>, string?][] = [
			[1000, () => client.getEvent('E1')],
			[2000, () => client.getVenue('V1')],
			[2000, () => client.searchVenuesNear(near)],
			[3000, () => client.resolveAttraction({ name: 'Nova Lark', mbid: MBID })],
			[4000, () => client.searchVenues('arena')],
			[3000, () => client.getAttraction('A1')],
			[4000, () => client.searchAttractions('nova')],
			[4000, () => client.searchEvents({ keyword: 'Nova Lark' })],
			[5000, () => client.searchEvents({ countryCode: 'DE' })],
			[5000, () => client.getEventsByVenue('V1')],
			[5000, () => client.getEventsByAttraction('A1')],
			[5000, () => client.getEventsNear(near)],
			[5000, () => client.countEventsByVenue(['V1'])],
			[6000, () => client.resolveAttraction({ name: 'Nobody' })],
			[7000, () => client.getEventsForArtist({ name: 'Nobody' }), '/events.json'],
			[5000, () => client.getEventsForArtist({ name: 'Quay Quartet' }), '/events.json'],
		];
		for (const [ttl, read, path] of reads) {
			const counted = (): number =>
				calls.filter((call) => path === undefined || call.path === path).length;
			vi.setSystemTime(NOW);
			client.reset();
			const before = counted();
			await settle(read());
			vi.setSystemTime(NOW + ttl - 1);
			await settle(read());
			expect(counted() - before, `${String(ttl)} ${read.toString()}`).toBe(1);
			vi.setSystemTime(NOW + ttl + 1);
			await settle(read());
			expect(counted() - before, `${String(ttl)} ${read.toString()}`).toBe(2);
		}
	});
});

describe('onStale', () => {
	const failing = (): Router => firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {}));

	it('is called when a failed read is answered from a stored copy, with the kind, the error and the age', async () => {
		const onStale = vi.fn();
		const { client } = testClient(failing(), { retry: { attempts: 1 }, onStale });
		await settle(client.getEventsByVenue('V1'));
		expect(onStale).not.toHaveBeenCalled();
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEventsByVenue('V1'))).events).toHaveLength(1);
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(onStale.mock.calls[0]?.[0]).toMatchObject({
			provider: 'ticketmaster',
			kind: 'events:list',
			key: expect.stringMatching(/^ticketmaster:/) as unknown,
			ageMs: 4 * HOUR,
			error: { status: 500 },
		});
	});

	it('is called again for a later read the held copy answers without a request', async () => {
		const onStale = vi.fn();
		const { client, calls } = testClient(failing(), { retry: { attempts: 1 }, onStale });
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR + 60_000);
		await settle(client.getEventsByVenue('V1'));
		expect(calls).toHaveLength(2);
		expect(onStale).toHaveBeenCalledTimes(2);
		expect(onStale.mock.calls[1]?.[0]).toMatchObject({ kind: 'events:list', ageMs: 4 * HOUR + 60_000 });
	});

	it('is not called for a fresh hit, a failed refresh or a failure that surfaces', async () => {
		const onStale = vi.fn();
		const { client } = testClient(failing(), { retry: { attempts: 1 }, onStale });
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getEventsByVenue('V1'));
		await expect(settle(client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});
		vi.setSystemTime(NOW + 25 * HOUR);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
		expect(onStale).not.toHaveBeenCalled();
	});

	it('names the kind of a bare return: a single venue and a venue tally', async () => {
		const onStale = vi.fn();
		let down = false;
		const { client } = testClient(
			(request, index) => (down ? respond(500, {}) : anything(request, index)),
			{
				retry: { attempts: 1 },
				onStale,
			},
		);
		await settle(client.getVenue('V1'));
		await settle(client.countEventsByVenue(['V1']));
		down = true;
		vi.setSystemTime(NOW + 7 * HOUR);
		expect((await settle(client.getVenue('V1')))?.id).toBeDefined();
		await settle(client.countEventsByVenue(['V1']));
		expect(onStale.mock.calls.map((call) => (call[0] as { kind: string }).kind)).toEqual([
			'venue',
			'venue-counts',
		]);
	});

	it('is called when the session event index answers a failed getEvent', async () => {
		const onStale = vi.fn();
		const { client } = testClient(
			({ path }) =>
				path === '/events.json' ? respond(200, eventsBody([rawEvent()])) : respond(500, {}),
			{ retry: { attempts: 1 }, onStale },
		);
		const list = await settle(client.getEventsByVenue('V1'));
		const id = list.events[0]?.id ?? '';
		vi.setSystemTime(NOW + 5 * HOUR);
		expect((await settle(client.getEvent(id)))?.id).toBe(id);
		expect(onStale).toHaveBeenCalledTimes(1);
		expect(onStale.mock.calls[0]?.[0]).toMatchObject({
			kind: 'event',
			ageMs: 5 * HOUR,
			error: { status: 500 },
		});
	});

	it('does not fail the read when the callback throws', async () => {
		const { client } = testClient(failing(), {
			retry: { attempts: 1 },
			onStale: () => {
				throw new Error('callback');
			},
		});
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEventsByVenue('V1'))).events).toHaveLength(1);
	});
});

describe('an invalid call argument', () => {
	it('is never answered from a stored copy: an unknown priority rejects with TypeError', async () => {
		const onStale = vi.fn();
		const { client, calls } = testClient(anything, { onStale });
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		await expect(
			settle(client.getEventsByVenue('V1', { priority: 'urgent' as never })),
		).rejects.toBeInstanceOf(TypeError);
		expect(calls).toHaveLength(1);
		expect(onStale).not.toHaveBeenCalled();
	});
});

describe('the exported ceilings', () => {
	it('names the Event Content ceiling the configuration is checked against', () => {
		expect(TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS).toBe(24 * HOUR);
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: { eventsMs: TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS + 1 },
			}),
		).toThrow(ConfigError);
		// The message names the ceiling as the library's own, never as a figure from the terms.
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: { maxStaleMs: TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS + 1 },
			}),
		).toThrow(
			"`ttl.maxStaleMs` exceeds this library's 24-hour ceiling for Event Content (the provider's terms name no figure).",
		);
		expect(() =>
			createTicketmasterClient({
				apiKey: API_KEY,
				fetch: vi.fn(),
				ttl: { eventsMs: TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS },
			}),
		).not.toThrow();
	});

	it('refuses coordinateDecimals outside 0 to 6 instead of capping it', () => {
		expect(TICKETMASTER_MAX_COORDINATE_DECIMALS).toBe(6);
		for (const coordinateDecimals of [7, 12, -1, 1.5, Number.NaN]) {
			expect(() =>
				createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), coordinateDecimals }),
			).toThrow(ConfigError);
		}
		for (const coordinateDecimals of [0, 6]) {
			expect(() =>
				createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), coordinateDecimals }),
			).not.toThrow();
		}
	});
});

describe('reset()', () => {
	it('empties the default cache of the client: the next read asks again', async () => {
		const { client, calls } = testClient(anything);
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(3);
		client.reset();
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(6);
	});

	it('leaves no copy that could answer a failure afterwards', async () => {
		let up = true;
		const { client } = testClient(
			(request, index) => (up ? anything(request, index) : respond(500, {})),
			{ retry: { attempts: 1 } },
		);
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getEvent('E1'));
		client.reset();
		up = false;
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
		await expect(settle(client.getEvent('E1'))).rejects.toMatchObject({ status: 500 });
	});

	it('removes the Ticketmaster entries of an injected cache and nothing else in it', async () => {
		const cache = createMemoryCache();
		await cache.wrap('wikidata:entity:v1:Q1', HOUR, async () => 'kept');
		const { client, calls } = testClient(anything, { cache });
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		client.reset();
		expect((await cache.peek('wikidata:entity:v1:Q1'))?.value).toBe('kept');
		await settle(client.getEventsByVenue('V1'));
		await settle(client.getVenue('V1'));
		expect(calls).toHaveLength(4);
	});

	it('lets no read made after it join a request still in flight', async () => {
		let answers: { promise: Promise<FetchResponseLike> }[] = [];
		const { client, calls } = testClient(async (_request, index) => {
			const answer = answers[index];
			if (answer === undefined) throw new Error('an unexpected request');
			return answer.promise;
		});
		const reads: (() => Promise<string[]>)[] = [
			async () => (await client.getEventsByVenue('V1')).events.map((entry) => entry.id),
			async () => (await client.searchEvents({ keyword: 'Nova Lark' })).items.map((entry) => entry.id),
		];
		for (const read of reads) {
			calls.length = 0;
			const pair = [deferred<FetchResponseLike>(), deferred<FetchResponseLike>()] as const;
			answers = [...pair];
			const before = read();
			await vi.advanceTimersByTimeAsync(0);
			client.reset();
			const after = read();
			await vi.advanceTimersByTimeAsync(0);
			expect(calls).toHaveLength(2);
			pair[0].resolve(respond(200, eventsBody([rawEvent({ id: 'OLD' })])));
			pair[1].resolve(respond(200, eventsBody([rawEvent({ id: 'NEW' })])));
			expect(await settle(before)).toEqual(['OLD']);
			expect(await settle(after)).toEqual(['NEW']);
		}
	});

	it('keeps the quota block', async () => {
		const { client } = testClient(() =>
			throttled('QuotaViolation', { 'Rate-Limit-Reset': String(NOW + HOUR) }),
		);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ resetAtMs: NOW + HOUR });
		client.reset();
		expect(client.quotaBlockedUntil()).toBe(NOW + HOUR);
	});
});

describe('the injected clock', () => {
	it('dates the upcoming filter and every age the client keeps itself', async () => {
		let clock = Date.parse('2031-05-01T08:00:00Z');
		const { client, calls } = testClient(
			({ path }) =>
				path === '/events.json'
					? respond(200, eventsBody([rawEvent({ id: 'E1' })]))
					: respond(200, rawEvent({ id: 'E1', name: 'Single' })),
			{ now: () => clock },
		);
		await settle(client.getEventsByVenue('V1', { upcomingOnly: true }));
		expect(calls[0]?.params.get('startDateTime')).toBe('2031-05-01T08:00:00Z');
		// The index answers by the injected clock: the system clock has not moved at all.
		clock += 2 * HOUR;
		expect((await settle(client.getEvent('E1')))?.name).not.toBe('Single');
		clock += 2 * HOUR;
		expect((await settle(client.getEvent('E1')))?.name).toBe('Single');

		// The keyword memo expires by it as well.
		await settle(client.searchVenues('arena'));
		await settle(client.searchVenues('arena'));
		expect(calls).toHaveLength(3);
		clock += 3 * HOUR + 1;
		await settle(client.searchVenues('arena'));
		expect(calls).toHaveLength(4);
	});

	it('must be a function', () => {
		expect(() => createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), now: 5 as never })).toThrow(
			ConfigError,
		);
	});
});

describe('retry configuration', () => {
	it('refuses counts below one and nonsense delays', () => {
		for (const retry of [
			{ attempts: 0 },
			{ attempts: 1.5 },
			{ throttleAttempts: 0 },
			{ baseDelayMs: -1 },
			{ maxDelayMs: Number.NaN },
			{ throttleBaseDelayMs: Number.POSITIVE_INFINITY },
		]) {
			expect(
				() => createTicketmasterClient({ apiKey: API_KEY, fetch: vi.fn(), retry }),
				JSON.stringify(retry),
			).toThrow(ConfigError);
		}
	});

	it('sends a throttled request `throttleAttempts` times and caps each wait at `maxDelayMs`', async () => {
		const sentAt: number[] = [];
		const { client } = testClient(
			() => {
				sentAt.push(Date.now() - NOW);
				return throttled('SpikeArrestViolation');
			},
			{
				rateLimit: { requestsPerSecond: 500, minIntervalMs: 0, spikeCooldownMs: 0 },
				retry: { throttleAttempts: 3, throttleBaseDelayMs: 4000, maxDelayMs: 5000 },
			},
		);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 429 });
		// 4 s, then 8 s cut to the 5 s ceiling.
		expect(sentAt).toEqual([0, 4000, 9000]);
	});

	it('waits `baseDelayMs`, doubled per attempt and capped, before re-sending a 5xx', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0);
		try {
			const sentAt: number[] = [];
			const { client } = testClient(
				() => {
					sentAt.push(Date.now() - NOW);
					return respond(503, {});
				},
				{ retry: { attempts: 4, baseDelayMs: 1000, maxDelayMs: 1500 } },
			);
			await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 503 });
			expect(sentAt).toEqual([0, 1000, 2500, 4000]);
		} finally {
			vi.restoreAllMocks();
		}
	});
});
