import { afterEach, describe, expect, it, vi } from 'vitest';
import { compareTicketmasterEventsByStart, ticketmasterEventStartMs } from '../../src/ticketmaster/index';
import { eventLocalDay, undatedLast } from '../../src/ticketmaster/dates';
import { event } from './fixtures';

function dateOnly(localDate: string) {
	return event({ id: `D-${localDate}`, dates: { start: { localDate } } });
}

function instant(dateTime: string, localDate?: string) {
	return event({ id: `I-${dateTime}`, dates: { start: { dateTime, localDate } } });
}

const undated = event({ id: 'U', dates: { start: { dateTBA: true } } });

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('ticketmasterEventStartMs', () => {
	it('reads a date-only event as runtime-local midnight, not UTC midnight', () => {
		vi.stubEnv('TZ', 'America/Los_Angeles');
		// Proof that the zone took effect: this test means nothing at UTC.
		expect(new Date(2027, 2, 5).getTimezoneOffset()).toBeGreaterThan(0);

		const start = ticketmasterEventStartMs(dateOnly('2027-03-05'));
		expect(start).toBe(new Date(2027, 2, 5).getTime());
		expect(start).not.toBe(Date.parse('2027-03-05'));

		// West of Greenwich, UTC midnight is the previous evening: the date-only event of the
		// 5th must still sort AFTER a show on the evening of the 4th.
		const eveningBefore = instant('2027-03-05T04:00:00Z', '2027-03-04');
		expect(compareTicketmasterEventsByStart(eveningBefore, dateOnly('2027-03-05'))).toBeLessThan(0);
	});

	it('reads an instant as its instant', () => {
		expect(ticketmasterEventStartMs(instant('2027-03-05T19:00:00Z'))).toBe(
			Date.parse('2027-03-05T19:00:00Z'),
		);
	});

	it('is NaN for an undated event, even one with a placeholder day', () => {
		expect(ticketmasterEventStartMs(undated)).toBeNaN();
		expect(
			ticketmasterEventStartMs(event({ dates: { start: { dateTBD: true, localDate: '2027-12-31' } } })),
		).toBeNaN();
		expect(ticketmasterEventStartMs(event({ dates: { start: { localDate: 'soon' } } }))).toBeNaN();
	});
});

describe('compareTicketmasterEventsByStart', () => {
	it('sorts by instant and puts undated events last', () => {
		const early = instant('2027-03-01T19:00:00Z');
		const late = instant('2027-04-01T19:00:00Z');
		const day = dateOnly('2027-03-15');
		const sorted = [undated, late, day, early].sort(compareTicketmasterEventsByStart);
		expect(sorted.map((entry) => entry.id)).toEqual([early.id, day.id, late.id, undated.id]);
	});

	it('keeps undated events in their given order', () => {
		const other = event({ id: 'U2', dates: { start: { dateTBD: true } } });
		expect(compareTicketmasterEventsByStart(undated, other)).toBe(0);
		expect(
			undatedLast([undated, instant('2027-03-01T19:00:00Z'), other]).map((entry) => entry.id),
		).toEqual(['I-2027-03-01T19:00:00Z', 'U', 'U2']);
	});
});

describe('the venue day', () => {
	it('differs from the UTC day of the instant for a late show abroad', () => {
		const late = instant('2027-03-06T01:00:00Z', '2027-03-05');
		expect(late.start.dateTime?.slice(0, 10)).toBe('2027-03-06');
		expect(eventLocalDay(late)).toBe('2027-03-05');
	});

	it('falls back to the day of the instant, and to nothing', () => {
		expect(eventLocalDay(instant('2027-03-06T01:00:00Z'))).toBe('2027-03-06');
		expect(eventLocalDay(undated)).toBeUndefined();
	});

	it('recognises a date-only string', () => {
		expect(Number.isFinite(ticketmasterEventStartMs(dateOnly('2027-03-05')))).toBe(true);
		expect(ticketmasterEventStartMs(dateOnly('2027-03-05T19:00:00Z'))).toBeNaN();
	});
});
