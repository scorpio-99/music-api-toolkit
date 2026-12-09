import { eventLocalDay } from './dates';
import type { TicketmasterCollapseUpsellOptions, TicketmasterEvent, TicketmasterEventPackage } from './model';

// Upsell listings (VIP packages, box seats, premium lounges, fast track, shuttle buses,
// parking) are published as separate sibling EVENTS next to the standard ticket, often with
// the package as the first attraction. The patterns below are naming habits observed in
// listings, not API contract; both can be replaced.

/** Names an upsell listing carries. */
export const TICKETMASTER_UPSELL_PATTERN =
	/\b(vip|box[ -]?seats?|premium|platinum|packages?|comfort seats?|vinyl room|lounge|suites?|upgrades?|hospitality|meet\s*&\s*greet|ticket not includ\w*|not incl|fast[ -]?track|shuttle\w*|parking)\b/i;

/** Listings that are never a standalone ticket: lounge access, shuttle, parking, anything
 *  billed as "ticket not included". */
export const TICKETMASTER_ADDON_PATTERN =
	/\b(vinyl room|shuttle\w*|parking|ticket not includ\w*|not incl)\b/i;

/** `test` on a caller's pattern: one with the `g` or `y` flag keeps a position between calls. */
function matches(pattern: RegExp, text: string): boolean {
	pattern.lastIndex = 0;
	return pattern.test(text);
}

/** Whether an event name marks an upsell listing. */
export function isTicketmasterUpsellName(
	name: string,
	pattern: RegExp = TICKETMASTER_UPSELL_PATTERN,
): boolean {
	return matches(pattern, name);
}

// A venue the API sends without a name is known by its address line only; an add-on's place
// ("Parking Road 1") is then told apart there.
function isPureAddOn(event: TicketmasterEvent, pattern: RegExp): boolean {
	const place = event.venue?.name ?? event.venue?.addressLine1 ?? '';
	return matches(pattern, event.name) || matches(pattern, place);
}

/**
 * The short label of a package: the segment of the listing's name that carries the marker.
 * Listings bill it as a suffix behind `|` (the LAST marked segment wins) or as a prefix
 * before ` - ` (only the FIRST segment counts); otherwise the trimmed full name.
 */
export function ticketmasterPackageLabel(
	name: string,
	pattern: RegExp = TICKETMASTER_UPSELL_PATTERN,
): string {
	const pipeParts = name
		.split('|')
		.map((part) => part.trim())
		.filter(Boolean);
	if (pipeParts.length > 1) {
		const marked = pipeParts.filter((part) => matches(pattern, part));
		const last = marked[marked.length - 1];
		if (last !== undefined) return last;
	}
	const dashParts = name
		.split(' - ')
		.map((part) => part.trim())
		.filter(Boolean);
	const head = dashParts[0];
	if (dashParts.length > 1 && head !== undefined && matches(pattern, head)) return head;
	return name.trim();
}

// Day + city, not venue id: an add-on lives at a sibling venue of the arena and would never
// meet its standard event by venue id. The VENUE day, because a show and its add-on can
// straddle 00:00 UTC. An undated event has no key and is never grouped.
function groupKey(event: TicketmasterEvent): string | undefined {
	if (event.start.dateUndetermined) return undefined;
	const day = eventLocalDay(event);
	if (day === undefined) return undefined;
	return `${day}|${(event.venue?.city ?? '').toLowerCase()}`;
}

function attractionNames(event: TicketmasterEvent): string[] {
	return event.attractions.map((attraction) => attraction.name.toLowerCase());
}

