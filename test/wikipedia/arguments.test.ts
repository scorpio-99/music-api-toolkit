import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/core/index';
import {
	createWikipediaClient,
	measureWikipediaPageviewSpike,
	resolveWikipediaPageviewWindow,
	wikipediaArticleUrl,
} from '../../src/wikipedia/index';
import { EN, NOW, dailySeries, extractAnswer, fakeWikimedia, pageviewAnswer, rejectionOf } from './fixtures';

function client(routes: Parameters<typeof fakeWikimedia>[0] = {}) {
	const wikimedia = fakeWikimedia(routes);
	return { wikimedia, wikipedia: createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW }) };
}

describe('call arguments a JavaScript caller can get wrong', () => {
	it('refuses a biography request, a titles table or a languages list of the wrong type', async () => {
		const { wikipedia, wikimedia } = client();
		expect(await rejectionOf(wikipedia.getBiography(null as never))).toBeInstanceOf(TypeError);
		expect(await rejectionOf(wikipedia.getBiography({ titles: null } as never))).toBeInstanceOf(
			TypeError,
		);
		// A string would be walked letter by letter and answer "no biography".
		expect(
			await rejectionOf(wikipedia.getBiography({ titles: { en: 'Foo' }, languages: 'en' as never })),
		).toBeInstanceOf(TypeError);
		expect(wikimedia.actions).toHaveLength(0);
	});

	it('refuses an article or a title of the wrong type, and an article list that is no array', async () => {
		const { wikipedia, wikimedia } = client();
		expect(() => wikipediaArticleUrl('en', 5 as never)).toThrow(TypeError);
		expect(await rejectionOf(wikipedia.getPageviews(null as never))).toBeInstanceOf(TypeError);
		expect(await rejectionOf(wikipedia.getPageviewTotal(EN as never))).toBeInstanceOf(TypeError);
		expect(
			await rejectionOf(wikipedia.getPageviews(EN, { totalStore: 'nonsense' as never })),
		).toBeInstanceOf(TypeError);
		expect(wikimedia.json).toHaveLength(0);
	});

	it('refuses an instant outside the range of a date, before any request', async () => {
		const { wikipedia, wikimedia } = client();
		for (const now of [Number.NaN, Number.POSITIVE_INFINITY, 1e20, -1e20, '1' as never]) {
			const error = await rejectionOf(wikipedia.getPageviews(EN, { now }));
			expect(error).toBeInstanceOf(RangeError);
			// The call's own option is named, with the value it was given.
			expect((error as Error).message).toBe(
				`wikipedia: \`now\` must be a finite number of epoch ms, got ${String(now)}.`,
			);
		}
		expect(() => resolveWikipediaPageviewWindow({ kind: 'all-time' }, 1e20)).toThrow(RangeError);
		expect(wikimedia.json).toHaveLength(0);
	});

	it('refuses a window that leaves the four-digit years instead of sending "NaNNaNNaN"', () => {
		expect(() => resolveWikipediaPageviewWindow({ kind: 'months', count: 1e9 }, NOW)).toThrow(RangeError);
		expect(() => resolveWikipediaPageviewWindow({ kind: 'days', count: 1e12 }, NOW)).toThrow(RangeError);
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'all-time' }, NOW, { monthPublishLagDays: 1e12 }),
		).toThrow(RangeError);
	});

	it('refuses a range of an unknown granularity, an unknown kind and a lag that is no number', () => {
		const range = { kind: 'range', start: '20240101', end: '20240131', granularity: 'weekly' };
		expect(() => resolveWikipediaPageviewWindow(range as never, NOW)).toThrow(RangeError);
		expect(() => resolveWikipediaPageviewWindow({ kind: 'weeks' } as never, NOW)).toThrow(RangeError);
		// The lag is refused by name, not later as a window outside the years it would lead to.
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'days', count: 7 }, NOW, {
				dayPublishLagDays: Number.NaN,
			}),
		).toThrow(new RangeError('wikipedia: `dayPublishLagDays` must be a non-negative number, got NaN.'));
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'all-time' }, NOW, { monthPublishLagDays: -1 }),
		).toThrow(new RangeError('wikipedia: `monthPublishLagDays` must be a non-negative number, got -1.'));
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'all-time' }, NOW, { monthPublishLagDays: Number.NaN }),
		).toThrow(new RangeError('wikipedia: `monthPublishLagDays` must be a non-negative number, got NaN.'));
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'all-time' }, NOW, {
				monthPublishLagDays: Number.POSITIVE_INFINITY,
			}),
		).toThrow(/`monthPublishLagDays` must be a non-negative number/);
	});

	it('refuses spike thresholds that are no number and a series window that is no day', () => {
		const series = dailySeries(EN, { start: '20240101', end: '20240229' }, () => 100);
		expect(() => measureWikipediaPageviewSpike([series], { minRatio: -1 })).toThrow(RangeError);
		expect(() => measureWikipediaPageviewSpike([series], { minRecentDailyAverage: Number.NaN })).toThrow(
			RangeError,
		);
		const broken = { ...series, window: { ...series.window, start: '2024-01-01' } };
		expect(() => measureWikipediaPageviewSpike([broken])).toThrow(TypeError);
	});
});

