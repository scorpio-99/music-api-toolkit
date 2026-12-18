import { foldName, hasWordCharacter, optionalObject, patternMatches, wordIndexOf } from '../core/internal';
import { COLLAPSE_UPSELL_FIELDS, argumentFailure } from './arguments';
import { eventLocalDay } from './dates';
import type { TicketmasterCollapseUpsellOptions, TicketmasterEvent, TicketmasterEventPackage } from './model';

// Upsell listings (VIP packages, box seats, premium lounges, fast track, shuttle buses,
// parking) are published as separate sibling EVENTS next to the standard ticket, often with
// the package as the first attraction. The patterns below are ENGLISH naming habits observed
// in listings, a starting selection and not API contract; both can be replaced. With
// listings billed in another language ("Carré Or", "Pack") they find nothing, and nothing is
// folded: the safe side.

/** Names an upsell listing carries (English naming habits; see above). */
export const TICKETMASTER_UPSELL_PATTERN =
	/\b(vip|box[ -]?seats?|premium|platinum|packages?|comfort seats?|vinyl room|lounge|suites?|upgrades?|hospitality|meet\s*&\s*greet|ticket not includ\w*|not incl|fast[ -]?track|shuttle\w*|parking)\b/i;

/** Listings that are never a standalone ticket: lounge access, shuttle, parking, anything
 *  billed as "ticket not included" (English naming habits, like the upsell pattern). */
export const TICKETMASTER_ADDON_PATTERN =
	/\b(vinyl room|shuttle\w*|parking|ticket not includ\w*|not incl)\b/i;

const matches = patternMatches;

/** A dash with white space on both sides, `|`, a parenthesis or a bracket. Each alternative
 *  has a fixed length (the white space around a dash is trimmed off the parts afterwards): a
 *  `\s+` on both sides of the dash retried every position of a long run of spaces. */
const BILLING_BREAK = /\s[-\u2013\u2014](?=\s)|\||[()[\]]/;

/** The parts of a billed name: split at `|`, at a dash between spaces, and around
 *  parentheses and brackets. A colon does not split ("Velmar: Orchestral Suites" is a title). */
function billingSegments(name: string): string[] {
	return name
		.split(BILLING_BREAK)
		.map((part) => part.trim())
		.filter((part) => part !== '');
}

/** `pattern` with the `g` flag, for removing every match. */
function globalOf(pattern: RegExp): RegExp {
	return pattern.flags.includes('g') ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
}

/**
 * Whether an event name bills an upsell: the marker stands in a billing segment of its own
 * ("Nova Lark | VIP Packages", "Box Seats - Nova Lark", "Backstage Tour (Ticket not
 * included)"), or the name is nothing but marker words ("VIP Packages"). A marker in a title
 * without such a break is not enough: "Velmar: Orchestral Suites" and "Premium Sake Night with DJ
 * Suite" are concerts. A title behind a break cannot be told from a package: "Velmar - Orchestral
 * Suites" counts as an upsell, and the collapse folds it away or flags it.
 */
