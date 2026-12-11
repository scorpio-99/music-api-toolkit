import { DAY_MS } from '../core/internal';
import { assertCallOptions } from './arguments';
import type { WikipediaPageviewWindow, WikipediaResolvedPageviewWindow } from './types';

/** First day the per-article pageview data exists. */
export const WIKIPEDIA_PAGEVIEWS_FIRST_DAY = '20150701';

export const DEFAULT_MONTH_PUBLISH_LAG_DAYS = 3;
export const DEFAULT_DAY_PUBLISH_LAG_DAYS = 2;

const FIRST_DAY_MS = Date.UTC(2015, 6, 1);
/** The largest distance from the epoch a `Date` holds, in ms. */
const MAX_DATE_MS = 8.64e15;
const DAY_FORMAT = /^\d{8}$/;

const LAG_FIELDS: readonly string[] = ['monthPublishLagDays', 'dayPublishLagDays'];

function pad2(value: number): string {
	return String(value).padStart(2, '0');
}

/** "YYYYMMDD" of the UTC day `ms` falls on. The API's buckets are UTC. */
export function formatDay(ms: number): string {
	const date = new Date(ms);
	return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`;
}

/** UTC midnight of a "YYYYMMDD" day, or `null` for anything that is not a real calendar day
 *  (`20240230` would otherwise roll over into March without a word). */
export function parseDay(day: string): number | null {
	if (typeof day !== 'string' || !/^\d{8}$/.test(day)) return null;
	const ms = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6, 8)));
	return formatDay(ms) === day ? ms : null;
}

function assertCount(count: number): void {
	if (!Number.isInteger(count) || count < 1) {
		throw new RangeError(
			`wikipedia: a pageview window needs a whole \`count\` of at least 1, got ${String(count)}.`,
		);
	}
}

function lagOf(name: string, value: number | undefined, fallback: number): number {
	const lag = value ?? fallback;
	if (!Number.isFinite(lag) || lag < 0) {
		throw new RangeError(`wikipedia: \`${name}\` must be a non-negative number, got ${String(lag)}.`);
	}
	return lag;
}

function ordered(
	start: number,
	end: number,
	granularity: 'daily' | 'monthly',
): WikipediaResolvedPageviewWindow {
	// A count or lag far enough out leaves the range of `Date` (NaN) or of four-digit years:
	// such a day would travel as "NaNNaNNaN" in the request and the cache key.
	if (!DAY_FORMAT.test(formatDay(start)) || !DAY_FORMAT.test(formatDay(end))) {
		throw new RangeError('wikipedia: the pageview window lies outside the years 0000 to 9999.');
	}
	// Nothing exists before the first day; an earlier start only asks for buckets the API
	// does not have.
	const from = Math.max(start, FIRST_DAY_MS);
	if (from > end) {
		throw new RangeError(
			`wikipedia: the pageview window ends (${formatDay(end)}) before it starts (${formatDay(from)}); per-article data begins on ${WIKIPEDIA_PAGEVIEWS_FIRST_DAY}.`,
		);
	}
	return { start: formatDay(from), end: formatDay(end), granularity };
}

/**
 * The request window for `window` at the instant `now` (epoch ms). Pure; all dates UTC.
 *
 * Monthly windows end on the last day of the last FULL, PUBLISHED month: the running month is
 * partial, and the aggregate of the month just closed appears a day or two late — read too
 * early it yields a short series that would then be cached. Daily windows end
 * `dayPublishLagDays` before today for the same reason.
 *
 * `lags`: `monthPublishLagDays` (default 3) and `dayPublishLagDays` (default 2), as on
 * `WikipediaPageviewDefaults`. Throws `RangeError` for a count below 1, a malformed date or a
 * start after the end, `TypeError` for an unknown field of `lags`.
 */
export function resolveWikipediaPageviewWindow(
	window: WikipediaPageviewWindow,
	now: number,
	lags?: { monthPublishLagDays?: number | undefined; dayPublishLagDays?: number | undefined },
): WikipediaResolvedPageviewWindow {
	assertCallOptions('lags', lags, LAG_FIELDS);
	if (typeof now !== 'number' || !(Math.abs(now) <= MAX_DATE_MS)) {
		throw new RangeError('wikipedia: `now` must be a time in epoch milliseconds.');
	}

	if (window.kind === 'range') {
		const start = parseDay(window.start);
		const end = parseDay(window.end);
		if (start === null || end === null) {
			throw new RangeError(
				'wikipedia: a pageview range takes `start` and `end` as real "YYYYMMDD" days.',
			);
		}
		if (window.granularity !== 'daily' && window.granularity !== 'monthly') {
			throw new RangeError('wikipedia: a pageview range is "daily" or "monthly".');
		}
		if (start > end) throw new RangeError('wikipedia: a pageview range must not start after it ends.');
		return ordered(start, end, window.granularity);
	}

	if (window.kind === 'days') {
		assertCount(window.count);
		const lag = lagOf('dayPublishLagDays', lags?.dayPublishLagDays, DEFAULT_DAY_PUBLISH_LAG_DAYS);
		// UTC midnight of the day the window ends on.
		const end = Math.floor((now - lag * DAY_MS) / DAY_MS) * DAY_MS;
		return ordered(end - (window.count - 1) * DAY_MS, end, 'daily');
	}

	if (window.kind === 'all-time' || window.kind === 'months') {
		if (window.kind === 'months') assertCount(window.count);
		const lag = lagOf('monthPublishLagDays', lags?.monthPublishLagDays, DEFAULT_MONTH_PUBLISH_LAG_DAYS);
		const reference = new Date(now - lag * DAY_MS);
		const year = reference.getUTCFullYear();
		const month = reference.getUTCMonth();
		// Day 0 of the reference month is the last day of the month before it.
		const end = Date.UTC(year, month, 0);
		const start = window.kind === 'months' ? Date.UTC(year, month - window.count, 1) : FIRST_DAY_MS;
		return ordered(start, end, 'monthly');
	}

	throw new RangeError('wikipedia: unknown pageview window kind.');
}
