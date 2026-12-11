import { afterEach, describe, expect, it, vi } from 'vitest';
import { WIKIPEDIA_PAGEVIEWS_FIRST_DAY, resolveWikipediaPageviewWindow } from '../../src/wikipedia/index';
import { at } from './fixtures';

describe('resolveWikipediaPageviewWindow: all-time', () => {
	it('runs from the first day of the data to the end of the last full month', () => {
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2026-10-26T12:00:00Z'))).toEqual({
			start: '20150701',
			end: '20260930',
			granularity: 'monthly',
		});
		expect(WIKIPEDIA_PAGEVIEWS_FIRST_DAY).toBe('20150701');
	});

	it('does not count the month just closed while it may be unpublished', () => {
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2026-10-02T12:00:00Z')).end).toBe(
			'20260831',
		);
	});

	it('crosses the year boundary', () => {
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2027-01-20T00:00:00Z')).end).toBe(
			'20261231',
		);
	});

	it('takes the publishing lag as an option', () => {
		const now = at('2026-10-02T12:00:00Z');
		expect(
			resolveWikipediaPageviewWindow({ kind: 'all-time' }, now, { monthPublishLagDays: 0 }).end,
		).toBe('20260930');
		expect(
			resolveWikipediaPageviewWindow({ kind: 'all-time' }, now, { monthPublishLagDays: 40 }).end,
		).toBe('20260731');
	});

	it('ends February on the 29th in a leap year', () => {
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2024-03-10T00:00:00Z')).end).toBe(
			'20240229',
		);
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2025-03-10T00:00:00Z')).end).toBe(
			'20250228',
		);
	});

	it('uses UTC whatever the hour', () => {
		// 23:30 UTC on the 3rd is still inside the lag; half an hour later it is not.
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2026-10-03T23:30:00Z')).end).toBe(
			'20260831',
		);
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2026-10-04T00:00:00Z')).end).toBe(
			'20260930',
		);
	});

	it('has no window before the first month of data closed', () => {
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2015-07-20T00:00:00Z')),
		).toThrow(RangeError);
	});
});

describe('resolveWikipediaPageviewWindow: months', () => {
	it('is the last full month for a count of 1', () => {
		expect(
			resolveWikipediaPageviewWindow({ kind: 'months', count: 1 }, at('2024-03-10T00:00:00Z')),
		).toEqual({
			start: '20240201',
			end: '20240229',
			granularity: 'monthly',
		});
	});

	it('spans twelve full months across a year boundary', () => {
		expect(
			resolveWikipediaPageviewWindow({ kind: 'months', count: 12 }, at('2026-06-15T00:00:00Z')),
		).toEqual({
			start: '20250601',
			end: '20260531',
			granularity: 'monthly',
		});
		expect(
			resolveWikipediaPageviewWindow({ kind: 'months', count: 12 }, at('2026-01-20T00:00:00Z')),
		).toEqual({
			start: '20250101',
			end: '20251231',
			granularity: 'monthly',
		});
	});

	it('is clamped at the first day of the data', () => {
		expect(
			resolveWikipediaPageviewWindow({ kind: 'months', count: 500 }, at('2026-10-26T00:00:00Z')).start,
		).toBe('20150701');
	});

	it.each([0, -1, 1.5, Number.NaN])('throws RangeError for a count of %s', (count) => {
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'months', count }, at('2026-10-26T00:00:00Z')),
		).toThrow(RangeError);
	});
});

