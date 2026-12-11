import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, RateLimitError, type StaleAnswerEvent } from '../../src/core/index';
import {
	cleanWikipediaBiographyExtract,
	createWikipediaClient,
	measureWikipediaPageviewSpike,
	mergeWikipediaCleanupRules,
	resolveWikipediaPageviewWindow,
	type WikipediaArticle,
	type WikipediaTtlConfig,
} from '../../src/wikipedia/index';
import {
	at,
	dailySeries,
	extractAnswer,
	fakeWikimedia,
	pageviewAnswer,
	prose,
	rejectionOf,
} from './fixtures';

const DAY = 24 * 60 * 60 * 1000;
const NOW = at('2026-10-26T12:00:00Z');
const EN: WikipediaArticle = { language: 'en', title: 'The Example Band' };
const MONTHS = pageviewAnswer([
	['20260701', 100],
	['20260801', 1000],
	['20260901', 300],
]);

afterEach(() => {
	vi.useRealTimers();
});

describe('a lifetime of 0: fetched, never stored', () => {
	/** A client over the default memory cache with `ttl`, an article that exists (`hit`) or not. */
	function world(ttl: WikipediaTtlConfig, hit = true) {
		const wikimedia = fakeWikimedia({
			action: () =>
				hit
					? extractAnswer({ title: EN.title, html: `<p>${prose(4)}</p>` })
					: extractAnswer({ title: EN.title, missing: true }),
			json: () => MONTHS,
		});
		return {
			wikimedia,
			wikipedia: createWikipediaClient({ wikimedia: wikimedia.client, ttl, now: () => NOW }),
		};
	}

	it('`biographyMs: 0` reads an extract (and, by default, a miss) on every call', async () => {
		for (const hit of [true, false]) {
			const { wikimedia, wikipedia } = world({ biographyMs: 0 }, hit);
			await wikipedia.getBiography(EN);
			await wikipedia.getBiography(EN);
			expect(wikimedia.actions).toHaveLength(2);
		}
	});

	it('`biographyMissMs: 0` reads a miss on every call and still stores a hit', async () => {
		const miss = world({ biographyMissMs: 0 }, false);
		await miss.wikipedia.getBiography(EN);
		await miss.wikipedia.getBiography(EN);
		expect(miss.wikimedia.actions).toHaveLength(2);

		const hit = world({ biographyMissMs: 0 }, true);
		await hit.wikipedia.getBiography(EN);
		await hit.wikipedia.getBiography(EN);
		expect(hit.wikimedia.actions).toHaveLength(1);
	});

	it.each([
		['pageviewsMonthlyMs', { kind: 'months', count: 3 }],
		['pageviewsDailyMs', { kind: 'days', count: 3 }],
	] as const)(
		'`%s: 0` reads the series on every call; the other granularity is stored',
		async (field, window) => {
			const { wikimedia, wikipedia } = world({ [field]: 0 });
			await wikipedia.getPageviews(EN, { window });
			await wikipedia.getPageviews(EN, { window });
			expect(wikimedia.json).toHaveLength(2);
			const other =
				window.kind === 'days'
					? ({ kind: 'months', count: 3 } as const)
					: ({ kind: 'days', count: 3 } as const);
			await wikipedia.getPageviews(EN, { window: other });
			await wikipedia.getPageviews(EN, { window: other });
			expect(wikimedia.json).toHaveLength(3);
		},
	);

	it('`pageviewsMonthlyMs: 0` stores no total either', async () => {
		const { wikimedia, wikipedia } = world({ pageviewsMonthlyMs: 0 });
		await wikipedia.getPageviewTotal([EN], { totalStore: 'total' });
		await wikipedia.getPageviewTotal([EN], { totalStore: 'total' });
		expect(wikimedia.json).toHaveLength(2);
	});

	it('a lifetime that is null, negative, infinite or no number is a ConfigError naming the field', () => {
		const wikimedia = fakeWikimedia();
		for (const value of [null, -1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
			for (const field of [
				'biographyMs',
				'biographyMissMs',
				'pageviewsMonthlyMs',
				'pageviewsDailyMs',
				'maxStaleMs',
			]) {
				expect(() =>
					createWikipediaClient({ wikimedia: wikimedia.client, ttl: { [field]: value as number } }),
				).toThrow(new RegExp(`^wikipedia: \`ttl\\.${field}\` must`));
				expect(() =>
					createWikipediaClient({ wikimedia: wikimedia.client, ttl: { [field]: value as number } }),
				).toThrow(ConfigError);
			}
		}
	});

	it('a field given as undefined takes its default', async () => {
		const { wikimedia, wikipedia } = world({ biographyMs: undefined, maxStaleMs: undefined });
		await wikipedia.getBiography(EN);
		await wikipedia.getBiography(EN);
		expect(wikimedia.actions).toHaveLength(1);
	});
});

describe('the pageview reads over several articles take { titles }', () => {
	function totals(): { wikipedia: ReturnType<typeof createWikipediaClient> } {
		const views: Record<string, number> = { en: 100, de: 20, no: 3 };
		const wikimedia = fakeWikimedia({
			json: (call) => {
				const edition = /per-article\/([a-z-]+)\.wikipedia\//.exec(call.url)?.[1] ?? '';
				return pageviewAnswer([['20260901', views[edition] ?? 0]]);
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		return { wikipedia };
	}

	it('getPageviewTotal sums one article per entry, in key order', async () => {
		const { wikipedia } = totals();
		const result = await wikipedia.getPageviewTotal({
			titles: { en: 'The Example Band', de: 'Beispielband' },
		});
		expect(result.total).toBe(120);
		expect(result.editions).toEqual([
			{ article: { language: 'en', title: 'The Example Band' }, total: 100 },
			{ article: { language: 'de', title: 'Beispielband' }, total: 20 },
		]);
	});

	it('reads an alias key as its edition, and the edition`s own entry wins over it', async () => {
		const { wikipedia } = totals();
		const alias = await wikipedia.getPageviewTotal({ titles: { nb: 'Eksempel' } });
		expect(alias.editions).toEqual([{ article: { language: 'no', title: 'Eksempel' }, total: 3 }]);
		const both = await wikipedia.getPageviewTotal({ titles: { nb: 'Alias', no: 'Eksempel' } });
		expect(both.editions).toEqual([{ article: { language: 'no', title: 'Eksempel' }, total: 3 }]);
	});

	it('skips an entry without a title and refuses a key that is no edition code', async () => {
		const { wikipedia } = totals();
		const titles = { en: 'The Example Band', de: null } as unknown as Record<string, string>;
		expect((await wikipedia.getPageviewTotal({ titles })).editions).toHaveLength(1);
		expect(await rejectionOf(wikipedia.getPageviewTotal({ titles: { EN: 'X' } }))).toBeInstanceOf(
			TypeError,
		);
		expect(
			await rejectionOf(
				wikipedia.getPageviewTotal({ titles: 'en' } as unknown as { titles: Record<string, string> }),
			),
		).toBeInstanceOf(TypeError);
	});

	it('getPageviewSpike measures the same articles as the list form', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		await wikipedia.getPageviewSpike({ titles: { en: 'The Example Band', de: 'Beispielband' } });
		await wikipedia.getPageviewSpike([EN, { language: 'de', title: 'Beispielband' }]);
		// The list form reads the very series the titles form stored: the same articles.
		const urls = wikimedia.json.map((call) => call.url);
		expect(urls).toHaveLength(2);
		expect(urls[0]).toContain('/en.wikipedia/');
		expect(urls[1]).toContain('/de.wikipedia/');
	});
});

describe('exported helpers refuse an option they do not read (TypeError)', () => {
	const series = [dailySeries(EN, { start: '20240101', end: '20240229' }, () => 10)];

	it('measureWikipediaPageviewSpike', () => {
		expect(() => measureWikipediaPageviewSpike(series, { recentDay: 7 } as never)).toThrow(
			'wikipedia: unknown option `recentDay`; the options are recentDays, baselineDays, minRatio, minRecentDailyAverage, minDaysWithData.',
		);
		expect(() => measureWikipediaPageviewSpike(series, null as never)).toThrow(TypeError);
		expect(measureWikipediaPageviewSpike(series, { recentDays: undefined })).not.toBeNull();
	});

	it('cleanWikipediaBiographyExtract, for its options and its rules', () => {
		expect(() => cleanWikipediaBiographyExtract('<p>A.</p>', { rule: {} } as never)).toThrow(TypeError);
		expect(() =>
			cleanWikipediaBiographyExtract('<p>A.</p>', { rules: { parentheticalWord: ['x'] } as never }),
		).toThrow('wikipedia: unknown option `parentheticalWord`');
		expect(cleanWikipediaBiographyExtract('<p>A.</p>', { rules: undefined }).text).toBe('A.');
	});

	it('mergeWikipediaCleanupRules', () => {
		expect(() => mergeWikipediaCleanupRules({ pronunciationWord: ['x'] } as never)).toThrow(TypeError);
		expect(() => mergeWikipediaCleanupRules(5 as never)).toThrow(TypeError);
		expect(mergeWikipediaCleanupRules(undefined, { parentheticalWords: ['x'] })).toEqual({
			parentheticalWords: ['x'],
		});
	});

	it('resolveWikipediaPageviewWindow, for its lags', () => {
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'days', count: 1 }, NOW, { dayLag: 1 } as never),
		).toThrow(TypeError);
		expect(
			resolveWikipediaPageviewWindow({ kind: 'days', count: 1 }, NOW, { dayPublishLagDays: undefined }),
		).toEqual({ start: '20261024', end: '20261024', granularity: 'daily' });
	});
});