describe('the spike minimum of days with data', () => {
	const window = { start: '20240201', end: '20240221' };
	const steps = dailySeries(EN, window, (_day, back) => (back < 7 ? 1000 : 100));

	it('scales its default to periods shorter than the defaults', () => {
		expect(measureWikipediaPageviewSpike([steps], { recentDays: 7, baselineDays: 14 })).toEqual({
			recentDailyAverage: 1000,
			baselineDailyAverage: 100,
			ratio: 10,
			spiking: true,
		});
		// Half of the 21 days, rounded up: 10 days with data are too few.
		const sparse = dailySeries(EN, window, (_day, back) => (back < 7 || back > 17 ? 100 : undefined));
		expect(measureWikipediaPageviewSpike([sparse], { recentDays: 7, baselineDays: 14 })).toBeNull();
	});

	it('refuses a minimum the periods can never meet', async () => {
		expect(() =>
			measureWikipediaPageviewSpike([steps], { recentDays: 7, baselineDays: 14, minDaysWithData: 22 }),
		).toThrow(RangeError);
		const { wikipedia } = client({ json: () => pageviewAnswer([]) });
		expect(
			await rejectionOf(
				wikipedia.getPageviewSpike([EN], { recentDays: 7, baselineDays: 14, minDaysWithData: 30 }),
			),
		).toBeInstanceOf(RangeError);
	});
});

describe('article titles', () => {
	it('are read in NFC and without bidi controls: one article, one key, one URL', async () => {
		const decomposed = 'Cafe\u0301 Example';
		const composed = 'Caf\u00e9 Example';
		expect(wikipediaArticleUrl('en', decomposed)).toBe(wikipediaArticleUrl('en', composed));
		expect(wikipediaArticleUrl('ar', '\u200fمثال\u200e')).toBe(wikipediaArticleUrl('ar', 'مثال'));
		const { wikipedia, wikimedia } = client({ json: () => pageviewAnswer([['20260901', 10]]) });
		const total = await wikipedia.getPageviewTotal([
			{ language: 'en', title: decomposed },
			{ language: 'en', title: composed },
			{ language: 'en', title: '\u202aCaf\u00e9 Example\u202c' },
		]);
		expect(total.editions).toEqual([{ article: { language: 'en', title: composed }, total: 10 }]);
		expect(wikimedia.json).toHaveLength(1);
	});

	it('refuse a lone surrogate with TypeError', async () => {
		const lone = `Example ${String.fromCharCode(0xd800)}`;
		expect(() => wikipediaArticleUrl('en', lone)).toThrow(TypeError);
		const { wikipedia } = client();
		expect(await rejectionOf(wikipedia.getPageviews({ language: 'en', title: lone }))).toBeInstanceOf(
			TypeError,
		);
	});

	it('with an interwiki prefix are no article, and the miss is stored', async () => {
		const { wikipedia, wikimedia } = client({
			action: (call) => ({
				batchcomplete: true,
				query: { interwiki: [{ title: call.params.titles, iw: 'de' }] },
			}),
		});
		expect(await wikipedia.getBiography({ language: 'en', title: 'de:Beispiel' })).toBeNull();
		expect(await wikipedia.getBiography({ language: 'en', title: 'de:Beispiel' })).toBeNull();
		expect(wikimedia.actions).toHaveLength(1);
	});
});

