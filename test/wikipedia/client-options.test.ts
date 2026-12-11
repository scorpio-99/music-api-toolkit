import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, RateLimitError, createMemoryCache, type StaleAnswerEvent } from '../../src/core/index';
import {
	cleanWikipediaBiographyExtract,
	createWikipediaClient,
	type WikipediaArticle,
} from '../../src/wikipedia/index';
import {
	at,
	extractAnswer,
	fakeWikimedia,
	pageviewAnswer,
	prose,
	recordingCache,
	rejectionOf,
} from './fixtures';

const DAY = 24 * 60 * 60 * 1000;
const NOW = at('2026-10-26T12:00:00Z');
const EN: WikipediaArticle = { language: 'en', title: 'The Example Band' };
const DE: WikipediaArticle = { language: 'de', title: 'Beispielband' };
const MONTHS = pageviewAnswer([
	['20260701', 100],
	['20260801', 1000],
	['20260901', 300],
]);

function down(): RateLimitError {
	return new RateLimitError('wikimedia: throttled', {
		provider: 'wikimedia',
		status: 429,
		url: 'https://x',
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe('getPageviewSpike: leadInDays', () => {
	const windowOf = (url: string | undefined): string => (url ?? '').split('/daily/')[1] ?? '';

	it('reads 7 days in front of both periods by default', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviewSpike([EN]);
		// 7 + 53 + 7 days, ending two days before "today".
		expect(windowOf(wikimedia.json[0]?.url)).toBe('20260819/20261024');
	});

	it('sizes the window with the lead-in the call names, 0 included', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviewSpike([EN], { leadInDays: 1 });
		await wikipedia.getPageviewSpike([EN], { leadInDays: 0 });
		await wikipedia.getPageviewSpike([EN], { recentDays: 7, baselineDays: 53, leadInDays: 30 });
		expect(wikimedia.json.map((call) => windowOf(call.url))).toEqual([
			'20260825/20261024',
			'20260826/20261024',
			'20260727/20261024',
		]);
	});

	it.each([-1, 1.5, Number.NaN, '7'])('rejects %s with RangeError before any request', async (value) => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		expect(
			await rejectionOf(wikipedia.getPageviewSpike([EN], { leadInDays: value as never })),
		).toBeInstanceOf(RangeError);
		expect(wikimedia.json).toHaveLength(0);
	});
});

