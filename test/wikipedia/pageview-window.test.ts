import { describe, expect, it } from 'vitest';
import { PAGEVIEWS_FIRST_DAY, resolvePageviewWindow } from '../../src/wikipedia/index';
import { at } from './fixtures';

describe('resolvePageviewWindow: all-time', () => {
	it('runs from the first day of the data to the end of the last full month', () => {
		expect(resolvePageviewWindow({ kind: 'all-time' }, at('2026-10-26T12:00:00Z'))).toEqual({
			start: '20150701',
			end: '20260930',
			granularity: 'monthly',
		});
		expect(PAGEVIEWS_FIRST_DAY).toBe('20150701');
	});

	it('does not count the month just closed while it may be unpublished', () => {
		expect(resolvePageviewWindow({ kind: 'all-time' }, at('2026-10-02T12:00:00Z')).end).toBe('20260831');
	});

	it('crosses the year boundary', () => {
		expect(resolvePageviewWindow({ kind: 'all-time' }, at('2027-01-20T00:00:00Z')).end).toBe('20261231');
	});

	it('takes the publishing lag as an option', () => {
		const now = at('2026-10-02T12:00:00Z');
		expect(resolvePageviewWindow({ kind: 'all-time' }, now, { monthPublishLagDays: 0 }).end).toBe(
			'20260930',
		);
		expect(resolvePageviewWindow({ kind: 'all-time' }, now, { monthPublishLagDays: 40 }).end).toBe(
			'20260731',
		);
	});

	it('ends February on the 29th in a leap year', () => {
		expect(resolvePageviewWindow({ kind: 'all-time' }, at('2024-03-10T00:00:00Z')).end).toBe('20240229');
		expect(resolvePageviewWindow({ kind: 'all-time' }, at('2025-03-10T00:00:00Z')).end).toBe('20250228');
	});

	it('uses UTC whatever the hour', () => {
		// 23:30 UTC on the 3rd is still inside the lag; half an hour later it is not.
		expect(resolvePageviewWindow({ kind: 'all-time' }, at('2026-10-03T23:30:00Z')).end).toBe('20260831');
		expect(resolvePageviewWindow({ kind: 'all-time' }, at('2026-10-04T00:00:00Z')).end).toBe('20260930');
	});

	it('has no window before the first month of data closed', () => {
		expect(() => resolvePageviewWindow({ kind: 'all-time' }, at('2015-07-20T00:00:00Z'))).toThrow(
			RangeError,
		);
	});
});

describe('resolvePageviewWindow: months', () => {
	it('is the last full month for a count of 1', () => {
		expect(resolvePageviewWindow({ kind: 'months', count: 1 }, at('2024-03-10T00:00:00Z'))).toEqual({
			start: '20240201',
			end: '20240229',
			granularity: 'monthly',
		});
	});

	it('spans twelve full months across a year boundary', () => {
		expect(resolvePageviewWindow({ kind: 'months', count: 12 }, at('2026-06-15T00:00:00Z'))).toEqual({
			start: '20250601',
			end: '20260531',
			granularity: 'monthly',
		});
		expect(resolvePageviewWindow({ kind: 'months', count: 12 }, at('2026-01-20T00:00:00Z'))).toEqual({
			start: '20250101',
			end: '20251231',
			granularity: 'monthly',
		});
	});

	it('is clamped at the first day of the data', () => {
		expect(resolvePageviewWindow({ kind: 'months', count: 500 }, at('2026-10-26T00:00:00Z')).start).toBe(
			'20150701',
		);
	});

	it.each([0, -1, 1.5, Number.NaN])('throws RangeError for a count of %s', (count) => {
		expect(() => resolvePageviewWindow({ kind: 'months', count }, at('2026-10-26T00:00:00Z'))).toThrow(
			RangeError,
		);
	});
});

describe('resolvePageviewWindow: days', () => {
	it('ends two days back and holds exactly the count', () => {
		expect(resolvePageviewWindow({ kind: 'days', count: 60 }, at('2024-03-02T12:00:00Z'))).toEqual({
			start: '20240101',
			end: '20240229',
			granularity: 'daily',
		});
	});

	it('takes the lag as an option', () => {
		const now = at('2024-03-02T12:00:00Z');
		expect(resolvePageviewWindow({ kind: 'days', count: 1 }, now, { dayPublishLagDays: 0 })).toEqual({
			start: '20240302',
			end: '20240302',
			granularity: 'daily',
		});
		expect(resolvePageviewWindow({ kind: 'days', count: 7 }, now, { dayPublishLagDays: 5 }).end).toBe(
			'20240226',
		);
	});

	it('is clamped at the first day of the data', () => {
		expect(resolvePageviewWindow({ kind: 'days', count: 60 }, at('2015-07-12T00:00:00Z'))).toEqual({
			start: '20150701',
			end: '20150710',
			granularity: 'daily',
		});
	});

	it('throws RangeError for a count below 1 and for a negative lag', () => {
		const now = at('2024-03-02T12:00:00Z');
		expect(() => resolvePageviewWindow({ kind: 'days', count: 0 }, now)).toThrow(RangeError);
		expect(() =>
			resolvePageviewWindow({ kind: 'days', count: 7 }, now, { dayPublishLagDays: -1 }),
		).toThrow(RangeError);
	});
});

describe('resolvePageviewWindow: range', () => {
	const now = at('2026-10-26T00:00:00Z');

	it('is used as given', () => {
		expect(
			resolvePageviewWindow(
				{ kind: 'range', start: '20240105', end: '20240120', granularity: 'daily' },
				now,
			),
		).toEqual({ start: '20240105', end: '20240120', granularity: 'daily' });
	});

	it('clamps a start before the first day of the data', () => {
		expect(
			resolvePageviewWindow(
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
		expect(() => resolvePageviewWindow({ kind: 'range', start, end, granularity: 'daily' }, now)).toThrow(
			RangeError,
		);
	});
});