export function isTicketmasterUpsellName(
	name: string,
	pattern: RegExp = TICKETMASTER_UPSELL_PATTERN,
): boolean {
	if (!matches(pattern, name)) return false;
	const segments = billingSegments(name);
	if (segments.length > 1 && segments.some((segment) => matches(pattern, segment))) return true;
	return !hasWordCharacter(name.replace(globalOf(pattern), ''));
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
// meet its standard event by venue id. The venue day where the API sends it (`localDate`;
// else the UTC day of the instant), because a show and its add-on can straddle 00:00 UTC. An
// undated event has no key and is never grouped.
function groupKey(event: TicketmasterEvent): string | undefined {
	if (event.start.dateUndetermined) return undefined;
	const day = eventLocalDay(event);
	if (day === undefined) return undefined;
	return `${day}|${(event.venue?.city ?? '').toLowerCase()}`;
}

/** What the matching reads of one event, folded once per collapse: a group of one day and
 *  city compares every upsell with every standard, so nothing is folded per pair. */
interface Folded {
	name: string;
	acts: ReadonlySet<string>;
	headliner: string | undefined;
}

function foldedOf(event: TicketmasterEvent, memo: Map<TicketmasterEvent, Folded>): Folded {
	let folded = memo.get(event);
	if (folded === undefined) {
		const acts = event.attractions.map((attraction) => foldName(attraction.name));
		folded = { name: foldName(event.name), acts: new Set(acts), headliner: acts[0] };
		memo.set(event, folded);
	}
	return folded;
}

/** Whether the folded `name` holds the folded `part` as whole words. */
function mentions(name: string, part: string): boolean {
	return wordIndexOf(name, part) !== -1;
}

// Day and city are given by the group; what is left is the artist. The upsell's own first
// attraction is not trusted (it is frequently the package itself), so the two must share ANY
// attraction, or the upsell's billed name must name the standard's first attraction as whole
// words. The name counts only when the upsell's lineup names no act (`actless`): an act called
// by an everyday word ("Live") stands in the titles of other artists' listings. A lineup entry is
// an act when it carries no marker and the upsell's own title names it; the rest are packages and
// places ("Skybox", the venue). Listings without
// any lineup on either side (a club night) have only their titles: the upsell's must hold the
// standard's.
function belongsTo(upsell: Folded, standard: Folded, actless: boolean): boolean {
	if (upsell.acts.size === 0 && standard.acts.size === 0) {
		return mentions(upsell.name, standard.name);
	}
	for (const act of upsell.acts) if (standard.acts.has(act)) return true;
	return actless && standard.headliner !== undefined && mentions(upsell.name, standard.headliner);
}

/** How well `standard` fits `upsell` among several standards it belongs to: the same venue
 *  first, then the same start time, then the longest title the upsell's name holds (an early
 *  and a late show of one act on one day). */
function fit(
	upsell: TicketmasterEvent,
	standard: TicketmasterEvent,
	memo: Map<TicketmasterEvent, Folded>,
): [number, number, number] {
	const sameVenue = upsell.venue?.id !== undefined && upsell.venue.id === standard.venue?.id;
	const sameTime =
		upsell.start.localTime !== undefined && upsell.start.localTime === standard.start.localTime;
	const title = foldedOf(standard, memo).name;
	return [
		sameVenue ? 1 : 0,
		sameTime ? 1 : 0,
		mentions(foldedOf(upsell, memo).name, title) ? title.length : 0,
	];
}

/** The standard `upsell` is folded onto, or `undefined`. */
function standardOf(
	upsell: TicketmasterEvent,
	group: readonly TicketmasterEvent[],
	memo: Map<TicketmasterEvent, Folded>,
	upsellPattern: RegExp,
): TicketmasterEvent | undefined {
	let best: TicketmasterEvent | undefined;
	let bestFit: [number, number, number] = [-1, -1, -1];
	const folded = foldedOf(upsell, memo);
	const actless = upsell.attractions.every(
		({ name }) => matches(upsellPattern, name) || !mentions(folded.name, foldName(name)),
	);
	for (const standard of group) {
		if (!belongsTo(folded, foldedOf(standard, memo), actless)) continue;
		const candidate = fit(upsell, standard, memo);
		const better = candidate.findIndex((value, index) => value !== bestFit[index]);
		if (better !== -1 && (candidate[better] ?? 0) > (bestFit[better] ?? 0)) {
			best = standard;
			bestFit = candidate;
		}
	}
	return best;
}

/** An upsell listing: a name with a marker that is billed as one (`isTicketmasterUpsellName`),
 *  or whose lineup holds a package ("Example Venue Premium") NEXT TO an act (a lineup of one act
 *  whose name happens to hold a marker word is that act's concert), or that is a pure add-on
 *  ("Lounge Access" at the lounge's own venue). */
function isUpsell(event: TicketmasterEvent, upsellPattern: RegExp, addOnPattern: RegExp): boolean {
	if (!matches(upsellPattern, event.name)) return false;
	const packagesInLineup = event.attractions.filter((attraction) =>
		matches(upsellPattern, attraction.name),
	).length;
	return (
		isTicketmasterUpsellName(event.name, upsellPattern) ||
		(packagesInLineup > 0 && packagesInLineup < event.attractions.length) ||
		isPureAddOn(event, addOnPattern)
	);
}

/** The rules of one collapse, defaults filled in. */
interface CollapseRules {
	upsellPattern: RegExp;
	addOnPattern: RegExp;
	dropOrphanAddOns: boolean;
}

/** The events of a list split into the upsells and, per day and city, the standards. */
interface Classified {
	upsells: ReadonlySet<TicketmasterEvent>;
	keys: ReadonlyMap<TicketmasterEvent, string | undefined>;
	/** Several standards can share a day and city: two artists on the same night. */
	standardsByGroup: ReadonlyMap<string, readonly TicketmasterEvent[]>;
}

function classify(events: readonly TicketmasterEvent[], rules: CollapseRules): Classified {
	const keys = new Map<TicketmasterEvent, string | undefined>();
	const upsells = new Set<TicketmasterEvent>();
	const standardsByGroup = new Map<string, TicketmasterEvent[]>();
	for (const event of events) {
		const key = groupKey(event);
		keys.set(event, key);
		if (key === undefined) continue;
		if (isUpsell(event, rules.upsellPattern, rules.addOnPattern)) {
			upsells.add(event);
			continue;
		}
		const group = standardsByGroup.get(key);
		if (group) group.push(event);
		else standardsByGroup.set(key, [event]);
	}
	return { upsells, keys, standardsByGroup };
}

/** The package an upsell listing becomes on its standard event. */
function packageOf(event: TicketmasterEvent, upsellPattern: RegExp): TicketmasterEventPackage {
	return {
		id: event.id,
		label: ticketmasterPackageLabel(event.name, upsellPattern),
		name: event.name,
		...(event.url === undefined ? {} : { url: event.url }),
		...(event.priceRanges === undefined ? {} : { priceRanges: event.priceRanges }),
	};
}

/** `event` with `gained` added to its packages, each package once. */
function withGained(
	event: TicketmasterEvent,
	gained: readonly TicketmasterEventPackage[],
): TicketmasterEvent {
	const merged = [...(event.packages ?? [])];
	for (const entry of gained) if (!merged.some((existing) => existing.id === entry.id)) merged.push(entry);
	return { ...event, packages: merged };
}

/**
 * Folds upsell listings onto the standard event of the same show (same venue day, same city,
 * same artist) as `packages`. A listing is an upsell when its name carries the marker and
 * either BILLS it (`isTicketmasterUpsellName`: in a segment of its own, or nothing but marker
 * words), or its lineup holds a package next to an act, or it is a pure add-on; a marker word in
 * a title without a break ("Velmar: Orchestral Suites") makes no upsell. Names are all it reads: a
 * concert worded like a package ("Nova Lark - The Platinum Tour"), or one of an act whose own name
 * holds a marker word next to a support act, is taken for one; an own `upsellPattern` is the
 * remedy, or no collapse. Of several standards of the show the one at the same venue, then at the
 * same start time, then with the title the listing names wins.
 *
 * - An upsell without a standard sibling SURVIVES, flagged `isPackageListing`: usually the
 *   standard sale sold out and was delisted, and this is the only listing left of a real show.
 * - Unless it is a pure add-on (`addOnPattern`, tested on the event name and the venue name,
 *   or the address line of a venue without a name): a
 *   sold-out show's lounge or parking listing would otherwise pose as a tour date. A real act
 *   whose name matches that pattern is dropped too when it stands alone;
 *   `dropOrphanAddOns: false` or an own pattern is the remedy.
 * - An upsell is never folded onto a different artist playing the same city that day, except when
 *   its lineup names no act and its title holds that artist's name as whole words.
 *
 * Returns a new array; changed events are shallow copies, the inputs are not mutated. An
 * unknown option field is a `TypeError`.
 */
export function collapseTicketmasterUpsells(
	events: readonly TicketmasterEvent[],
	options?: TicketmasterCollapseUpsellOptions,
): TicketmasterEvent[] {
	return collapseUpsells(
		events,
		optionalObject(argumentFailure, 'options', options, COLLAPSE_UPSELL_FIELDS),
	);
}

/** `collapseTicketmasterUpsells` for options the client checked once, when it was created. */
export function collapseUpsells(
	events: readonly TicketmasterEvent[],
	options: TicketmasterCollapseUpsellOptions | undefined,
): TicketmasterEvent[] {
	const rules: CollapseRules = {
		upsellPattern: options?.upsellPattern ?? TICKETMASTER_UPSELL_PATTERN,
		addOnPattern: options?.addOnPattern ?? TICKETMASTER_ADDON_PATTERN,
		dropOrphanAddOns: options?.dropOrphanAddOns !== false,
	};
	const { upsells, keys, standardsByGroup } = classify(events, rules);
	const folded = new Map<TicketmasterEvent, Folded>();
	const packagesByStandard = new Map<TicketmasterEvent, TicketmasterEventPackage[]>();
	const survivors: TicketmasterEvent[] = [];
	for (const event of events) {
		if (!upsells.has(event)) {
			survivors.push(event);
			continue;
		}
		const group = standardsByGroup.get(keys.get(event) ?? '') ?? [];
		const standard = standardOf(event, group, folded, rules.upsellPattern);
		if (standard === undefined) {
			if (rules.dropOrphanAddOns && isPureAddOn(event, rules.addOnPattern)) continue;
			survivors.push(event.isPackageListing === true ? event : { ...event, isPackageListing: true });
			continue;
		}
		const packages = packagesByStandard.get(standard) ?? [];
		if (!packages.some((existing) => existing.id === event.id)) {
			packages.push(packageOf(event, rules.upsellPattern));
		}
		packagesByStandard.set(standard, packages);
	}
	return survivors.map((event) => {
		const gained = packagesByStandard.get(event);
		return gained === undefined ? event : withGained(event, gained);
	});
}
