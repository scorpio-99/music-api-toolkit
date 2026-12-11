import { describe, expect, it } from 'vitest';
import {
	createWikipediaClient,
	measureWikipediaPageviewSpike,
	type WikipediaPageviewAccess,
	type WikipediaPageviewAgent,
	type WikipediaPageviewSeries,
} from '../../src/wikipedia/index';
import { deferred, flush, type Deferred } from '../core/helpers';
import {
	DE,
	EN,
	at,
	dailySeries,
	daysBetween,
	fakeWikimedia,
	pageviewAnswer,
	rejectionOf,
	NOW,
	recordingCache,
} from './fixtures';

/** 60 days: the default 7 recent days and the 53 before them. */
const WINDOW = { start: '20240101', end: '20240229' };

/** `recent` views on each of the last 7 days, `baseline` on each day before. */
function steps(recent: number, baseline: number, article = EN): WikipediaPageviewSeries {
	return dailySeries(article, WINDOW, (_day, back) => (back < 7 ? recent : baseline));
}

describe('measureWikipediaPageviewSpike', () => {
	it('a flat series is no spike', () => {
		expect(measureWikipediaPageviewSpike([steps(100, 100)])).toEqual({
			recentDailyAverage: 100,
			baselineDailyAverage: 100,
			ratio: 1,
			spiking: false,
		});
	});

	it('three times the baseline in the last week is a spike', () => {
		expect(measureWikipediaPageviewSpike([steps(300, 100)])).toEqual({
			recentDailyAverage: 300,
			baselineDailyAverage: 100,
			ratio: 3,
			spiking: true,
		});
	});

	it('exactly the minimum ratio counts', () => {
		expect(measureWikipediaPageviewSpike([steps(250, 100)])?.spiking).toBe(true);
		expect(measureWikipediaPageviewSpike([steps(249, 100)])?.spiking).toBe(false);
	});

	it('three times a baseline under the floor is no spike', () => {
		expect(measureWikipediaPageviewSpike([steps(30, 10)])).toMatchObject({ ratio: 3, spiking: false });
	});

	it('the default floor is a recent daily average of 50, inclusive', () => {
		expect(measureWikipediaPageviewSpike([steps(50, 10)])).toMatchObject({ ratio: 5, spiking: true });
		expect(measureWikipediaPageviewSpike([steps(49, 10)])).toMatchObject({ ratio: 4.9, spiking: false });
	});

	it('a zero baseline has no ratio and is no spike', () => {
		expect(measureWikipediaPageviewSpike([steps(500, 0)])).toEqual({
			recentDailyAverage: 500,
			baselineDailyAverage: 0,
			ratio: null,
			spiking: false,
		});
	});

	it('too few days with data is no judgement', () => {
		// The first baseline day carries data, so the article is old enough; the count decides.
		const sparse = (days: number) =>
			dailySeries(EN, WINDOW, (_day, back) => (back === 59 || back < days - 1 ? 500 : undefined));
		expect(measureWikipediaPageviewSpike([sparse(29)])).toBeNull();
		expect(measureWikipediaPageviewSpike([sparse(30)])).not.toBeNull();
		expect(measureWikipediaPageviewSpike([])).toBeNull();
	});

	it('divides by the length of the period, not by the days with data', () => {
		// 30 baseline days carry data, 23 are absent and count as 0.
		const gappy = dailySeries(EN, WINDOW, (_day, back) =>
			back < 7 ? 265 : back < 36 || back === 59 ? 53 : undefined,
		);
		expect(measureWikipediaPageviewSpike([gappy])).toMatchObject({
			recentDailyAverage: 265,
			baselineDailyAverage: 30,
		});
	});

	it('a young article is no judgement: its baseline is shorter than the one asked for', () => {
		// 32 days old, 130 views a day in the last week against 100 before: a ratio of 1.3.
		// With the 28 days before the article existed counted as zeros the baseline average
		// would be 47 and the ratio 2.76.
		const young = dailySeries(EN, WINDOW, (_day, back) =>
			back >= 32 ? undefined : back < 7 ? 130 : 100,
		);
		expect(measureWikipediaPageviewSpike([young])).toBeNull();
		// Even a real rise is not judged on a part of the baseline.
		const risen = dailySeries(EN, WINDOW, (_day, back) =>
			back >= 32 ? undefined : back < 7 ? 500 : 100,
		);
		expect(measureWikipediaPageviewSpike([risen])).toBeNull();
		expect(measureWikipediaPageviewSpike([risen], { minDaysWithData: 1 })).toBeNull();
	});

	it('the baseline is whole from its first day on, and only from there', () => {
		const from = (oldest: number) =>
			dailySeries(EN, WINDOW, (_day, back) => (back > oldest ? undefined : back < 7 ? 300 : 100));
		// One day short of the 53: the oldest date with data is the second baseline day.
		expect(measureWikipediaPageviewSpike([from(58)])).toBeNull();
		expect(measureWikipediaPageviewSpike([from(59)])).toMatchObject({
			baselineDailyAverage: 100,
			ratio: 3,
		});
		// A shorter baseline asked for is whole with less history.
		expect(measureWikipediaPageviewSpike([from(36)], { baselineDays: 30 })).toMatchObject({ ratio: 3 });
		expect(measureWikipediaPageviewSpike([from(35)], { baselineDays: 30 })).toBeNull();
	});

	it('absent days inside the life of an article still count as zero', () => {
		// Every second baseline day is absent; the first one is there.
		const sparse = dailySeries(EN, WINDOW, (_day, back) =>
			back < 7 ? 200 : back % 2 === 1 ? 100 : undefined,
		);
		const spike = measureWikipediaPageviewSpike([sparse], { minDaysWithData: 30 });
		expect(spike?.baselineDailyAverage).toBeCloseTo((27 * 100) / 53, 6);
		expect(spike?.spiking).toBe(true);
	});

	it('one edition reaching back is proof enough for the sum', () => {
		const old = steps(100, 100);
		const young = dailySeries(DE, WINDOW, (_day, back) => (back < 20 ? 100 : undefined));
		expect(measureWikipediaPageviewSpike([young])).toBeNull();
		expect(measureWikipediaPageviewSpike([old, young])).toMatchObject({ recentDailyAverage: 200 });
	});

	it('data in front of the baseline, in a longer window, proves the article existed', () => {
		const longer = { start: '20231225', end: '20240229' };
		// Data on the first day of the window only, then from the 20th day before the end.
		const series = dailySeries(EN, longer, (day, back) =>
			day === '20231225' ? 5 : back < 7 ? 300 : back < 20 ? 100 : undefined,
		);
		expect(measureWikipediaPageviewSpike([series], { minDaysWithData: 20 })).toMatchObject({
			recentDailyAverage: 300,
			// 13 days of 100 over the 53-day period; the day in front of it is not summed.
			baselineDailyAverage: 1300 / 53,
		});
	});

	it('sums editions per date, where aligning by position would slide one against the other', () => {
		const english = steps(100, 100);
		// The German edition reports nothing for the last 7 days and a burst in the 7 before.
		const german = dailySeries(DE, WINDOW, (_day, back) => (back < 7 ? undefined : back < 14 ? 1000 : 0));

		// What position-from-the-end alignment makes of it: the burst lands in "recent".
		const fromEnd = (series: WikipediaPageviewSeries, back: number) =>
			series.points[series.points.length - 1 - back]?.views ?? 0;
		let slidRecent = 0;
		for (let back = 0; back < 7; back++) slidRecent += fromEnd(english, back) + fromEnd(german, back);
		expect(slidRecent / 7).toBe(1100);

		const spike = measureWikipediaPageviewSpike([english, german]);
		expect(spike?.recentDailyAverage).toBe(100);
		expect(spike?.baselineDailyAverage).toBeCloseTo((53 * 100 + 7 * 1000) / 53, 6);
		expect(spike?.spiking).toBe(false);
	});

	it('adds two editions on the same date', () => {
		expect(measureWikipediaPageviewSpike([steps(200, 100), steps(100, 20, DE)])).toMatchObject({
			recentDailyAverage: 300,
			baselineDailyAverage: 120,
			ratio: 2.5,
			spiking: true,
		});
	});

	it('every threshold is an option that flips the verdict', () => {
		const series = [steps(300, 100)];
		expect(measureWikipediaPageviewSpike(series)?.spiking).toBe(true);
		expect(measureWikipediaPageviewSpike(series, { minRatio: 3.5 })?.spiking).toBe(false);
		expect(measureWikipediaPageviewSpike(series, { minRecentDailyAverage: 301 })?.spiking).toBe(false);
		expect(measureWikipediaPageviewSpike(series, { minDaysWithData: 60 })?.spiking).toBe(true);
		// More days than the periods hold could never be met: a mistake, not "no judgement".
		expect(() => measureWikipediaPageviewSpike(series, { minDaysWithData: 61 })).toThrow(RangeError);

		const quiet = [steps(30, 10)];
		expect(measureWikipediaPageviewSpike(quiet)?.spiking).toBe(false);
		expect(measureWikipediaPageviewSpike(quiet, { minRecentDailyAverage: 30 })?.spiking).toBe(true);

		// One loud day at the very end: a week dilutes it, a one-day recent period does not.
		const oneDay = [dailySeries(EN, WINDOW, (_day, back) => (back === 0 ? 700 : 100))];
		expect(measureWikipediaPageviewSpike(oneDay)).toMatchObject({ spiking: false });
		expect(measureWikipediaPageviewSpike(oneDay, { recentDays: 1 })).toMatchObject({
			ratio: 7,
			spiking: true,
		});

		// A burst 20 days back is inside the default baseline and outside a 10-day one.
		const earlier = [dailySeries(EN, WINDOW, (_day, back) => (back < 7 ? 300 : back >= 20 ? 1000 : 100))];
		expect(measureWikipediaPageviewSpike(earlier)?.spiking).toBe(false);
		expect(
			measureWikipediaPageviewSpike(earlier, { baselineDays: 10, minDaysWithData: 10 }),
		).toMatchObject({
			baselineDailyAverage: 100,
			spiking: true,
		});
	});

	it('a window that does not hold both periods is no judgement', () => {
		// 29 days: the recent 7 and 22 of the 53 baseline days.
		const short = dailySeries(EN, { start: '20240201', end: '20240229' }, (_day, back) =>
			back < 7 ? 300 : 100,
		);
		expect(measureWikipediaPageviewSpike([short], { minDaysWithData: 20 })).toBeNull();
		// The same days are a whole window for periods that fit into them.
		expect(
			measureWikipediaPageviewSpike([short], { baselineDays: 22, minDaysWithData: 20 }),
		).toMatchObject({
			baselineDailyAverage: 100,
			ratio: 3,
		});
		expect(measureWikipediaPageviewSpike([short], { baselineDays: 23, minDaysWithData: 20 })).toBeNull();
		// A point dated in front of the window does not stand in for the days it lacks.
		const stray = { ...short, points: [{ date: '20240101', views: 100 }, ...short.points] };
		expect(measureWikipediaPageviewSpike([stray], { minDaysWithData: 20 })).toBeNull();
		const tiny = dailySeries(EN, { start: '20240223', end: '20240229' }, () => 300);
		expect(measureWikipediaPageviewSpike([tiny], { minDaysWithData: 1 })).toBeNull();
	});

	it('throws TypeError for a series that is not daily or covers another window', () => {
		const monthly: WikipediaPageviewSeries = {
			...steps(1, 1),
			window: { ...WINDOW, granularity: 'monthly' },
		};
		expect(() => measureWikipediaPageviewSpike([monthly])).toThrow(TypeError);
		const other = dailySeries(DE, { start: '20240102', end: '20240301' }, () => 1);
		expect(() => measureWikipediaPageviewSpike([steps(1, 1), other])).toThrow(TypeError);
	});

	it('throws RangeError for a period that is not a whole number of days', () => {
		expect(() => measureWikipediaPageviewSpike([steps(1, 1)], { recentDays: 0 })).toThrow(RangeError);
		expect(() => measureWikipediaPageviewSpike([steps(1, 1)], { baselineDays: 2.5 })).toThrow(RangeError);
	});
});

