import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, RateLimitError } from '../../src/core/index';
import { createWikipediaClient } from '../../src/wikipedia/index';
import { DAY_MS, deferred, flush, type Deferred } from '../core/helpers';
import {
	DE,
	EN,
	JA,
	MONTHS,
	NOW,
	at,
	byEdition,
	fakeWikimedia,
	pageviewAnswer,
	recordingCache,
	rejectionOf,
	throttled,
} from './fixtures';

afterEach(() => {
	vi.useRealTimers();
});

describe('getPageviewTotal', () => {
	it('passes a low priority to the gate', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviewTotal([EN, DE], { priority: 'low' });
		expect(wikimedia.json.map((call) => call.options)).toEqual([
			{ priority: 'low', ticket: { kind: 'queue-ticket' } },
			{ priority: 'low', ticket: { kind: 'queue-ticket' } },
		]);
		// One ticket for both editions of the call: it keeps its place between them.
		expect(wikimedia.json[0]?.options?.ticket).toBe(wikimedia.json[1]?.options?.ticket);
	});

	it('sums the editions and lists them in input order', async () => {
		const wikimedia = fakeWikimedia({
			json: byEdition({
				en: MONTHS,
				de: pageviewAnswer([
					['20260801', 10],
					['20260901', 20],
				]),
				ja: null,
			}),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });

		const total = await wikipedia.getPageviewTotal([JA, EN, DE]);

		expect(total).toEqual({
			total: 1430,
			window: { start: '20150701', end: '20260930', granularity: 'monthly' },
			editions: [
				{ article: JA, total: 0 },
				{ article: EN, total: 1400 },
				{ article: DE, total: 30 },
			],
		});
	});

	it('counts the same article once and two titles of one edition twice', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			now: () => NOW,
			cache: false,
		});

		const total = await wikipedia.getPageviewTotal([
			EN,
			{ language: 'en', title: 'The_Example_Band' },
			{ language: 'en', title: ' The Example Band ' },
			{ language: 'en', title: 'The Example Band (album)' },
		]);

		expect(total.total).toBe(2800);
		expect(total.editions.map((edition) => edition.article.title)).toEqual([
			'The Example Band',
			'The Example Band (album)',
		]);
		expect(wikimedia.json).toHaveLength(2);
	});

	it('is 0 without a request for an empty list, and 0 when no edition has data', async () => {
		const wikimedia = fakeWikimedia({ json: () => null });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		expect(await wikipedia.getPageviewTotal([])).toEqual({
			total: 0,
			window: { start: '20150701', end: '20260930', granularity: 'monthly' },
			editions: [],
		});
		expect(wikimedia.json).toEqual([]);
		expect((await wikipedia.getPageviewTotal([EN, DE])).total).toBe(0);
	});

	it('validates every article before the first request', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		expect(
			await rejectionOf(wikipedia.getPageviewTotal([EN, { language: 'DE', title: 'X' }])),
		).toBeInstanceOf(TypeError);
		expect(wikimedia.json).toEqual([]);
	});

	it('sends the next edition only after the one before it settled', async () => {
		const gates: Deferred<unknown>[] = [];
		const wikimedia = fakeWikimedia({
			json: () => {
				const gate = deferred<unknown>();
				gates.push(gate);
				return gate.promise;
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });

		const pending = wikipedia.getPageviewTotal([EN, DE, JA]);
		await flush();
		expect(wikimedia.json.map((call) => call.url.split('/')[8])).toEqual(['en.wikipedia']);

		gates[0]?.resolve(MONTHS);
		await flush();
		expect(wikimedia.json.map((call) => call.url.split('/')[8])).toEqual([
			'en.wikipedia',
			'de.wikipedia',
		]);
		await flush();
		expect(wikimedia.json).toHaveLength(2);

		gates[1]?.resolve(MONTHS);
		await flush();
		expect(wikimedia.json).toHaveLength(3);
		gates[2]?.resolve(MONTHS);

		expect((await pending).total).toBe(4200);
		expect(wikimedia.maxInFlight()).toBe(1);
	});

	it('rejects for a failed edition, sends nothing after it, and a retry asks only for the rest', async () => {
		const failure = new RateLimitError('synthetic', {
			provider: 'wikimedia',
			status: 429,
			url: 'https://x.test/',
		});
		const table: Record<string, unknown> = { en: MONTHS, de: failure, ja: MONTHS };
		const wikimedia = fakeWikimedia({ json: byEdition(table) });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });
		const editions = () => wikimedia.json.map((call) => call.url.split('/')[8]);

		expect(await rejectionOf(wikipedia.getPageviewTotal([EN, DE, JA]))).toBe(failure);
		expect(editions()).toEqual(['en.wikipedia', 'de.wikipedia']);
		expect(cache.keys()).toEqual([
			'wikipedia:pageviews:v1:en:The Example Band:all-access:user:monthly:20150701:20260930',
		]);

		table.de = pageviewAnswer([['20260901', 5]]);
		const total = await wikipedia.getPageviewTotal([EN, DE, JA]);
		expect(total.total).toBe(2805);
		expect(editions()).toEqual(['en.wikipedia', 'de.wikipedia', 'de.wikipedia', 'ja.wikipedia']);
	});

	it('uses one window for every edition when the clock crosses a month mid-call', async () => {
		// The first read of the clock is inside October's lag, any later one is past it.
		const clock = vi
			.fn<() => number>()
			.mockReturnValueOnce(at('2026-10-03T23:59:59Z'))
			.mockReturnValue(at('2026-10-04T00:00:30Z'));
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: clock });

		const total = await wikipedia.getPageviewTotal([EN, DE, JA]);

		expect(clock).toHaveBeenCalledTimes(1);
		expect(total.window.end).toBe('20260831');
		expect(wikimedia.json.map((call) => call.url.split('/').pop())).toEqual([
			'20260831',
			'20260831',
			'20260831',
		]);
	});

	it('gives "no number" instead of 0 or a failure with one line of caller code', async () => {
		const figure = (client: ReturnType<typeof createWikipediaClient>) =>
			client
				.getPageviewTotal([EN, DE])
				.then((result) => (result.total > 0 ? result.total : null))
				.catch(() => null);
		const none = fakeWikimedia({ json: () => null });
		const failing = fakeWikimedia({
			json: () => {
				throw new Error('synthetic');
			},
		});
		const some = fakeWikimedia({ json: () => MONTHS });
		expect(await figure(createWikipediaClient({ wikimedia: none.client, now: () => NOW }))).toBeNull();
		expect(await figure(createWikipediaClient({ wikimedia: failing.client, now: () => NOW }))).toBeNull();
		expect(await figure(createWikipediaClient({ wikimedia: some.client, now: () => NOW }))).toBe(2800);
	});
});

