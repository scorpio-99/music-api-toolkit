import type { TicketmasterEvent } from './model';

type WithStart = Pick<TicketmasterEvent, 'start'>;

/** `YYYY-MM-DD` and nothing else. */
function isDateOnly(value: string): boolean {
	return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** The venue's calendar day of an event: `localDate`, else the day part of the instant.
 *  `undefined` for an event without either. */
export function eventLocalDay(event: WithStart): string | undefined {
	return event.start.localDate ?? event.start.dateTime?.slice(0, 10);
}

/**
 * When an event starts, as epoch ms: the instant when the API has a time, else the
 * RUNTIME-LOCAL midnight of the venue day. `NaN` for an undated event.
 *
 * The day is built from its parts on purpose: `new Date('2027-03-05')` is UTC midnight, which
 * west of Greenwich is the previous evening, so a date-only event would sort ahead of the
 * shows of the evening before. No time-zone arithmetic happens here; `timezone` is on the
 * event for a caller that needs the exact venue instant.
 */
export function ticketmasterEventStartMs(event: WithStart): number {
	const { start } = event;
	if (start.dateUndetermined) return Number.NaN;
	if (start.dateTime !== undefined) return Date.parse(start.dateTime);
	if (start.localDate === undefined || !isDateOnly(start.localDate)) return Number.NaN;
	const [year, month, day] = start.localDate.split('-').map(Number) as [number, number, number];
	return new Date(year, month - 1, day).getTime();
}

/** Ascending by start; events without a usable start come last, in their given order. */
export function compareTicketmasterEventsByStart(a: WithStart, b: WithStart): number {
	const aMs = ticketmasterEventStartMs(a);
	const bMs = ticketmasterEventStartMs(b);
	const aKnown = Number.isFinite(aMs);
	const bKnown = Number.isFinite(bMs);
	if (aKnown && bKnown) return aMs - bMs;
	if (aKnown) return -1;
	if (bKnown) return 1;
	return 0;
}

/** The same events with the undated ones moved behind the dated ones; the order inside each
 *  group stays the API's (a relevance order must survive). */
export function undatedLast<T extends WithStart>(events: readonly T[]): T[] {
	const dated: T[] = [];
	const undated: T[] = [];
	for (const event of events) (event.start.dateUndetermined ? undated : dated).push(event);
	return undated.length === 0 ? dated : [...dated, ...undated];
}