describe('getPageviewSpike', () => {
	const MARCH_NOW = at('2024-03-02T12:00:00Z');
	/** What the client reads: the 60 days of both periods and the 7 days in front of them. */
	const READ = { start: '20231225', end: WINDOW.end };
	const days = daysBetween(READ.start, READ.end);
	/** An answer over the read window; a day mapped to `undefined` is left out, as the API
	 *  leaves out a day without views. */
	const answerOf = (viewsOn: (back: number) => number | undefined) =>
		pageviewAnswer(
			days.flatMap((day, index) => {
				const views = viewsOn(days.length - 1 - index);
				return views === undefined ? [] : [[day, views] as const];
			}),
		);
	const answer = (recent: number, baseline: number) => answerOf((back) => (back < 7 ? recent : baseline));

	it('reads a daily window of both periods and the days in front, for each article in turn', async () => {
		const gates: Deferred<unknown>[] = [];
		const wikimedia = fakeWikimedia({
			json: () => {
				const gate = deferred<unknown>();
				gates.push(gate);
				return gate.promise;
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });

		const pending = wikipedia.getPageviewSpike([EN, DE, EN], { priority: 'high' });
		await flush();
		expect(wikimedia.json).toHaveLength(1);
		gates[0]?.resolve(answer(200, 100));
		await flush();
		expect(wikimedia.json).toHaveLength(2);
		gates[1]?.resolve(answer(100, 20));

		expect(await pending).toEqual({
			recentDailyAverage: 300,
			baselineDailyAverage: 120,
			ratio: 2.5,
			spiking: true,
		});
		const base = 'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article';
		expect(wikimedia.json).toEqual([
			{
				url: `${base}/en.wikipedia/all-access/user/The_Example_Band/daily/20231225/20240229`,
				options: { priority: 'high', ticket: { kind: 'queue-ticket' } },
			},
			{
				url: `${base}/de.wikipedia/all-access/user/Beispielband/daily/20231225/20240229`,
				options: { priority: 'high', ticket: { kind: 'queue-ticket' } },
			},
		]);
		expect(wikimedia.json[0]?.options?.ticket).toBe(wikimedia.json[1]?.options?.ticket);
		expect(wikimedia.maxInFlight()).toBe(1);
	});

	it('sizes the window from the options and passes them to the measure', async () => {
		const wikimedia = fakeWikimedia({ json: () => answer(300, 100) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });
		const spike = await wikipedia.getPageviewSpike([EN], {
			recentDays: 3,
			baselineDays: 10,
			minDaysWithData: 5,
			minRatio: 1.2,
		});
		// 3 recent days, 10 baseline days and the 7 in front of them.
		expect(wikimedia.json[0]?.url.endsWith('/daily/20240210/20240229')).toBe(true);
		expect(spike).toMatchObject({ recentDailyAverage: 300, spiking: true });
	});

	it('judges an article whose first baseline day had no views, like any other day without', async () => {
		// A quiet article that goes viral: 2 views a day, 400 in the last week, and one day the
		// API leaves out. Wherever that day falls, the verdict is the same.
		const verdicts: unknown[] = [];
		for (const absent of [59, 58, 30]) {
			const wikimedia = fakeWikimedia({
				json: () => answerOf((back) => (back === absent ? undefined : back < 7 ? 400 : 2)),
			});
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });
			verdicts.push(await wikipedia.getPageviewSpike([EN]));
		}
		expect(verdicts[0]).toMatchObject({
			recentDailyAverage: 400,
			baselineDailyAverage: (52 * 2) / 53,
			spiking: true,
		});
		expect(verdicts[1]).toEqual(verdicts[0]);
		expect(verdicts[2]).toEqual(verdicts[0]);
	});

	it('gives no judgement for a young article, whose series begins inside the baseline', async () => {
		// 32 days old, 130 views a day in the last week against 100 before: a ratio of 1.3
		// that the 28 absent days, counted as zeros, would turn into 2.76.
		for (const recent of [130, 500]) {
			const wikimedia = fakeWikimedia({
				json: () => answerOf((back) => (back >= 32 ? undefined : back < 7 ? recent : 100)),
			});
			const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });
			expect(await wikipedia.getPageviewSpike([EN])).toBeNull();
			expect(await wikipedia.getPageviewSpike([EN], { minDaysWithData: 1 })).toBeNull();
		}
	});

	it('takes only a leading run past the days in front as "the article did not exist"', async () => {
		const from = (oldest: number) => {
			const wikimedia = fakeWikimedia({
				json: () => answerOf((back) => (back > oldest ? undefined : back < 7 ? 300 : 100)),
			});
			return createWikipediaClient({
				wikimedia: wikimedia.client,
				now: () => MARCH_NOW,
			}).getPageviewSpike([EN]);
		};
		// Data from the oldest day in front of the baseline, or from the baseline's first day.
		expect(await from(66)).toMatchObject({ baselineDailyAverage: 100, ratio: 3 });
		expect(await from(59)).toMatchObject({ baselineDailyAverage: 100, ratio: 3 });
		// All 7 days in front AND the baseline's first day absent: created inside the baseline.
		expect(await from(58)).toBeNull();
		// One day with views among the days in front is the proof; the 7 absent days after it
		// are days without views inside the article's life.
		const wikimedia = fakeWikimedia({
			json: () => answerOf((back) => (back === 66 ? 1 : back > 58 ? undefined : back < 7 ? 300 : 100)),
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });
		expect(await wikipedia.getPageviewSpike([EN])).toMatchObject({
			baselineDailyAverage: (52 * 100) / 53,
			spiking: true,
		});
	});

	it('is null for no articles, without a request, and for an article without data', async () => {
		const wikimedia = fakeWikimedia({ json: () => null });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });
		expect(await wikipedia.getPageviewSpike([])).toBeNull();
		expect(wikimedia.json).toEqual([]);
		expect(await wikipedia.getPageviewSpike([EN])).toBeNull();
	});

	it('refuses wrong options for no articles as well, like the other pageview reads', async () => {
		const wikimedia = fakeWikimedia({ json: () => null });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });
		for (const options of [
			{ access: 'tablet' as never },
			{ agent: 'robot' as never },
			{ now: Number.NaN },
		]) {
			const spikeError = await rejectionOf(wikipedia.getPageviewSpike([], options));
			const totalError = await rejectionOf(wikipedia.getPageviewTotal([], options));
			expect(spikeError).toBeInstanceOf(totalError instanceof TypeError ? TypeError : RangeError);
			expect((spikeError as Error).message).toBe((totalError as Error).message);
		}
		expect(wikimedia.json).toEqual([]);
	});

	it('rejects when an edition fails and does not send the next', async () => {
		const failure = new Error('synthetic');
		const wikimedia = fakeWikimedia({
			json: () => {
				throw failure;
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => MARCH_NOW });
		expect(await rejectionOf(wikipedia.getPageviewSpike([EN, DE]))).toBe(failure);
		expect(wikimedia.json).toHaveLength(1);
		// "Not spiking" on failure is one catch away.
		const verdict = await wikipedia
			.getPageviewSpike([EN, DE])
			.then((spike) => spike?.spiking ?? false)
			.catch(() => false);
		expect(verdict).toBe(false);
	});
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

describe('getPageviewSpike: access and agent', () => {
	it('reads the client defaults without a per-call value', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({
			wikimedia: wikimedia.client,
			now: () => NOW,
			pageviews: { access: 'desktop', agent: 'all-agents' },
		});
		await wikipedia.getPageviewSpike([EN]);
		expect(wikimedia.json.map((call) => call.url)).toEqual([
			expect.stringContaining('/en.wikipedia/desktop/all-agents/The_Example_Band/daily/'),
		]);
	});

	it('honours a per-call access and agent, in the request and in the cache key', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const cache = recordingCache();
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, cache, now: () => NOW });

		await wikipedia.getPageviewSpike([EN]);
		await wikipedia.getPageviewSpike([EN], { access: 'mobile-web', agent: 'spider' });
		await wikipedia.getPageviewSpike([EN], { access: 'mobile-web', agent: 'spider' });

		const urls = wikimedia.json.map((call) => call.url);
		expect(urls).toHaveLength(2);
		expect(urls[0]).toContain('/en.wikipedia/all-access/user/The_Example_Band/daily/');
		expect(urls[1]).toContain('/en.wikipedia/mobile-web/spider/The_Example_Band/daily/');
		expect(cache.keys().map((key) => key.split(':').slice(5, 7).join(':'))).toEqual([
			'all-access:user',
			'mobile-web:spider',
		]);
	});

	it('rejects an unknown per-call access or agent with TypeError before any request', async () => {
		const wikimedia = fakeWikimedia({ json: () => pageviewAnswer([]) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		expect(
			await rejectionOf(
				wikipedia.getPageviewSpike([EN], { access: 'tablet' as WikipediaPageviewAccess }),
			),
		).toBeInstanceOf(TypeError);
		expect(
			await rejectionOf(wikipedia.getPageviewSpike([EN], { agent: 'robot' as WikipediaPageviewAgent })),
		).toBeInstanceOf(TypeError);
		expect(wikimedia.json).toEqual([]);
	});
});