describe('pageview reads: a per-call now', () => {
	it('resolves the window from the instant the call names instead of the client clock', async () => {
		const wikimedia = fakeWikimedia({ json: () => MONTHS });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviews(EN, { window: { kind: 'days', count: 3 } });
		await wikipedia.getPageviews(EN, {
			window: { kind: 'days', count: 3 },
			now: at('2026-01-10T00:00:00Z'),
		});
		await wikipedia.getPageviewTotal([EN], {
			window: { kind: 'months', count: 1 },
			now: at('2025-03-15T00:00:00Z'),
		});
		await wikipedia.getPageviewSpike([EN], { leadInDays: 0, now: at('2026-01-10T00:00:00Z') });
		expect(wikimedia.json.map((call) => call.url.split('/The_Example_Band/')[1])).toEqual([
			'daily/20261022/20261024',
			'daily/20260106/20260108',
			'monthly/20250201/20250228',
			'daily/20251110/20260108',
		]);
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, '2026-01-10'])(
		'rejects %s with RangeError',
		async (value) => {
			const wikimedia = fakeWikimedia({ json: () => MONTHS });
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
			expect(await rejectionOf(wikipedia.getPageviews(EN, { now: value as never }))).toBeInstanceOf(
				RangeError,
			);
			expect(wikimedia.json).toHaveLength(0);
		},
	);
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
				if (call.url.includes('de.wikipedia')) throw down();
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

describe('biography.closingMarks', () => {
	const body = prose(3);

	it('looks past the default marks, and past the configured ones instead when given', () => {
		const quoted = `${body} Critics called the record 「a triumph.」`;
		// Not a default mark: the text is cut back to the sentence before.
		expect(cleanWikipediaBiographyExtract(`<p>${quoted}</p>`)).toEqual({ text: body, truncated: true });
		expect(cleanWikipediaBiographyExtract(`<p>${quoted}</p>`, { closingMarks: ['」'] })).toEqual({
			text: quoted,
			truncated: false,
		});
		// The configured list replaces the default one.
		const plain = `${body} Critics called the record "a triumph."`;
		expect(cleanWikipediaBiographyExtract(`<p>${plain}</p>`)).toEqual({ text: plain, truncated: false });
		expect(cleanWikipediaBiographyExtract(`<p>${plain}</p>`, { closingMarks: ['」'] })).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('takes a run of marks and marks of more than one character', () => {
		const text = `${body} They sang ("la la.")''`;
		expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`, { closingMarks: ["''", '"', ')'] })).toEqual({
			text,
			truncated: false,
		});
	});

	it('an empty list judges the text on its very last character', () => {
		const text = `${body} Critics called the record "a triumph."`;
		expect(cleanWikipediaBiographyExtract(`<p>${text}</p>`, { closingMarks: [] })).toEqual({
			text: body,
			truncated: true,
		});
	});

	it('is a client option that getBiography applies', async () => {
		const html = `<p>${body} Critics called the record 「a triumph.」</p>`;
		const wikimedia = fakeWikimedia({ action: () => extractAnswer({ title: EN.title, html }) });
		const standard = createWikipediaClient({ wikimedia: wikimedia.client });
		const configured = createWikipediaClient({
			wikimedia: wikimedia.client,
			biography: { closingMarks: ['」'] },
		});
		expect((await standard.getBiography(EN))?.text).toBe(body);
		expect((await configured.getBiography(EN))?.text).toBe(
			`${body} Critics called the record 「a triumph.」`,
		);
	});

	it.each([['x', ''], 'x', [1]])('refuses %j with ConfigError', (value) => {
		const wikimedia = fakeWikimedia();
		expect(() =>
			createWikipediaClient({
				wikimedia: wikimedia.client,
				biography: { closingMarks: value as never },
			}),
		).toThrow(ConfigError);
	});
});

describe('wikipedia staleOnError', () => {
	function world(config: Parameters<typeof createWikipediaClient>[0] extends infer C ? Partial<C> : never) {
		let fail = false;
		const events: StaleAnswerEvent[] = [];
		const wikimedia = fakeWikimedia({
			json: () => {
				if (fail) throw down();
				return MONTHS;
			},
			action: () => {
				if (fail) throw down();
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
		vi.setSystemTime(NOW + 8 * DAY);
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
		vi.setSystemTime(NOW + 8 * DAY);
		expect((await wikipedia.getPageviews(EN, { window })).total).toBe(1400);
		expect((await wikipedia.getPageviewTotal([DE], { window, totalStore: 'total' })).total).toBe(1400);
		expect(await wikipedia.getBiography(EN)).toEqual(fresh);
		expect(events.map((event) => event.key.split(':').slice(0, 2).join(':'))).toEqual([
			'wikipedia:pageviews',
			'wikipedia:pageview-total',
			'wikipedia:extract',
		]);
		expect(
			events.every((event) => event.ageMs === 8 * DAY && event.error instanceof RateLimitError),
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
				if (fail) throw down();
				return call.url.includes('de.wikipedia') ? null : MONTHS;
			},
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			now: () => NOW,
			staleOnError: 'reads-and-refresh',
			ttl: { maxStaleMs: 9 * DAY },
		});
		await wikipedia.getPageviews(EN);
		await wikipedia.getPageviews(DE);
		await wikipedia.getPageviewTotal([DE], { totalStore: 'total' });
		fail = true;
		vi.setSystemTime(NOW + 8 * DAY);
		expect((await wikipedia.getPageviews(EN)).total).toBe(1400);
		// "No data for this title" is no evidence once the source cannot be asked.
		expect(await rejectionOf(wikipedia.getPageviews(DE))).toBeInstanceOf(RateLimitError);
		expect(await rejectionOf(wikipedia.getPageviewTotal([DE], { totalStore: 'total' }))).toBeInstanceOf(
			RateLimitError,
		);
		vi.setSystemTime(NOW + 9 * DAY + 1);
		expect(await rejectionOf(wikipedia.getPageviews(EN))).toBeInstanceOf(RateLimitError);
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
				if (fail) throw down();
				return call.params.titles === EN.title
					? extractAnswer({ title: EN.title, html: `<p>${prose(4)}</p>` })
					: extractAnswer({ title: call.params.titles ?? '', missing: true });
			},
			json: () => {
				if (fail) throw down();
				return MONTHS;
			},
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			cache: createMemoryCache(),
			now: () => Date.now(),
			staleOnError: 'reads',
			ttl: { maxStaleMs: 9 * DAY },
		});
		const missing = { language: 'en', title: 'Missing Example' };
		const text = await wikipedia.getBiography(EN);
		expect(await wikipedia.getBiography(missing)).toBeNull();
		await wikipedia.getPageviewTotal([EN], { totalStore: 'total' });
		fail = true;
		vi.setSystemTime(NOW + 8 * DAY);
		expect(await wikipedia.getBiography(EN)).toEqual(text);
		// A remembered "no article" is no evidence once the source cannot be asked.
		expect(await rejectionOf(wikipedia.getBiography(missing))).toBeInstanceOf(RateLimitError);
		expect((await wikipedia.getPageviewTotal([EN], { totalStore: 'total' })).total).toBe(1400);
		vi.setSystemTime(NOW + 9 * DAY + 1);
		expect(await rejectionOf(wikipedia.getBiography(EN))).toBeInstanceOf(RateLimitError);
		expect(await rejectionOf(wikipedia.getPageviewTotal([EN], { totalStore: 'total' }))).toBeInstanceOf(
			RateLimitError,
		);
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
		expect(cache.writes.map((write) => write.ttlMs)).toEqual([DAY, DAY]);
	});
});