// Day and city are given by the group; what is left is the artist. The upsell's own first
// attraction is not trusted (it is frequently the package itself), so the two must share ANY
// attraction, or the upsell's billed name must mention the standard's first attraction.
// Listings without any lineup on either side (a club night) have only their titles: the
// upsell's must contain the standard's.
function belongsTo(upsell: TicketmasterEvent, standard: TicketmasterEvent): boolean {
	if (upsell.attractions.length === 0 && standard.attractions.length === 0) {
		const title = standard.name.trim().toLowerCase();
		return title !== '' && upsell.name.toLowerCase().includes(title);
	}
	const standardActs = new Set(attractionNames(standard));
	if (attractionNames(upsell).some((name) => standardActs.has(name))) return true;
	const headliner = standard.attractions[0]?.name.toLowerCase();
	return headliner !== undefined && headliner !== '' && upsell.name.toLowerCase().includes(headliner);
}

/**
 * Folds upsell listings onto the standard event of the same show (same venue day, same city,
 * same artist) as `packages`.
 *
 * - An upsell without a standard sibling SURVIVES, flagged `isPackageListing`: usually the
 *   standard sale sold out and was delisted, and this is the only listing left of a real show.
 * - Unless it is a pure add-on (`addOnPattern`, tested on the event name and the venue name,
 *   or the address line of a venue without a name): a
 *   sold-out show's lounge or parking listing would otherwise pose as a tour date. A real act
 *   whose name matches that pattern is dropped too when it stands alone;
 *   `dropOrphanAddOns: false` or an own pattern is the remedy.
 * - An upsell is never folded onto a different artist playing the same city that day.
 *
 * Returns a new array; changed events are shallow copies, the inputs are not mutated.
 */
export function collapseTicketmasterUpsells(
	events: readonly TicketmasterEvent[],
	options?: TicketmasterCollapseUpsellOptions,
): TicketmasterEvent[] {
	const upsellPattern = options?.upsellPattern ?? TICKETMASTER_UPSELL_PATTERN;
	const addOnPattern = options?.addOnPattern ?? TICKETMASTER_ADDON_PATTERN;
	const dropOrphanAddOns = options?.dropOrphanAddOns !== false;

	const keys = new Map<TicketmasterEvent, string | undefined>();
	const upsells = new Set<TicketmasterEvent>();
	/** Several standards can share a day and city: two artists on the same night. */
	const standardsByGroup = new Map<string, TicketmasterEvent[]>();
	for (const event of events) {
		const key = groupKey(event);
		keys.set(event, key);
		if (key === undefined) continue;
		if (matches(upsellPattern, event.name)) {
			upsells.add(event);
			continue;
		}
		const group = standardsByGroup.get(key);
		if (group) group.push(event);
		else standardsByGroup.set(key, [event]);
	}

	const packagesByStandard = new Map<TicketmasterEvent, TicketmasterEventPackage[]>();
	const survivors: TicketmasterEvent[] = [];
	for (const event of events) {
		if (!upsells.has(event)) {
			survivors.push(event);
			continue;
		}
		const group = standardsByGroup.get(keys.get(event) ?? '') ?? [];
		const standard = group.find((candidate) => belongsTo(event, candidate));
		if (standard === undefined) {
			if (dropOrphanAddOns && isPureAddOn(event, addOnPattern)) continue;
			survivors.push(event.isPackageListing === true ? event : { ...event, isPackageListing: true });
			continue;
		}
		const packages = packagesByStandard.get(standard) ?? [];
		if (!packages.some((existing) => existing.id === event.id)) {
			const entry: TicketmasterEventPackage = {
				id: event.id,
				label: ticketmasterPackageLabel(event.name, upsellPattern),
				name: event.name,
			};
			if (event.url !== undefined) entry.url = event.url;
			if (event.priceRanges !== undefined) entry.priceRanges = event.priceRanges;
			packages.push(entry);
		}
		packagesByStandard.set(standard, packages);
	}

	return survivors.map((event) => {
		const gained = packagesByStandard.get(event);
		if (gained === undefined) return event;
		const merged = [...(event.packages ?? [])];
		for (const entry of gained)
			if (!merged.some((existing) => existing.id === entry.id)) merged.push(entry);
		return { ...event, packages: merged };
	});
}
