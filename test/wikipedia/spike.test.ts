import { describe, expect, it } from 'vitest';
import {
	createWikipediaClient,
	measurePageviewSpike,
	type WikipediaArticle,
	type WikipediaPageviewSeries,
} from '../../src/wikipedia/index';
import { deferred, flush, type Deferred } from '../core/helpers';
import { at, dailySeries, daysBetween, fakeWikimedia, pageviewAnswer, rejectionOf } from './fixtures';

const EN: WikipediaArticle = { lang: 'en', title: 'The Example Band' };
const DE: WikipediaArticle = { lang: 'de', title: 'Beispielband' };
/** 60 days: the default 7 recent days and the 53 before them. */
const WINDOW = { start: '20240101', end: '20240229' };

/** `recent` views on each of the last 7 days, `baseline` on each day before. */
function steps(recent: number, baseline: number, article = EN): WikipediaPageviewSeries {
	return dailySeries(article, WINDOW, (_day, back) => (back < 7 ? recent : baseline));
}

describe('measurePageviewSpike', () => {
	it('a flat series is no spike', () => {
		expect(measurePageviewSpike([steps(100, 100)])).toEqual({
			recentDailyAverage: 100,
			baselineDailyAverage: 100,
			ratio: 1,
			spiking: false,
		});
	});

	it('three times the baseline in the last week is a spike', () => {
		expect(measurePageviewSpike([steps(300, 100)])).toEqual({
			recentDailyAverage: 300,
			baselineDailyAverage: 100,
			ratio: 3,
			spiking: true,
		});
	});

	it('exactly the minimum ratio counts', () => {
		expect(measurePageviewSpike([steps(250, 100)])?.spiking).toBe(true);
		expect(measurePageviewSpike([steps(249, 100)])?.spiking).toBe(false);
	});

	it('three times a baseline under the floor is no spike', () => {
		expect(measurePageviewSpike([steps(30, 10)])).toMatchObject({ ratio: 3, spiking: false });
	});

	it('a zero baseline has no ratio and is no spike', () => {
		expect(measurePageviewSpike([steps(500, 0)])).toEqual({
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
		expect(measurePageviewSpike([sparse(29)])).toBeNull();
		expect(measurePageviewSpike([sparse(30)])).not.toBeNull();
		expect(measurePageviewSpike([])).toBeNull();
	});

	it('divides by the length of the period, not by the days with data', () => {
		// 30 baseline days carry data, 23 are absent and count as 0.
		const gappy = dailySeries(EN, WINDOW, (_day, back) =>
			back < 7 ? 265 : back < 36 || back === 59 ? 53 : undefined,
		);
		expect(measurePageviewSpike([gappy])).toMatchObject({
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
		expect(measurePageviewSpike([young])).toBeNull();
		// Even a real rise is not judged on a part of the baseline.
		const risen = dailySeries(EN, WINDOW, (_day, back) =>
			back >= 32 ? undefined : back < 7 ? 500 : 100,
		);
		expect(measurePageviewSpike([risen])).toBeNull();
		expect(measurePageviewSpike([risen], { minDaysWithData: 1 })).toBeNull();
	});

	it('the baseline is whole from its first day on, and only from there', () => {
		const from = (oldest: number) =>
			dailySeries(EN, WINDOW, (_day, back) => (back > oldest ? undefined : back < 7 ? 300 : 100));
		// One day short of the 53: the oldest date with data is the second baseline day.
		expect(measurePageviewSpike([from(58)])).toBeNull();
		expect(measurePageviewSpike([from(59)])).toMatchObject({ baselineDailyAverage: 100, ratio: 3 });
		// A shorter baseline asked for is whole with less history.
		expect(measurePageviewSpike([from(36)], { baselineDays: 30 })).toMatchObject({ ratio: 3 });
		expect(measurePageviewSpike([from(35)], { baselineDays: 30 })).toBeNull();
	});

	it('absent days inside the life of an article still count as zero', () => {
		// Every second baseline day is absent; the first one is there.
		const sparse = dailySeries(EN, WINDOW, (_day, back) =>
			back < 7 ? 200 : back % 2 === 1 ? 100 : undefined,
		);
		const spike = measurePageviewSpike([sparse], { minDaysWithData: 30 });
		expect(spike?.baselineDailyAverage).toBeCloseTo((27 * 100) / 53, 6);
		expect(spike?.spiking).toBe(true);
	});

	it('one edition reaching back is proof enough for the sum', () => {
		const old = steps(100, 100);
		const young = dailySeries(DE, WINDOW, (_day, back) => (back < 20 ? 100 : undefined));
		expect(measurePageviewSpike([young])).toBeNull();
		expect(measurePageviewSpike([old, young])).toMatchObject({ recentDailyAverage: 200 });
	});

	it('data in front of the baseline, in a longer window, proves the article existed', () => {
		const longer = { start: '20231225', end: '20240229' };
		// Data on the first day of the window only, then from the 20th day before the end.
		const series = dailySeries(EN, longer, (day, back) =>
			day === '20231225' ? 5 : back < 7 ? 300 : back < 20 ? 100 : undefined,
		);
		expect(measurePageviewSpike([series], { minDaysWithData: 20 })).toMatchObject({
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

		const spike = measurePageviewSpike([english, german]);
		expect(spike?.recentDailyAverage).toBe(100);
		expect(spike?.baselineDailyAverage).toBeCloseTo((53 * 100 + 7 * 1000) / 53, 6);
		expect(spike?.spiking).toBe(false);
	});

	it('adds two editions on the same date', () => {
		expect(measurePageviewSpike([steps(200, 100), steps(100, 20, DE)])).toMatchObject({
			recentDailyAverage: 300,
			baselineDailyAverage: 120,
			ratio: 2.5,
			spiking: true,
		});
	});

	it('every threshold is an option that flips the verdict', () => {
		const series = [steps(300, 100)];
		expect(measurePageviewSpike(series)?.spiking).toBe(true);
		expect(measurePageviewSpike(series, { minRatio: 3.5 })?.spiking).toBe(false);
		expect(measurePageviewSpike(series, { minRecentDailyAverage: 301 })?.spiking).toBe(false);
		expect(measurePageviewSpike(series, { minDaysWithData: 61 })).toBeNull();

		const quiet = [steps(30, 10)];
		expect(measurePageviewSpike(quiet)?.spiking).toBe(false);
		expect(measurePageviewSpike(quiet, { minRecentDailyAverage: 30 })?.spiking).toBe(true);

		// One loud day at the very end: a week dilutes it, a one-day recent period does not.
		const oneDay = [dailySeries(EN, WINDOW, (_day, back) => (back === 0 ? 700 : 100))];
		expect(measurePageviewSpike(oneDay)).toMatchObject({ spiking: false });
		expect(measurePageviewSpike(oneDay, { recentDays: 1 })).toMatchObject({ ratio: 7, spiking: true });

		// A burst 20 days back is inside the default baseline and outside a 10-day one.
		const earlier = [dailySeries(EN, WINDOW, (_day, back) => (back < 7 ? 300 : back >= 20 ? 1000 : 100))];
		expect(measurePageviewSpike(earlier)?.spiking).toBe(false);
		expect(measurePageviewSpike(earlier, { baselineDays: 10, minDaysWithData: 10 })).toMatchObject({
			baselineDailyAverage: 100,
			spiking: true,
		});
	});

	it('a window that does not hold both periods is no judgement', () => {
		// 29 days: the recent 7 and 22 of the 53 baseline days.
		const short = dailySeries(EN, { start: '20240201', end: '20240229' }, (_day, back) =>
			back < 7 ? 300 : 100,
		);
		expect(measurePageviewSpike([short], { minDaysWithData: 20 })).toBeNull();
		// The same days are a whole window for periods that fit into them.
		expect(measurePageviewSpike([short], { baselineDays: 22, minDaysWithData: 20 })).toMatchObject({
			baselineDailyAverage: 100,
			ratio: 3,
		});
		expect(measurePageviewSpike([short], { baselineDays: 23, minDaysWithData: 20 })).toBeNull();
		// A point dated in front of the window does not stand in for the days it lacks.
		const stray = { ...short, points: [{ date: '20240101', views: 100 }, ...short.points] };
		expect(measurePageviewSpike([stray], { minDaysWithData: 20 })).toBeNull();
		const tiny = dailySeries(EN, { start: '20240223', end: '20240229' }, () => 300);
		expect(measurePageviewSpike([tiny], { minDaysWithData: 1 })).toBeNull();
	});

	it('throws TypeError for a series that is not daily or covers another window', () => {
		const monthly: WikipediaPageviewSeries = {
			...steps(1, 1),
			window: { ...WINDOW, granularity: 'monthly' },
		};
		expect(() => measurePageviewSpike([monthly])).toThrow(TypeError);
		const other = dailySeries(DE, { start: '20240102', end: '20240301' }, () => 1);
		expect(() => measurePageviewSpike([steps(1, 1), other])).toThrow(TypeError);
	});

	it('throws RangeError for a period that is not a whole number of days', () => {
		expect(() => measurePageviewSpike([steps(1, 1)], { recentDays: 0 })).toThrow(RangeError);
		expect(() => measurePageviewSpike([steps(1, 1)], { baselineDays: 2.5 })).toThrow(RangeError);
	});
});

describe('getPageviewSpike', () => {
	const NOW = at('2024-03-02T12:00:00Z');
	const days = daysBetween(WINDOW.start, WINDOW.end);
	const answer = (recent: number, baseline: number) =>
		pageviewAnswer(
			days.map((day, index) => [day, days.length - 1 - index < 7 ? recent : baseline] as const),
		);

	it('reads a daily window of both periods for each article, one after the other', async () => {
		const gates: Deferred<unknown>[] = [];
		const wikimedia = fakeWikimedia({
			json: () => {
				const gate = deferred<unknown>();
				gates.push(gate);
				return gate.promise;
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });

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
				url: `${base}/en.wikipedia/all-access/user/The_Example_Band/daily/20240101/20240229`,
				options: { priority: 'high' },
			},
			{
				url: `${base}/de.wikipedia/all-access/user/Beispielband/daily/20240101/20240229`,
				options: { priority: 'high' },
			},
		]);
		expect(wikimedia.maxInFlight()).toBe(1);
	});

	it('sizes the window from the options and passes them to the measure', async () => {
		const wikimedia = fakeWikimedia({ json: () => answer(300, 100) });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		const spike = await wikipedia.getPageviewSpike([EN], {
			recentDays: 3,
			baselineDays: 10,
			minDaysWithData: 5,
			minRatio: 1.2,
		});
		expect(wikimedia.json[0]?.url.endsWith('/daily/20240217/20240229')).toBe(true);
		expect(spike).toMatchObject({ recentDailyAverage: 300, spiking: true });
	});

	it('is null for no articles, without a request, and for an article without data', async () => {
		const wikimedia = fakeWikimedia({ json: () => null });
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
		expect(await wikipedia.getPageviewSpike([])).toBeNull();
		expect(wikimedia.json).toEqual([]);
		expect(await wikipedia.getPageviewSpike([EN])).toBeNull();
	});

	it('rejects when an edition fails and does not send the next', async () => {
		const failure = new Error('synthetic');
		const wikimedia = fakeWikimedia({
			json: () => {
				throw failure;
			},
		});
		const wikipedia = createWikipediaClient({ wikimedia: wikimedia.client, now: () => NOW });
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
