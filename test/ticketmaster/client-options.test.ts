import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, RateLimitError } from '../../src/core/index';
import type { StaleAnswerEvent } from '../../src/core/index';
import { createTicketmasterClient, pickTicketmasterImage } from '../../src/ticketmaster/index';
import type {
	TicketmasterClient,
	TicketmasterImage,
	TicketmasterReadOptions,
} from '../../src/ticketmaster/index';
import {
	API_KEY,
	NOW,
	attractionsBody,
	eventsBody,
	pagelessEventsBody,
	rawEvent,
	respond,
	settle,
	testClient,
	throttled,
} from './fixtures';
import type { Router } from './fixtures';

const HOUR = 60 * 60 * 1000;

/** Resolves when `promise` settles, whichever way: a read whose outcome a test does not need. */
function settleQuietly(promise: Promise<unknown> | undefined): Promise<void> {
	return Promise.resolve(promise).then(
		() => undefined,
		() => undefined,
	);
}

/** Answers with `first` once and with `later` from then on. */
function firstThen(first: ReturnType<typeof respond>, later: () => ReturnType<typeof respond>): Router {
	return (_request, index) => (index === 0 ? first : later());
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('ticketmaster staleOnError', () => {
	const once = { attempts: 1 };
	const stored = (): Router => firstThen(respond(200, eventsBody([rawEvent()])), () => respond(500, {}));

	it("defaults to 'reads': a failed read is answered from the stored copy, a failed refresh surfaces", async () => {
		const events: StaleAnswerEvent[] = [];
		const { client } = testClient(stored(), { retry: once, onStale: (event) => events.push(event) });
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		expect((await settle(client.getEventsByVenue('V1'))).events).toHaveLength(1);
		expect(events).toHaveLength(1);
		await expect(settle(client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});
		expect(events).toHaveLength(1);
	});

	it("'reads-and-refresh': a failed refresh keeps the stored copy and tells onStale", async () => {
		const events: StaleAnswerEvent[] = [];
		const { client, calls } = testClient(stored(), {
			retry: once,
			staleOnError: 'reads-and-refresh',
			onStale: (event) => events.push(event),
		});
		await settle(client.getEventsByVenue('V1'));
		// Inside the lifetime of the stored list: the refresh goes out, fails, and is answered.
		vi.setSystemTime(NOW + HOUR);
		expect((await settle(client.getEventsByVenue('V1', { refresh: true }))).events).toHaveLength(1);
		expect(calls).toHaveLength(2);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ kind: 'events:list', ageMs: HOUR, error: { status: 500 } });
	});

	it("'reads-and-refresh': a single event is answered from the list-fed index when its refresh fails", async () => {
		const events: StaleAnswerEvent[] = [];
		const { client } = testClient(
			({ path }) =>
				path === '/events.json' ? respond(200, eventsBody([rawEvent()])) : respond(500, {}),
			{ retry: once, staleOnError: 'reads-and-refresh', onStale: (event) => events.push(event) },
		);
		const list = await settle(client.getEventsByVenue('V1'));
		const id = list.events[0]?.id ?? '';
		expect((await settle(client.getEvent(id, { refresh: true })))?.id).toBe(id);
		expect(events.map((event) => event.kind)).toEqual(['event']);
	});

	it("'never': every failure surfaces, stored copy or not", async () => {
		const onStale = vi.fn();
		const { client } = testClient(stored(), { retry: once, staleOnError: 'never', onStale });
		await settle(client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 4 * HOUR);
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 500 });
		expect(onStale).not.toHaveBeenCalled();
	});

	it("'reads-and-refresh' keeps the 24-hour ceiling, the auth rule and the miss rule", async () => {
		const aged = testClient(stored(), { retry: once, staleOnError: 'reads-and-refresh' });
		await settle(aged.client.getEventsByVenue('V1'));
		vi.setSystemTime(NOW + 24 * HOUR + 1000);
		await expect(settle(aged.client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});

		vi.setSystemTime(NOW);
		const refused = testClient(
			firstThen(respond(200, eventsBody([rawEvent()])), () => respond(401, {})),
			{ retry: once, staleOnError: 'reads-and-refresh' },
		);
		await settle(refused.client.getEventsByVenue('V1'));
		await expect(settle(refused.client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 401,
		});

		const empty = testClient(
			firstThen(respond(200, eventsBody([])), () => respond(500, {})),
			{ retry: once, staleOnError: 'reads-and-refresh' },
		);
		await settle(empty.client.getEventsByVenue('V1'));
		await expect(settle(empty.client.getEventsByVenue('V1', { refresh: true }))).rejects.toMatchObject({
			status: 500,
		});
	});

	it('refuses an unknown mode', () => {
		expect(() => testClient(() => respond(200, {}), { staleOnError: 'always' as never })).toThrow(
			"ticketmaster: `staleOnError` must be 'never', 'reads' or 'reads-and-refresh', got \"always\".",
		);
	});
});

