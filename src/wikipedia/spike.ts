import { formatDay, parseDay } from './pageview-window';
import type { WikipediaPageviewSeries, WikipediaPageviewSpike, WikipediaPageviewSpikeOptions } from './types';

export interface ResolvedSpikeOptions {
	recentDays: number;
	baselineDays: number;
	minRatio: number;
	minRecentDailyAverage: number;
	minDaysWithData: number;
}

const DAY_MS = 86_400_000;

function wholeDays(name: string, value: number): number {
	if (!Number.isInteger(value) || value < 1) {
		throw new RangeError(`\`${name}\` must be a whole number of at least 1, got ${String(value)}.`);
	}
	return value;
}

function threshold(name: string, value: number): number {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(`\`${name}\` must be a non-negative number, got ${String(value)}.`);
	}
	return value;
}

/** The options with their defaults. The defaults are a starting point measured on
 *  popular-music articles, not a definition: none of them is a provider fact. */
export function resolveSpikeOptions(options?: WikipediaPageviewSpikeOptions): ResolvedSpikeOptions {
	return {
		recentDays: wholeDays('recentDays', options?.recentDays ?? 7),
		baselineDays: wholeDays('baselineDays', options?.baselineDays ?? 53),
		minRatio: threshold('minRatio', options?.minRatio ?? 2.5),
		minRecentDailyAverage: threshold('minRecentDailyAverage', options?.minRecentDailyAverage ?? 50),
		minDaysWithData: threshold('minDaysWithData', options?.minDaysWithData ?? 30),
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
 * That reading of an absent date holds only for an article that existed on it. The days
 * before a young article was written are absent too, and counted as zeros they would thin
 * its baseline until an ordinary week looks like a spike. The baseline is therefore measured
 * only when it is whole: the window holds all `baselineDays`, and some series reports a date
 * on or before the baseline's first day. A longer window may carry that proof in front of the
 * baseline.
 *
 * `null`: not enough data to judge (no series, a window shorter than both periods, data that
 * starts after the baseline's first day, or fewer than `minDaysWithData` dates with data in
 * the two periods). Throws `TypeError` for a series that is not daily or whose window differs
 * from the first one's.
 */
export function measurePageviewSpike(
	series: readonly WikipediaPageviewSeries[],
	options?: WikipediaPageviewSpikeOptions,
): WikipediaPageviewSpike | null {
	const { recentDays, baselineDays, minRatio, minRecentDailyAverage, minDaysWithData } =
		resolveSpikeOptions(options);
	const first = series[0];
	if (first === undefined) return null;

	const viewsByDate = new Map<string, number>();
	for (const one of series) {
		if (one.window.granularity !== 'daily') {
			throw new TypeError('measurePageviewSpike needs daily series.');
		}
		if (one.window.start !== first.window.start || one.window.end !== first.window.end) {
			throw new TypeError('measurePageviewSpike needs every series over the same window.');
		}
		for (const point of one.points) {
			if (!Number.isFinite(point.views)) continue;
			viewsByDate.set(point.date, (viewsByDate.get(point.date) ?? 0) + point.views);
		}
	}

	const start = parseDay(first.window.start);
	const end = parseDay(first.window.end);
	if (start === null || end === null || start > end) {
		throw new TypeError('measurePageviewSpike needs a window of "YYYYMMDD" days.');
	}
	// Rounded: a day count from UTC midnights is whole, the division only may not be.
	const windowDays = Math.round((end - start) / DAY_MS) + 1;
	if (windowDays < recentDays + baselineDays) return null;

	// "YYYYMMDD" strings order like their dates.
	const baselineStart = formatDay(end - (recentDays + baselineDays - 1) * DAY_MS);
	let reachesBack = false;
	for (const date of viewsByDate.keys()) {
		if (date <= baselineStart) {
			reachesBack = true;
			break;
		}
	}
	if (!reachesBack) return null;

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
