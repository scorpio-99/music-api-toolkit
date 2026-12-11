import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, RateLimitError, createMemoryCache, type StaleAnswerEvent } from '../../src/core/index';
import { createWikipediaClient } from '../../src/wikipedia/index';
import { DAY_MS } from '../core/helpers';
import {
	CLOSED_MONTHS,
	DE,
	EN,
	MONTHS,
	NOW,
	extractAnswer,
	fakeWikimedia,
	prose,
	rejectionOf,
	throttled,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('wikipedia staleOnError', () => {
	function world(config: Parameters<typeof createWikipediaClient>[0] extends infer C ? Partial<C> : never) {
		let fail = false;
		const events: StaleAnswerEvent[] = [];
		const wikimedia = fakeWikimedia({
			json: () => {
				if (fail) throw throttled();
				return MONTHS;
			},
			action: () => {
				if (fail) throw throttled();
				return extractAnswer({ title: EN.title, html: `<p>${prose(4)}</p>` });
			},
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache: createMemoryCache(),
			now: () => Date.now(),
			onStale: (event) => events.push(event),
			...config,
		});
		return {
			wikipedia,
			events,
			breakNetwork: () => {
				fail = true;
			},
		};
	}

	function start(): void {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	}

	it("defaults to 'never': a failed read rejects although an older copy is stored", async () => {
		start();
		const { wikipedia, events, breakNetwork } = world({});
		const window = { kind: 'range', start: '20260701', end: '20260930', granularity: 'monthly' } as const;
		await wikipedia.getPageviews(EN, { window });
		await wikipedia.getBiography(EN);
		breakNetwork();
		vi.setSystemTime(NOW + 8 * DAY_MS);
		expect(await rejectionOf(wikipedia.getPageviews(EN, { window }))).toBeInstanceOf(RateLimitError);
		expect(await rejectionOf(wikipedia.getBiography(EN))).toBeInstanceOf(RateLimitError);
		expect(events).toEqual([]);
	});

	it("'reads': series, totals and extracts are answered from the older copy and reported; a refresh surfaces", async () => {
		start();
		const { wikipedia, events, breakNetwork } = world({ staleOnError: 'reads' });
		const window = { kind: 'range', start: '20260701', end: '20260930', granularity: 'monthly' } as const;
		await wikipedia.getPageviews(EN, { window });
		await wikipedia.getPageviewTotal([DE], { window, totalStore: 'total' });
		const fresh = await wikipedia.getBiography(EN);
		breakNetwork();
		vi.setSystemTime(NOW + 8 * DAY_MS);
		expect((await wikipedia.getPageviews(EN, { window })).total).toBe(1400);
		expect((await wikipedia.getPageviewTotal([DE], { window, totalStore: 'total' })).total).toBe(1400);
		expect(await wikipedia.getBiography(EN)).toEqual(fresh);
		expect(events.map((event) => event.key.split(':').slice(0, 2).join(':'))).toEqual([
			'wikipedia:pageviews',
			'wikipedia:pageview-total',
			'wikipedia:extract',
		]);
		expect(
			events.every((event) => event.ageMs === 8 * DAY_MS && event.error instanceof RateLimitError),
		).toBe(true);
		expect(await rejectionOf(wikipedia.getPageviews(EN, { window, refresh: true }))).toBeInstanceOf(
			RateLimitError,
		);
		expect(events).toHaveLength(3);
	});

	it("'reads-and-refresh': a failed refresh is answered from the stored copy", async () => {
		start();
		const { wikipedia, events, breakNetwork } = world({ staleOnError: 'reads-and-refresh' });
		await wikipedia.getPageviews(EN);
		breakNetwork();
		expect((await wikipedia.getPageviews(EN, { refresh: true })).total).toBe(1400);
		expect(events).toHaveLength(1);
	});

	it('never answers from a copy older than ttl.maxStaleMs, and never from a stored miss', async () => {
		start();
		let fail = false;
		const wikimedia = fakeWikimedia({
			json: (call) => {
				if (fail) throw throttled();
				return call.url.includes('de.wikipedia') ? null : MONTHS;
			},
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			// The caller's own cache keeps copies for 30 days: the client's bound must hold anyway.
			cache: createMemoryCache(),
			now: () => Date.now(),
			staleOnError: 'reads-and-refresh',
			ttl: { maxStaleMs: 9 * DAY_MS },
		});
		// A fixed window: the default one moves on with the clock, and a later read under another
		// key would reject whatever the age bound says.
		const read = { window: CLOSED_MONTHS } as const;
		await wikipedia.getPageviews(EN, read);
		await wikipedia.getPageviews(DE, read);
		await wikipedia.getPageviewTotal([DE], { ...read, totalStore: 'total' });
		fail = true;
		vi.setSystemTime(NOW + 8 * DAY_MS);
		expect((await wikipedia.getPageviews(EN, read)).total).toBe(1400);
		// "No data for this title" is no evidence once the source cannot be asked.
		expect(await rejectionOf(wikipedia.getPageviews(DE, read))).toBeInstanceOf(RateLimitError);
		expect(
			await rejectionOf(wikipedia.getPageviewTotal([DE], { ...read, totalStore: 'total' })),
		).toBeInstanceOf(RateLimitError);
		vi.setSystemTime(NOW + 9 * DAY_MS);
		expect((await wikipedia.getPageviews(EN, read)).total).toBe(1400);
		vi.setSystemTime(NOW + 9 * DAY_MS + 1);
		expect(await rejectionOf(wikipedia.getPageviews(EN, read))).toBeInstanceOf(RateLimitError);
	});

	it('bounds the age of a copy by 30 days without a configured ttl.maxStaleMs', async () => {
		start();
		const { wikipedia, events, breakNetwork } = world({ staleOnError: 'reads', cache: undefined });
		const read = { window: CLOSED_MONTHS } as const;
		const text = await wikipedia.getBiography(EN);
		await wikipedia.getPageviews(EN, read);
		breakNetwork();
		vi.setSystemTime(NOW + 30 * DAY_MS);
		expect(await wikipedia.getBiography(EN)).toEqual(text);
		expect((await wikipedia.getPageviews(EN, read)).total).toBe(1400);
		expect(events.map((event) => event.ageMs)).toEqual([30 * DAY_MS, 30 * DAY_MS]);
		vi.setSystemTime(NOW + 30 * DAY_MS + 1);
		expect(await rejectionOf(wikipedia.getBiography(EN))).toBeInstanceOf(RateLimitError);
		expect(await rejectionOf(wikipedia.getPageviews(EN, read))).toBeInstanceOf(RateLimitError);
	});

	it('refuses an unknown mode, an onStale that is no function and a negative bound', () => {
		const wikimedia = fakeWikimedia();
		const create = (extra: object) => () =>
			createWikipediaClient({ wikimedia: wikimedia.client, ...extra });
		expect(create({ staleOnError: 'always' })).toThrow(
			"wikipedia: `staleOnError` must be 'never', 'reads' or 'reads-and-refresh', got \"always\".",
		);
		expect(create({ onStale: 5 })).toThrow(ConfigError);
		expect(create({ ttl: { maxStaleMs: -1 } })).toThrow(ConfigError);
		expect(create({ ttl: { maxStaleMs: 0 } })).not.toThrow();
	});
});

describe('stale answers of the biography and of the stored total', () => {
	it('answer neither from a stored miss nor from a copy older than ttl.maxStaleMs', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		let fail = false;
		const wikimedia = fakeWikimedia({
			action: (call) => {
				if (fail) throw throttled();
				if (call.params.titles === EN.title) {
					return extractAnswer({ title: EN.title, html: `<p>${prose(4)}</p>` });
				}
				return call.params.titles === 'Empty Example'
					? extractAnswer({ title: 'Empty Example', html: '' })
					: extractAnswer({ title: call.params.titles ?? '', missing: true });
			},
			json: () => {
				if (fail) throw throttled();
				return MONTHS;
			},
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache: createMemoryCache(),
			now: () => Date.now(),
			staleOnError: 'reads',
			ttl: { maxStaleMs: 9 * DAY_MS },
		});
		const missing = { language: 'en', title: 'Missing Example' };
		const empty = { language: 'en', title: 'Empty Example' };
		const total = { window: CLOSED_MONTHS, totalStore: 'total' } as const;
		const text = await wikipedia.getBiography(EN);
		expect(await wikipedia.getBiography(missing)).toBeNull();
		expect(await wikipedia.getBiography(empty)).toBeNull();
		await wikipedia.getPageviewTotal([EN], total);
		fail = true;
		vi.setSystemTime(NOW + 8 * DAY_MS);
		expect(await wikipedia.getBiography(EN)).toEqual(text);
		// A remembered "no article" or empty extract is no evidence once the source cannot be asked.
		expect(await rejectionOf(wikipedia.getBiography(missing))).toBeInstanceOf(RateLimitError);
		expect(await rejectionOf(wikipedia.getBiography(empty))).toBeInstanceOf(RateLimitError);
		expect((await wikipedia.getPageviewTotal([EN], total)).total).toBe(1400);
		vi.setSystemTime(NOW + 9 * DAY_MS + 1);
		expect(await rejectionOf(wikipedia.getBiography(EN))).toBeInstanceOf(RateLimitError);
		expect(await rejectionOf(wikipedia.getPageviewTotal([EN], total))).toBeInstanceOf(RateLimitError);
	});
});
