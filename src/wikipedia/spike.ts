import { DAY_MS } from '../core/internal';
import { assertCallOptions } from './arguments';
import { formatDay, parseDay } from './pageview-window';
import type { WikipediaPageviewSeries, WikipediaPageviewSpike, WikipediaPageviewSpikeOptions } from './types';

export interface ResolvedSpikeOptions {
	recentDays: number;
	baselineDays: number;
	minRatio: number;
	minRecentDailyAverage: number;
	minDaysWithData: number;
}

/**
 * Days `getPageviewSpike` reads IN FRONT of the baseline unless the call names `leadInDays`.
 * They are never summed; they only carry the proof that the article existed when the baseline
 * began (see the measure). With them, a day without views at the start of the baseline is a
 * zero like any other: the article counts as too young only when all of these days AND the
 * baseline's first day are absent.
 */
const DEFAULT_SPIKE_LEAD_IN_DAYS = 7;

/** The lead-in of one read: a whole number of days, 0 included. */
export function resolveSpikeLeadInDays(value: number | undefined): number {
	const days = value ?? DEFAULT_SPIKE_LEAD_IN_DAYS;
	if (!Number.isInteger(days) || days < 0) {
		throw new RangeError(
			`wikipedia: \`leadInDays\` must be a whole number of at least 0, got ${String(days)}.`,
		);
	}
	return days;
}

function wholeDays(name: string, value: number): number {
	if (!Number.isInteger(value) || value < 1) {
		throw new RangeError(
			`wikipedia: \`${name}\` must be a whole number of at least 1, got ${String(value)}.`,
		);
	}
	return value;
}

function threshold(name: string, value: number): number {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(`wikipedia: \`${name}\` must be a non-negative number, got ${String(value)}.`);
	}
	return value;
}

const SPIKE_FIELDS: readonly string[] = [
	'recentDays',
	'baselineDays',
	'minRatio',
	'minRecentDailyAverage',
	'minDaysWithData',
];

/** Days with data asked for unless the call names `minDaysWithData`: half of the periods
 *  (rounded up), at most this. */
const DEFAULT_MIN_DAYS_WITH_DATA = 30;

/** The options with their defaults. The defaults are a starting point measured on
 *  popular-music articles, not a definition: none of them is a provider fact. */
export function resolveSpikeOptions(options?: WikipediaPageviewSpikeOptions): ResolvedSpikeOptions {
	const recentDays = wholeDays('recentDays', options?.recentDays ?? 7);
	const baselineDays = wholeDays('baselineDays', options?.baselineDays ?? 53);
	const measuredDays = recentDays + baselineDays;
	const minDaysWithData = threshold(
		'minDaysWithData',
		options?.minDaysWithData ?? Math.min(DEFAULT_MIN_DAYS_WITH_DATA, Math.ceil(measuredDays / 2)),
	);
	// The periods hold no more days than this: a larger minimum would answer null forever.
	if (minDaysWithData > measuredDays) {
		throw new RangeError(
			`wikipedia: \`minDaysWithData\` (${String(minDaysWithData)}) exceeds the ${String(measuredDays)} days of \`recentDays\` and \`baselineDays\`.`,
		);
	}
	return {
		recentDays,
		baselineDays,
		minRatio: threshold('minRatio', options?.minRatio ?? 2.5),
		minRecentDailyAverage: threshold('minRecentDailyAverage', options?.minRecentDailyAverage ?? 50),
		minDaysWithData,
	};
}