describe('resolveWikipediaPageviewWindow: days', () => {
	it('ends two days back and holds exactly the count', () => {
		expect(
			resolveWikipediaPageviewWindow({ kind: 'days', count: 60 }, at('2024-03-02T12:00:00Z')),
		).toEqual({
			start: '20240101',
			end: '20240229',
			granularity: 'daily',
		});
	});

	it('takes the lag as an option', () => {
		const now = at('2024-03-02T12:00:00Z');
		expect(
			resolveWikipediaPageviewWindow({ kind: 'days', count: 1 }, now, { dayPublishLagDays: 0 }),
		).toEqual({
			start: '20240302',
			end: '20240302',
			granularity: 'daily',
		});
		expect(
			resolveWikipediaPageviewWindow({ kind: 'days', count: 7 }, now, { dayPublishLagDays: 5 }).end,
		).toBe('20240226');
	});

	it('is clamped at the first day of the data', () => {
		expect(
			resolveWikipediaPageviewWindow({ kind: 'days', count: 60 }, at('2015-07-12T00:00:00Z')),
		).toEqual({
			start: '20150701',
			end: '20150710',
			granularity: 'daily',
		});
	});

	it('throws RangeError for a count below 1 and for a negative lag', () => {
		const now = at('2024-03-02T12:00:00Z');
		expect(() => resolveWikipediaPageviewWindow({ kind: 'days', count: 0 }, now)).toThrow(RangeError);
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'days', count: 7 }, now, { dayPublishLagDays: -1 }),
		).toThrow(RangeError);
	});
});

describe('resolveWikipediaPageviewWindow: range', () => {
	const now = at('2026-10-26T00:00:00Z');

	it('is used as given', () => {
		expect(
			resolveWikipediaPageviewWindow(
				{ kind: 'range', start: '20240105', end: '20240120', granularity: 'daily' },
				now,
			),
		).toEqual({ start: '20240105', end: '20240120', granularity: 'daily' });
	});

	it('clamps a start before the first day of the data', () => {
		expect(
			resolveWikipediaPageviewWindow(
				{ kind: 'range', start: '20100101', end: '20151231', granularity: 'monthly' },
				now,
			),
		).toEqual({ start: '20150701', end: '20151231', granularity: 'monthly' });
	});

	it.each([
		['a malformed day', '2024-01-05', '20240120'],
		['a day that does not exist', '20240230', '20240301'],
		['a start after the end', '20240201', '20240101'],
		['an end before the data begins', '20100101', '20120101'],
	])('throws RangeError for %s', (_name, start, end) => {
		expect(() =>
			resolveWikipediaPageviewWindow({ kind: 'range', start, end, granularity: 'daily' }, now),
		).toThrow(RangeError);
	});
});

describe('resolveWikipediaPageviewWindow: the runtime zone', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	// The API's buckets are UTC days. West of UTC a local reading of UTC midnight is the day
	// before; east of it, an instant late in the UTC day is already the next one. Both sides,
	// whatever zone the suite itself runs in.
	it.each([
		['America/Los_Angeles', 1],
		['Pacific/Kiritimati', -1],
	])('reads every date in UTC under %s', (zone, sign) => {
		vi.stubEnv('TZ', zone);
		// Proof that the zone took effect: under UTC this test would mean nothing.
		expect(Math.sign(new Date(2026, 9, 3).getTimezoneOffset())).toBe(sign);

		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2026-10-03T23:30:00Z')).end).toBe(
			'20260831',
		);
		expect(resolveWikipediaPageviewWindow({ kind: 'all-time' }, at('2026-10-04T00:00:00Z')).end).toBe(
			'20260930',
		);
		expect(
			resolveWikipediaPageviewWindow({ kind: 'months', count: 12 }, at('2026-01-04T00:00:00Z')),
		).toEqual({ start: '20250101', end: '20251231', granularity: 'monthly' });
		expect(
			resolveWikipediaPageviewWindow({ kind: 'days', count: 2 }, at('2024-03-02T00:00:00Z')),
		).toEqual({ start: '20240228', end: '20240229', granularity: 'daily' });
		expect(
			resolveWikipediaPageviewWindow({ kind: 'days', count: 1 }, at('2024-03-02T23:59:59Z'), {
				dayPublishLagDays: 0,
			}),
		).toEqual({ start: '20240302', end: '20240302', granularity: 'daily' });
		expect(
			resolveWikipediaPageviewWindow(
				{ kind: 'range', start: '20240101', end: '20240131', granularity: 'daily' },
				at('2026-10-26T00:00:00Z'),
			),
		).toEqual({ start: '20240101', end: '20240131', granularity: 'daily' });
	});
});