describe('pageview items', () => {
	it('count a view figure that is not a whole number of at least 0 as no views', async () => {
		const { wikipedia } = client({
			json: () =>
				pageviewAnswer([
					['20260701', 100],
					['20260801', -3],
					['20260901', 1.5],
				]),
		});
		const series = await wikipedia.getPageviews(EN);
		expect(series.total).toBe(100);
		expect(series.points.map((point) => point.views)).toEqual([100, 0, 0]);
	});
});

describe('configuration a JavaScript caller can get wrong', () => {
	const create = (biography: object) => () =>
		createWikipediaClient({ wikimedia: fakeWikimedia().client, biography });

	it.each<[string, object]>([
		['terminators as a string', { sentenceTerminators: '.!' }],
		['terminators as a number', { sentenceTerminators: 5 }],
		['introOnly that is no boolean', { introOnly: 'yes' }],
		['cleanup that is no object', { cleanup: 'x' }],
		['cleanup as an array', { cleanup: [] }],
		['cleanup keyed by something that is no edition code', { cleanup: { EN: {} } }],
		['cleanup rules that are no object', { cleanup: { en: 'born' } }],
		['a cleanup rule under an unknown name', { cleanup: { en: { parentheticalWord: ['born'] } } }],
		['a cleanup list that is a string', { cleanup: { en: { parentheticalWords: 'born' } } }],
		['a cleanup transform that is no function', { cleanup: { en: { transform: 'x' } } }],
	])('refuses %s with ConfigError', (_name, biography) => {
		expect(create(biography)).toThrow(ConfigError);
	});

	it('accepts the cleanup forms it reads', () => {
		expect(
			create({ cleanup: { '*': {}, 'be-x-old': { parentheticalWords: ['x'] }, en: {} } }),
		).not.toThrow();
		expect(
			create({ introOnly: true, cleanup: { nb: { parentheticalPrefixes: ['født'] } } }),
		).not.toThrow();
	});
});

describe('repeated and aliased languages', () => {
	it('reads a repeated edition once, also without a cache', async () => {
		const wikimedia = fakeWikimedia({
			action: (call) =>
				extractAnswer({
					title: call.params.titles ?? '',
					html: '<p>Une phrase courte et complète ici.</p>',
				}),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache: false });
		await wikipedia.getBiography({
			titles: { fr: 'Exemple', en: 'Example' },
			languages: ['fr', 'fr', 'en'],
		});
		expect(wikimedia.actions.map((call) => call.host)).toEqual(['fr.wikipedia.org', 'en.wikipedia.org']);
	});

	it("applies the subdomain's own clean-up entry whichever key comes first", async () => {
		const html = '<p>Прыклад (x 1990) (y 1991) — беларускі гурт, які існуе з 1990 года і грае рок.</p>';
		const wikimedia = fakeWikimedia({
			action: (call) => extractAnswer({ title: call.params.titles ?? '', html }),
		});
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			biography: {
				minLength: 0,
				cleanup: {
					'be-tarask': { parentheticalWords: ['x'] },
					'be-x-old': { parentheticalWords: ['y'] },
				},
			},
		});
		const biography = await wikipedia.getBiography({ language: 'be-x-old', title: 'Прыклад' });
		expect(biography?.text).toBe('Прыклад (y 1991) — беларускі гурт, які існуе з 1990 года і грае рок.');
	});
});

describe('the spike measure over several series', () => {
	it('refuses a series with the same start and another end', () => {
		const one = dailySeries(EN, { start: '20240101', end: '20240229' }, () => 100);
		const other = dailySeries(EN, { start: '20240101', end: '20240228' }, () => 100);
		expect(() => measureWikipediaPageviewSpike([one, other])).toThrow(TypeError);
	});

	it('skips a point whose views are no number', () => {
		const series = dailySeries(EN, { start: '20240101', end: '20240229' }, (_day, back) =>
			back < 7 ? 300 : 100,
		);
		const broken = { ...series, points: [...series.points, { date: '20240229', views: Number.NaN }] };
		expect(measureWikipediaPageviewSpike([broken])).toMatchObject({
			recentDailyAverage: 300,
			spiking: true,
		});
	});
});