/**
 * How the last `recentDays` of a daily window compare with the `baselineDays` before them.
 * Pure. `series` are DAILY series over the same window, one per edition.
 *
 * The editions are summed per calendar DATE. The API leaves out days without views, so two
 * series of the same window can differ in length; aligned by position from the end, one of
 * them would slide against the other and a quiet week would be compared with a busy one.
 * A date no series reports counts as 0 views, and the averages divide by the length of the
 * period, not by the number of days with data.
 *
 * That reading of an absent date holds only for an article that existed on it. What a series
 * looks like, per the Analytics API documentation and unverified against the live API: one
 * item per day that had views, in date order; a day without views is left out wherever it
 * falls; the days before an article was created are left out too, so a young article's series
 * simply begins late. Counted as zeros, those days would thin its baseline until an ordinary
 * week looks like a spike.
 *
 * The two kinds of absence are told apart by position alone. Only the LEADING run, the dates
 * from the window's first day up to the first date any series reports, can be "before the
 * article existed"; an absent date after it is a day without views. The baseline is measured
 * when it is whole: the window holds all `baselineDays`, and the leading run ends on or before
 * the baseline's first day. So the proof that the article existed is a date with data in
 * front of the baseline or on its first day. A window of exactly both periods leaves one day
 * for that proof, and a single day without views there reads as "too young"; pass a window
 * with days in front of the baseline (`getPageviewSpike` reads its `leadInDays`, 7 by default)
 * and only a run of absent days as long as that lead-in plus one can.
 *
 * `null`: not enough data to judge (no series, a window shorter than both periods, data that
 * starts after the baseline's first day, or fewer than `minDaysWithData` dates with data in
 * the two periods). Throws `TypeError` for a series that is not daily or whose window differs
 * from the first one's.
 */
export function measureWikipediaPageviewSpike(
	series: readonly WikipediaPageviewSeries[],
	options?: WikipediaPageviewSpikeOptions,
): WikipediaPageviewSpike | null {
	assertCallOptions('options', options, SPIKE_FIELDS);
	return measureResolvedSpike(series, resolveSpikeOptions(options));
}

/** The measure with its options resolved once, by `getPageviewSpike` before its requests. */
export function measureResolvedSpike(
	series: readonly WikipediaPageviewSeries[],
	options: ResolvedSpikeOptions,
): WikipediaPageviewSpike | null {
	const { recentDays, baselineDays, minRatio, minRecentDailyAverage, minDaysWithData } = options;
	const first = series[0];
	if (first === undefined) return null;

	const viewsByDate = new Map<string, number>();
	for (const one of series) {
		if (one.window.granularity !== 'daily') {
			throw new TypeError('wikipedia: the spike measure needs daily series.');
		}
		if (one.window.start !== first.window.start || one.window.end !== first.window.end) {
			throw new TypeError('wikipedia: the spike measure needs every series over the same window.');
		}
		for (const point of one.points) {
			if (!Number.isFinite(point.views)) continue;
			viewsByDate.set(point.date, (viewsByDate.get(point.date) ?? 0) + point.views);
		}
	}

	const start = parseDay(first.window.start);
	const end = parseDay(first.window.end);
	if (start === null || end === null || start > end) {
		throw new TypeError('wikipedia: the spike measure needs a window of "YYYYMMDD" days.');
	}
	// Rounded: a day count from UTC midnights is whole, the division only may not be.
	const windowDays = Math.round((end - start) / DAY_MS) + 1;
	if (windowDays < recentDays + baselineDays) return null;

	// "YYYYMMDD" strings order like their dates.
	const baselineStart = formatDay(end - (recentDays + baselineDays - 1) * DAY_MS);
	// The leading run of absent dates ends at the oldest date with data.
	let oldest: string | null = null;
	for (const date of viewsByDate.keys()) {
		if (oldest === null || date < oldest) oldest = date;
	}
	if (oldest === null || oldest > baselineStart) return null;

	let recent = 0;
	let baseline = 0;
	let daysWithData = 0;
	for (let back = 0; back < recentDays + baselineDays; back++) {
		const views = viewsByDate.get(formatDay(end - back * DAY_MS));
		if (views === undefined) continue;
		daysWithData++;
		if (back < recentDays) recent += views;
		else baseline += views;
	}
	// Data on a handful of dates is no series to judge.
	if (daysWithData < minDaysWithData) return null;

	const recentDailyAverage = recent / recentDays;
	const baselineDailyAverage = baseline / baselineDays;
	// No division by zero, and an article that only just appeared is not a spike.
	const ratio = baselineDailyAverage > 0 ? recentDailyAverage / baselineDailyAverage : null;
	return {
		recentDailyAverage,
		baselineDailyAverage,
		ratio,
		spiking: ratio !== null && ratio >= minRatio && recentDailyAverage >= minRecentDailyAverage,
	};
}
