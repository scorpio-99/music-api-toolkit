import type { TicketmasterEvent } from './model';

/** `YYYY-MM-DD` and nothing else. */
function isDateOnly(value: string): boolean {
	return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** `HH:mm` or `HH:mm:ss`. */
function isWallTime(value: string): boolean {
	return /^\d{2}:\d{2}(?::\d{2})?$/.test(value);
}

/** The calendar day of an event: the venue's (`localDate`), else the UTC day of the instant
 *  (`dateTime`), which can be the day before or after the venue's. `undefined` for an event
 *  without either. */
export function eventLocalDay(event: Pick<TicketmasterEvent, 'start'>): string | undefined {
	return event.start.localDate ?? event.start.dateTime?.slice(0, 10);
}

/**
 * When an event starts, as epoch ms: the instant when the API has a time, else the
 * RUNTIME-LOCAL midnight of the venue day. `NaN` for an undated event.
 *
 * For a date-only event the number therefore depends on the time zone of the process (a
 * server on UTC and a phone in Los Angeles give different numbers for one event): show it
 * with the event's `timezone`, and do not sort by it; `compareTicketmasterEventsByStart`
 * orders without any zone. The day is built from its parts, not with
 * `new Date('2027-03-05')`, which is UTC midnight.
 */
export function ticketmasterEventStartMs(event: Pick<TicketmasterEvent, 'start'>): number {
	const { start } = event;
	if (start.dateUndetermined) return Number.NaN;
	if (start.dateTime !== undefined) return Date.parse(start.dateTime);
	if (start.localDate === undefined || !isDateOnly(start.localDate)) return Number.NaN;
	const [year, month, day] = start.localDate.split('-').map(Number) as [number, number, number];
	return new Date(year, month - 1, day).getTime();
}

/** What an event sorts by: the venue's calendar day and wall time, with the instant behind
 *  them for events at the same local minute; `null` for an event without a usable day. */
interface StartKey {
	day: string;
	/** `HH:mm:ss`, or '' (before every time, as at midnight) for an event with a day but no
	 *  local time. */
	time: string;
	instant: number;
}

const NO_TIME = '';

function startKey(event: Pick<TicketmasterEvent, 'start'>): StartKey | null {
	const { start } = event;
	if (start.dateUndetermined) return null;
	const instant = start.dateTime === undefined ? Number.NaN : Date.parse(start.dateTime);
	const hasInstant = Number.isFinite(instant);
	if (start.localDate !== undefined && isDateOnly(start.localDate)) {
		const time =
			start.localTime !== undefined && isWallTime(start.localTime)
				? start.localTime.padEnd(8, ':00').slice(0, 8)
				: NO_TIME;
		return { day: start.localDate, time, instant };
	}
	// No venue day: the UTC day and time of the instant are all there is.
	if (!hasInstant) return null;
	const iso = new Date(instant).toISOString();
	return { day: iso.slice(0, 10), time: iso.slice(11, 19), instant };
}

/**
 * Ascending by start, the same on every runtime: by the venue's calendar day (`localDate`),
 * then its wall time (`localTime`). A date-only event stands at the start of its own day, as
 * at its midnight, and never ahead of the shows of the evening before, whatever the time zone
 * of the process. Events at the same local day and time order by instant, an event without
 * one (date-only) first. An event without a venue day sorts by the UTC day and time of its
 * instant. Events without a usable start come last, in their given order.
 *
 * Two timed events in different zones on the same local day order by their local times, not
 * by their instants: the order of a calendar, not of a clock.
 */
export function compareTicketmasterEventsByStart(
	a: Pick<TicketmasterEvent, 'start'>,
	b: Pick<TicketmasterEvent, 'start'>,
): number {
	const aKey = startKey(a);
	const bKey = startKey(b);
	if (aKey === null || bKey === null) {
		if (aKey !== null) return -1;
		if (bKey !== null) return 1;
		return 0;
	}
	if (aKey.day !== bKey.day) return aKey.day < bKey.day ? -1 : 1;
	if (aKey.time !== bKey.time) return aKey.time < bKey.time ? -1 : 1;
	const aKnown = Number.isFinite(aKey.instant);
	const bKnown = Number.isFinite(bKey.instant);
	if (aKnown && bKnown) return aKey.instant - bKey.instant;
	if (aKnown) return 1;
	if (bKnown) return -1;
	return 0;
}

/** The same events with the undated ones moved behind the dated ones; the order inside each
 *  group stays the API's (a relevance order must survive). */
export function undatedLast<T extends Pick<TicketmasterEvent, 'start'>>(events: readonly T[]): T[] {
	const dated: T[] = [];
	const undated: T[] = [];
	for (const event of events) (event.start.dateUndetermined ? undated : dated).push(event);
	return undated.length === 0 ? dated : [...dated, ...undated];
}