describe('the stale signal names the module and the read', () => {
	it('provider `wikipedia`, kinds `biography`, `pageviews`, `pageview-total`', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		let fail = false;
		const down = new RateLimitError('wikimedia: throttled', {
			provider: 'wikimedia',
			status: 429,
			url: 'https://x',
		});
		const wikimedia = fakeWikimedia({
			json: () => {
				if (fail) throw down;
				return MONTHS;
			},
			action: () => {
				if (fail) throw down;
				return extractAnswer({ title: EN.title, html: `<p>${prose(4)}</p>` });
			},
		});
		const events: StaleAnswerEvent[] = [];
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			now: () => Date.now(),
			staleOnError: 'reads',
			onStale: (event) => events.push(event),
		});
		const window = { kind: 'range', start: '20260701', end: '20260930', granularity: 'monthly' } as const;
		await wikipedia.getBiography(EN);
		await wikipedia.getPageviews(EN, { window });
		await wikipedia.getPageviewTotal([EN], { window, totalStore: 'total' });
		fail = true;
		vi.setSystemTime(NOW + 8 * DAY);
		await wikipedia.getBiography(EN);
		await wikipedia.getPageviews(EN, { window });
		await wikipedia.getPageviewTotal([EN], { window, totalStore: 'total' });
		expect(events.map(({ provider, kind }) => ({ provider, kind }))).toEqual([
			{ provider: 'wikipedia', kind: 'biography' },
			{ provider: 'wikipedia', kind: 'pageviews' },
			{ provider: 'wikipedia', kind: 'pageview-total' },
		]);
	});
});

describe('configuration values left out on purpose', () => {
	it('an optional field given as undefined is "not given"; null is refused', () => {
		const wikimedia = fakeWikimedia();
		expect(() =>
			createWikipediaClient({
				wikimedia: wikimedia.client,
				cache: undefined,
				logger: undefined,
				languages: undefined,
				biography: { maxChars: undefined, minLength: undefined, cleanup: undefined },
				pageviews: { window: undefined, dayPublishLagDays: undefined },
				ttl: undefined,
				staleOnError: undefined,
				onStale: undefined,
				now: undefined,
			}),
		).not.toThrow();
		for (const config of [
			{ languages: null },
			{ biography: { minLength: null } },
			{ pageviews: { monthPublishLagDays: null } },
			{ biography: { maxChars: null } },
		]) {
			expect(() =>
				createWikipediaClient({ wikimedia: wikimedia.client, ...(config as object) }),
			).toThrow(ConfigError);
		}
	});
});