describe('getPageviewTotal: totalStore', () => {
	it("'series' (the default) stores the series, the entry getPageviews reads", async () => {
		const cache = recordingCache();
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });
		await wikipedia.getPageviewTotal([EN]);
		const stored = await cache.peek<{ points: unknown[] }>(cache.writes[0]?.key ?? '');
		expect(cache.writes[0]?.key.startsWith('wikipedia:pageviews:v1:en:')).toBe(true);
		expect(stored?.value.points).toHaveLength(3);
		await wikipedia.getPageviews(EN);
		expect(wikimedia.json).toHaveLength(1);
	});

	it("'total' stores the one number under a key of its own and answers the same figure", async () => {
		const cache = recordingCache();
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			now: () => NOW,
			pageviews: { totalStore: 'total' },
		});
		const total = await wikipedia.getPageviewTotal([EN, DE]);
		expect(total).toEqual({
			total: 2800,
			window: { start: '20150701', end: '20260930', granularity: 'monthly' },
			editions: [
				{ article: EN, total: 1400 },
				{ article: DE, total: 1400 },
			],
		});
		expect(cache.writes.map((write) => write.key)).toEqual([
			'wikipedia:pageview-total:v1:en:The Example Band:all-access:user:monthly:20150701:20260930',
			'wikipedia:pageview-total:v1:de:Beispielband:all-access:user:monthly:20150701:20260930',
		]);
		expect((await cache.peek(cache.writes[0]?.key ?? ''))?.value).toBe(1400);
		// A monthly total lives as long as a monthly series: 7 days by default.
		expect(cache.writes.map((write) => write.ttlMs)).toEqual([7 * DAY_MS, 7 * DAY_MS]);
		// Answered from the stored numbers, one edition after the other.
		await wikipedia.getPageviewTotal([EN, DE]);
		expect(wikimedia.json).toHaveLength(2);
		expect(wikimedia.maxInFlight()).toBe(1);
	});

	it('keeps the two stores apart: a series read never takes a stored number for a series', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviewTotal([EN], { totalStore: 'total' });
		const series = await wikipedia.getPageviews(EN);
		expect(series.points).toHaveLength(3);
		expect(wikimedia.json).toHaveLength(2);
		// And the other way round: the per-call choice reads its own entry.
		await wikipedia.getPageviewTotal([EN], { totalStore: 'total' });
		await wikipedia.getPageviewTotal([EN]);
		expect(wikimedia.json).toHaveLength(2);
	});

	it('rejects as a whole when an edition fails, and stores no zero for it', async () => {
		const cache = recordingCache();
		const wikimedia = fakeWikimedia({
			json: (call) => {
				if (call.url.includes('de.wikipedia')) throw throttled();
				return MONTHS;
			},
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache,
			now: () => NOW,
			pageviews: { totalStore: 'total' },
		});
		expect(await rejectionOf(wikipedia.getPageviewTotal([EN, DE]))).toBeInstanceOf(RateLimitError);
		expect(cache.writes).toHaveLength(1);
	});

	it('refuses another value: ConfigError in the config, TypeError on a call', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		expect(() =>
			createWikipediaClient({ wikimedia: wikimedia.client, pageviews: { totalStore: 'sum' as never } }),
		).toThrow(ConfigError);
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		expect(
			await rejectionOf(wikipedia.getPageviewTotal([EN], { totalStore: 'sum' as never })),
		).toBeInstanceOf(TypeError);
	});
});

describe("totalStore: 'total' and its entry", () => {
	it('goes to the network on refresh and keeps a daily total for the daily lifetime', async () => {
		let views = 100;
		const wikimedia = fakeWikimedia({
			json: () => pageviewAnswer([['20261020', views]]),
		});
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });
		const daily = { window: { kind: 'days', count: 7 }, totalStore: 'total' } as const;
		expect((await wikipedia.getPageviewTotal([EN], daily)).total).toBe(100);
		views = 250;
		expect((await wikipedia.getPageviewTotal([EN], daily)).total).toBe(100);
		expect((await wikipedia.getPageviewTotal([EN], { ...daily, refresh: true })).total).toBe(250);
		expect(wikimedia.json).toHaveLength(2);
		expect(cache.writes.map((write) => write.ttlMs)).toEqual([DAY_MS, DAY_MS]);
	});
});