describe('ticketmaster keywordFallbackPageSize', () => {
	const router: Router = ({ path }) =>
		path === '/attractions.json' ? respond(200, attractionsBody([])) : respond(200, eventsBody([]));

	it('asks the keyword search for 50 events by default and for the configured number otherwise', async () => {
		const standard = testClient(router);
		await settle(standard.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(standard.calls.at(-1)?.params.get('keyword')).toBe('Nova Lark');
		expect(standard.calls.at(-1)?.params.get('size')).toBe('50');

		const configured = testClient(router, { keywordFallbackPageSize: 30 });
		await settle(configured.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(configured.calls.at(-1)?.params.get('size')).toBe('30');
	});

	it('reports a full page of the configured size as truncated when the answer names no total', async () => {
		const full: Router = ({ path }) =>
			path === '/attractions.json'
				? respond(200, attractionsBody([]))
				: respond(200, pagelessEventsBody([rawEvent({ id: 'E1' }), rawEvent({ id: 'E2' })]));
		const two = testClient(full, { keywordFallbackPageSize: 2 });
		expect((await settle(two.client.getEventsForArtist({ name: 'Nova Lark' }))).truncated).toBe(true);
		const three = testClient(full, { keywordFallbackPageSize: 3 });
		expect((await settle(three.client.getEventsForArtist({ name: 'Nova Lark' }))).truncated).toBe(false);
	});

	it.each([0, 201, 2.5, -1, Number.NaN])('refuses %s with ConfigError', (value) => {
		expect(() => testClient(router, { keywordFallbackPageSize: value })).toThrow(ConfigError);
	});
});

describe('a per-call retry bound', () => {
	it('with the client policy a throttled request is sent four times', async () => {
		const { client, calls } = testClient(() => throttled('SpikeArrestViolation'));
		await expect(settle(client.getEventsByVenue('V1'))).rejects.toMatchObject({ status: 429 });
		expect(calls).toHaveLength(4);
	});

	it('fails at the first 429 with throttleAttempts: 1, on every kind of read', async () => {
		// Seven throttle answers in a row: the client's own figure is raised so that its run
		// rule (no request after `throttleAttempts` of them in a row) does not refuse a read.
		const { client, calls } = testClient(() => throttled('SpikeArrestViolation'), {
			retry: { throttleAttempts: 10 },
		});
		const retry = { throttleAttempts: 1 };
		const reads: (() => Promise<unknown>)[] = [
			() => client.getEventsByVenue('V1', { retry }),
			() => client.getEvent('E1', { retry }),
			() => client.searchEvents({ keyword: 'nova' }, { retry }),
			() => client.getVenue('V1', { retry }),
			() => client.getAttraction('A1', { retry }),
			() => client.resolveAttraction({ name: 'Nova Lark' }, { retry }),
			() => client.getEventsForArtist({ name: 'Nova Lark' }, { retry }),
		];
		for (const [index, read] of reads.entries()) {
			await expect(settle(read())).rejects.toMatchObject({ status: 429 });
			expect(calls).toHaveLength(index + 1);
		}
	});

	it('does not re-send a 5xx with attempts: 1, and re-sends it once by default', async () => {
		const { client, calls } = testClient(() => respond(503, {}));
		await expect(settle(client.getEventsByVenue('V1', { retry: { attempts: 1 } }))).rejects.toMatchObject(
			{
				status: 503,
			},
		);
		expect(calls).toHaveLength(1);
		await expect(settle(client.getEventsByVenue('V2'))).rejects.toMatchObject({ status: 503 });
		expect(calls).toHaveLength(3);
	});

	it('is capped by the client: a call cannot ask for more sends than the client allows', async () => {
		const failing = testClient(() => respond(500, {}), { retry: { attempts: 2 } });
		await expect(
			settle(failing.client.getEventsByVenue('V1', { retry: { attempts: 5 } })),
		).rejects.toMatchObject({ status: 500 });
		expect(failing.calls).toHaveLength(2);

		// The 500 between the two ends the run of throttle answers: without it the client refuses
		// every request after two in a row, whatever the bound of the call is.
		const mixed = testClient(
			(_request, index) => (index === 1 ? respond(500, {}) : throttled('SpikeArrestViolation')),
			{ retry: { attempts: 3, throttleAttempts: 2 } },
		);
		await expect(
			settle(mixed.client.getEventsByVenue('V1', { retry: { throttleAttempts: 10 } })),
		).rejects.toMatchObject({ status: 429 });
		expect(mixed.calls).toHaveLength(3);
	});

	it("is capped by the client's maxDelayMs: a call cannot wait longer than the client allows", async () => {
		// A 5xx whose Retry-After is above the client's bound is not re-sent, whatever the call asks.
		const named = testClient(() => respond(500, {}, { 'Retry-After': '5' }), {
			retry: { maxDelayMs: 1000 },
		});
		await expect(
			settle(named.client.getEventsByVenue('V1', { retry: { maxDelayMs: 1e9 } })),
		).rejects.toMatchObject({ status: 500 });
		expect(named.calls).toHaveLength(1);

		// The back-off before a re-send stops at the client's bound, not at the call's.
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const sentAt: number[] = [];
		const started = Date.now();
		const backoff = testClient(
			() => {
				sentAt.push(Date.now() - started);
				return respond(500, {});
			},
			{ retry: { baseDelayMs: 5000, maxDelayMs: 1000 } },
		);
		await expect(
			settle(backoff.client.getEventsByVenue('V1', { retry: { maxDelayMs: 1e9 } })),
		).rejects.toMatchObject({ status: 500 });
		expect(sentAt).toEqual([0, 1000]);
	});

	it('gives up at once with maxDelayMs below the shared pause, never sending early', async () => {
		const { client, calls } = testClient(
			firstThen(throttled('SpikeArrestViolation'), () => respond(200, eventsBody([rawEvent()]))),
			{
				retry: { throttleBaseDelayMs: 5000 },
				rateLimit: { requestsPerSecond: 500, minIntervalMs: 0, spikeCooldownMs: 0 },
			},
		);
		const started = Date.now();
		const error = await settle(
			client.getEventsByVenue('V1', { retry: { maxDelayMs: 100 } }).catch((caught: unknown) => caught),
		);
		expect(error).toBeInstanceOf(RateLimitError);
		expect(calls).toHaveLength(1);
		expect(Date.now() - started).toBe(0);
		// A read made inside the pause with the same bound is refused without a request.
		const refused = await settle(
			client.getEventsByVenue('V2', { retry: { maxDelayMs: 100 } }).catch((caught: unknown) => caught),
		);
		expect(refused).toBeInstanceOf(RateLimitError);
		expect((refused as RateLimitError).retryAfterMs).toBe(5000);
		expect(calls).toHaveLength(1);
	});

	it('waits out the shared pause when maxDelayMs allows it', async () => {
		const { client, calls } = testClient(
			firstThen(throttled('SpikeArrestViolation'), () => respond(200, eventsBody([rawEvent()]))),
			{
				retry: { throttleBaseDelayMs: 5000 },
				rateLimit: { requestsPerSecond: 500, minIntervalMs: 0, spikeCooldownMs: 0 },
			},
		);
		const pending = client.getEventsByVenue('V1', { retry: { maxDelayMs: 6000 } });
		await vi.advanceTimersByTimeAsync(4999);
		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(20);
		expect(calls).toHaveLength(2);
		expect((await settle(pending)).events).toHaveLength(1);
	});

	it.each([
		[{ attempts: 0 }, RangeError],
		[{ throttleAttempts: 1.5 }, RangeError],
		[{ maxDelayMs: -1 }, RangeError],
		[{ maxDelayMs: Number.NaN }, RangeError],
		['fast', TypeError],
	])('rejects %j before any request', async (retry, kind) => {
		const { client, calls } = testClient(() => respond(200, eventsBody([])));
		await expect(settle(client.getEventsByVenue('V1', { retry: retry as never }))).rejects.toBeInstanceOf(
			kind,
		);
		expect(calls).toHaveLength(0);
	});
});

describe('every read hands its options to each of its requests', () => {
	const near = { latitude: 52.5, longitude: 13.4, radius: 10 };
	/** Each read with `options` added; one entry per public read that takes them. */
	function reads(
		client: TicketmasterClient,
		options: TicketmasterReadOptions,
	): [string, () => Promise<unknown>][] {
		return [
			['searchEvents', () => client.searchEvents({ keyword: 'nova' }, options)],
			['listEvents', () => client.listEvents({ venueId: 'V9' }, options)],
			['getEventsByAttraction', () => client.getEventsByAttraction('A9', options)],
			['getEventsNear', () => client.getEventsNear(near, options)],
			['getEventsByVenue', () => client.getEventsByVenue('V9', options)],
			['getEvent', () => client.getEvent('E9', options)],
			['countEventsByVenue', () => client.countEventsByVenue(['V9'], options)],
			['searchAttractions', () => client.searchAttractions('nova', options)],
			['getAttraction', () => client.getAttraction('A9', options)],
			['searchVenues', () => client.searchVenues('arena', options)],
			['searchVenuesNear', () => client.searchVenuesNear(near, options)],
			['getVenue', () => client.getVenue('V9', options)],
			['resolveAttraction', () => client.resolveAttraction({ name: 'Nova Lark' }, options)],
			['getEventsForArtist', () => client.getEventsForArtist({ name: 'Nova Lark' }, options)],
		];
	}

	it.each(reads({} as TicketmasterClient, {}).map(([name], index) => [name, index] as const))(
		'%s: `priority` puts its first request before the waiting ones of a lower lane',
		async (_name, index) => {
			const order: string[] = [];
			const client = createTicketmasterClient({
				apiKey: API_KEY,
				fetch: async (url) => {
					const filler = new URL(url).searchParams.get('countryCode');
					order.push(filler ?? 'read');
					return respond(200, filler === null ? {} : eventsBody([]));
				},
				// Default pacing: the first request takes the slot, the others wait for it.
				retry: { attempts: 1 },
			});
			const fillers = ['F0', 'F1', 'F2'].map((countryCode) =>
				settleQuietly(client.searchEvents({ countryCode })),
			);
			const [, read] = reads(client, { priority: 'high' })[index] ?? [];
			const done = settleQuietly(read?.());
			await settle(Promise.all([...fillers, done]));
			expect(order.slice(0, 2)).toEqual(['F0', 'read']);
		},
	);

	it.each(reads({} as TicketmasterClient, {}).map(([name], index) => [name, index] as const))(
		'%s: `retry` bounds the sends of its requests',
		async (_name, index) => {
			const { client, calls } = testClient(() => respond(500, {}));
			const [, read] = reads(client, { retry: { attempts: 1 } })[index] ?? [];
			await expect(settle(read?.() ?? Promise.resolve())).rejects.toMatchObject({ status: 500 });
			expect(calls).toHaveLength(1);
			// Without it, the client's policy re-sends once.
			const [, plain] = reads(client, {})[index] ?? [];
			await expect(settle(plain?.() ?? Promise.resolve())).rejects.toMatchObject({ status: 500 });
			expect(calls).toHaveLength(3);
		},
	);
});

describe('pickTicketmasterImage: nothing inside the band', () => {
	function image(width: number | undefined, ratio = '16_9'): TicketmasterImage {
		return { url: `https://img.example/${String(width)}-${ratio}.jpg`, width, ratio };
	}
	const CARD = { minWidth: 200, maxWidth: 700 };

	it('takes the smallest image above the band, also when smaller ones exist below it', () => {
		expect(pickTicketmasterImage([image(100), image(2048), image(1024), image(150)], CARD)?.width).toBe(
			1024,
		);
	});

	it('takes the widest image below the band when none is above it', () => {
		expect(pickTicketmasterImage([image(100), image(150), image(50)], CARD)?.width).toBe(150);
	});

	it('takes the first image when none states a usable width', () => {
		const blind = [image(undefined), image(0), image(-5)];
		expect(pickTicketmasterImage(blind, CARD)).toBe(blind[0]);
	});

	it('ignores ratio and prefer outside the band', () => {
		const images = [image(2048, '3_2'), image(1024, '4_3'), image(100, '3_2')];
		expect(pickTicketmasterImage(images, { ...CARD, ratio: '3_2', prefer: 'largest' })?.width).toBe(1024);
	});

	it("outOfBand: 'none' answers undefined instead, and changes nothing inside the band", () => {
		const none = { ...CARD, outOfBand: 'none' as const };
		expect(pickTicketmasterImage([image(100), image(2048)], none)).toBeUndefined();
		expect(pickTicketmasterImage([image(undefined)], none)).toBeUndefined();
		expect(pickTicketmasterImage([image(100), image(640), image(2048)], none)?.width).toBe(640);
		expect(
			pickTicketmasterImage([image(100), image(2048)], { ...CARD, outOfBand: 'nearest' })?.width,
		).toBe(2048);
	});

	it('follows the bounds the caller names', () => {
		const images = [image(100), image(305), image(640), image(1024), image(2048)];
		expect(pickTicketmasterImage(images, { minWidth: 300, maxWidth: 400 })?.width).toBe(305);
		expect(pickTicketmasterImage(images, { minWidth: 700, maxWidth: 1500 })?.width).toBe(1024);
		expect(pickTicketmasterImage(images, { minWidth: 3000 })?.width).toBe(2048);
		expect(pickTicketmasterImage(images, { maxWidth: 50 })?.width).toBe(100);
	});

	it('throws TypeError for another outOfBand value', () => {
		expect(() => pickTicketmasterImage([image(100)], { outOfBand: 'first' as never })).toThrow(TypeError);
	});
});
