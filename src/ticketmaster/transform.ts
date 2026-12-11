import { pickTicketmasterImage } from './images';
import type {
	TicketmasterAttraction,
	TicketmasterClassification,
	TicketmasterEvent,
	TicketmasterEventAttraction,
	TicketmasterEventStart,
	TicketmasterEventStatus,
	TicketmasterEventVenue,
	TicketmasterImage,
	TicketmasterImageSelection,
	TicketmasterPriceRange,
	TicketmasterVenue,
} from './model';
import type {
	TicketmasterRawAttraction,
	TicketmasterRawClassification,
	TicketmasterRawEvent,
	TicketmasterRawExternalLinks,
	TicketmasterRawImage,
	TicketmasterRawVenue,
} from './raw';

export interface TicketmasterTransformOptions {
	/** Which images the result keeps. Default 'all'. */
	images?: TicketmasterImageSelection;
}

const STATUSES: ReadonlySet<string> = new Set(['onsale', 'offsale', 'canceled', 'postponed', 'rescheduled']);

/** Localised sales words a venue URL slug ends in. */
const SLUG_SALES_WORD =
	/-(tickets|billetter|billetten|biljetter|biglietti|entradas|billets|liput|bilety|vstupenky|jegyek)$/;

function text(value: unknown): string | undefined {
	return typeof value === 'string' && value !== '' ? value : undefined;
}

function finite(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A web address the result may carry: `http:` or `https:` only. Provider text is
 *  untrusted, and a `javascript:` or `data:` URL handed on as a link is a script a caller
 *  renders. */
function webUrl(value: unknown): string | undefined {
	const url = text(value);
	return url !== undefined && /^https?:\/\/\S/i.test(url) ? url : undefined;
}

/** A coordinate the whole of `value` spells (`'52.5'`, `13.4`), inside `-limit..limit`;
 *  anything else (`'999abc'`, `''`, 95 for a latitude) is no coordinate. */
function coordinate(value: unknown, limit: number): number | undefined {
	if (typeof value === 'string' && value.trim() === '') return undefined;
	if (typeof value !== 'string' && typeof value !== 'number') return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) && Math.abs(parsed) <= limit ? parsed : undefined;
}

function list<T>(value: T[] | undefined): T[] {
	return Array.isArray(value) ? value : [];
}

/** Removes the keys holding `undefined`, so a stored result carries only what the API sent. */
function compact<T extends object>(value: T): T {
	for (const key of Object.keys(value) as (keyof T)[]) {
		if (value[key] === undefined) delete value[key];
	}
	return value;
}

/** The API writes the literal name "Undefined" where it has no genre. */
function knownName(name: unknown): string | undefined {
	const value = text(name);
	return value === undefined || value === 'Undefined' ? undefined : value;
}

function primaryOf(
	classifications: TicketmasterRawClassification[] | undefined,
): TicketmasterRawClassification | undefined {
	const all = list(classifications);
	return all.find((entry) => entry?.primary === true) ?? all[0];
}

/** Genre and sub-genre of the classification flagged `primary`, else of the first one. */
function classificationGenres(classifications: TicketmasterRawClassification[] | undefined): {
	genre?: string;
	subGenre?: string;
} {
	const primary = primaryOf(classifications);
	return compact({ genre: knownName(primary?.genre?.name), subGenre: knownName(primary?.subGenre?.name) });
}

function toClassification(
	classifications: TicketmasterRawClassification[] | undefined,
): TicketmasterClassification | undefined {
	const primary = primaryOf(classifications);
	const result: TicketmasterClassification = compact({
		segment: knownName(primary?.segment?.name),
		...classificationGenres(classifications),
	});
	return Object.keys(result).length === 0 ? undefined : result;
}

/**
 * A venue name recovered from its URL (`…/venue/<slug>/…`): the slug without its trailing
 * sales word, title-cased. Events that cross ticketing systems can come back with a nameless
 * venue; the slug beats showing a street address as the name. Diacritics are lost in a slug.
 */
function venueNameFromUrl(url: string | undefined): string | undefined {
	const slug = url?.match(/\/venue\/([^/?#]+)/)?.[1];
	if (slug === undefined) return undefined;
	const words = slug.replace(SLUG_SALES_WORD, '').split('-').filter(Boolean);
	if (words.length === 0) return undefined;
	return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

/** A MusicBrainz id: a UUID in its 8-4-4-4-12 form, nothing around it. */
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The same form inside a URL, not part of a longer hex run. */
const MBID_IN_TEXT =
	/(?:^|[^0-9a-f-])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f-])/i;

/**
 * MusicBrainz artist ids of an attraction, lower-case: the `id` of each
 * `externalLinks.musicbrainz` entry and the first UUID in its `url`, each only when it is a
 * well-formed UUID (anything else is no id, not an error). The link is not a documented
 * guarantee and most attractions have none.
 */
function mbidsOf(links: TicketmasterRawExternalLinks | undefined): string[] {
	const ids = new Set<string>();
	for (const link of list(links?.musicbrainz)) {
		const id = text(link?.id)?.trim();
		if (id !== undefined && MBID.test(id)) ids.add(id.toLowerCase());
		const inUrl = text(link?.url)?.match(MBID_IN_TEXT)?.[1];
		if (inUrl !== undefined) ids.add(inUrl.toLowerCase());
	}
	return [...ids];
}

function toImage(raw: TicketmasterRawImage, url: string): TicketmasterImage {
	return compact({
		url,
		width: finite(raw.width),
		height: finite(raw.height),
		ratio: text(raw.ratio),
		fallback: typeof raw.fallback === 'boolean' ? raw.fallback : undefined,
		attribution: text(raw.attribution),
	});
}

function toImages(
	raw: TicketmasterRawImage[] | undefined,
	selection: TicketmasterImageSelection = 'all',
): TicketmasterImage[] {
	if (selection === 'none') return [];
	const all: TicketmasterImage[] = [];
	for (const image of list(raw)) {
		const url = webUrl(image?.url);
		if (url !== undefined) all.push(toImage(image, url));
	}
	if (selection === 'all') return all;
	const picked: TicketmasterImage[] = [];
	for (const options of selection) {
		const image = pickTicketmasterImage(all, options);
		if (image !== undefined && !picked.some((existing) => existing.url === image.url)) picked.push(image);
	}
	return picked;
}

// Absent stays absent: the street address is never promoted to a name and no placeholder
// string is written.
function toEventVenue(raw: TicketmasterRawVenue): TicketmasterEventVenue {
	const name = text(raw.name);
	const url = webUrl(raw.url);
	const derived = name === undefined ? venueNameFromUrl(url) : undefined;
	return compact({
		id: text(raw.id),
		name: name ?? derived,
		nameDerivedFromUrl: derived === undefined ? undefined : true,
		city: text(raw.city?.name),
		stateCode: text(raw.state?.stateCode),
		country: text(raw.country?.name),
		countryCode: text(raw.country?.countryCode),
		addressLine1: text(raw.address?.line1),
		postalCode: text(raw.postalCode),
		latitude: coordinate(raw.location?.latitude, 90),
		longitude: coordinate(raw.location?.longitude, 180),
		timezone: text(raw.timezone),
		url,
	});
}

export function toTicketmasterVenue(
	raw: TicketmasterRawVenue,
	options?: TicketmasterTransformOptions,
): TicketmasterVenue {
	return compact({
		...toEventVenue(raw),
		// The type says string; a record without one comes out with '' (off contract), as an
		// event does.
		id: text(raw.id) ?? '',
		images: toImages(raw.images, options?.images),
		upcomingEventsTotal: finite(raw.upcomingEvents?._total),
	});
}

export function toTicketmasterAttraction(
	raw: TicketmasterRawAttraction,
	options?: TicketmasterTransformOptions,
): TicketmasterAttraction {
	const externalLinks: Record<string, string[]> = {};
	const rawLinks: unknown = raw.externalLinks;
	if (typeof rawLinks === 'object' && rawLinks !== null && !Array.isArray(rawLinks)) {
		for (const [kind, links] of Object.entries(rawLinks as TicketmasterRawExternalLinks)) {
			const urls = list(links)
				.map((link) => webUrl(link?.url))
				.filter((url): url is string => url !== undefined);
			// Defined, not assigned: a provider key `__proto__` must stay a key like any other
			// and never become the object's prototype.
			if (urls.length > 0) {
				Object.defineProperty(externalLinks, kind, {
					value: urls,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
	}
	return compact({
		id: text(raw.id) ?? '',
		name: text(raw.name) ?? '',
		url: webUrl(raw.url),
		classification: toClassification(raw.classifications),
		images: toImages(raw.images, options?.images),
		mbids: mbidsOf(raw.externalLinks),
		externalLinks: Object.keys(externalLinks).length === 0 ? undefined : externalLinks,
		upcomingEventsTotal: finite(raw.upcomingEvents?._total),
	});
}

function toStart(raw: NonNullable<TicketmasterRawEvent['dates']>['start']): TicketmasterEventStart {
	const flags = {
		dateTBA: raw?.dateTBA === true,
		dateTBD: raw?.dateTBD === true,
		timeTBA: raw?.timeTBA === true,
		noSpecificTime: raw?.noSpecificTime === true,
	};
	const dateTime = text(raw?.dateTime);
	const localDate = text(raw?.localDate);
	// No date is fabricated: an event without a day stays without one.
	const dateUndetermined =
		flags.dateTBA || flags.dateTBD || (dateTime === undefined && localDate === undefined);
	const dateOnly =
		!dateUndetermined &&
		(flags.timeTBA || flags.noSpecificTime || (localDate !== undefined && dateTime === undefined));
	// The instant, the venue day and the venue wall time are three facts and stay three fields.
	return compact({
		dateTime,
		localDate,
		localTime: text(raw?.localTime),
		dateUndetermined,
		dateOnly,
		flags,
	});
}

function toLineup(raw: TicketmasterRawAttraction[] | undefined): TicketmasterEventAttraction[] {
	const lineup: TicketmasterEventAttraction[] = [];
	for (const attraction of list(raw)) {
		const name = text(attraction?.name);
		if (name === undefined) continue;
		lineup.push(
			compact({
				id: text(attraction.id),
				name,
				...classificationGenres(attraction.classifications),
				url: webUrl(attraction.url),
			}),
		);
	}
	return lineup;
}

function toPriceRanges(raw: TicketmasterRawEvent['priceRanges']): TicketmasterPriceRange[] | undefined {
	const ranges: TicketmasterPriceRange[] = [];
	for (const range of list(raw)) {
		const currency = text(range?.currency);
		const min = finite(range?.min);
		const max = finite(range?.max);
		if (currency === undefined || min === undefined || max === undefined) continue;
		ranges.push(compact({ type: text(range.type), currency, min, max }));
	}
	return ranges.length === 0 ? undefined : ranges;
}

function toSales(raw: TicketmasterRawEvent['sales']): TicketmasterEvent['sales'] {
	const presales = list(raw?.presales)
		.map((presale) =>
			compact({
				name: text(presale?.name),
				start: text(presale?.startDateTime),
				end: text(presale?.endDateTime),
			}),
		)
		.filter((presale) => presale.start !== undefined || presale.end !== undefined);
	const sales = compact({
		publicStart: text(raw?.public?.startDateTime),
		publicEnd: text(raw?.public?.endDateTime),
		presales: presales.length === 0 ? undefined : presales,
	});
	return Object.keys(sales).length === 0 ? undefined : sales;
}

/**
 * One event in the neutral model. Never throws on a malformed record: an event without
 * `dates` comes out undated instead of costing its whole page.
 */
export function toTicketmasterEvent(
	raw: TicketmasterRawEvent,
	options?: TicketmasterTransformOptions,
): TicketmasterEvent {
	const rawVenue = list(raw._embedded?.venues)[0];
	const venue = rawVenue === undefined || rawVenue === null ? undefined : toEventVenue(rawVenue);

	// The API spells it `canceled`; the British spelling is accepted on the way in.
	const code = text(raw.dates?.status?.code);
	const normalised = code === 'cancelled' ? 'canceled' : code;
	const isKnownStatus = normalised !== undefined && STATUSES.has(normalised);

	const end = compact({
		dateTime: text(raw.dates?.end?.dateTime),
		localDate: text(raw.dates?.end?.localDate),
		localTime: text(raw.dates?.end?.localTime),
	});
	const doors = compact({
		dateTime: text(raw.doorsTimes?.dateTime),
		localTime: text(raw.doorsTimes?.localTime),
	});

	return compact({
		id: text(raw.id) ?? '',
		name: text(raw.name) ?? '',
		url: webUrl(raw.url),
		start: toStart(raw.dates?.start),
		end: Object.keys(end).length === 0 ? undefined : end,
		timezone: text(raw.dates?.timezone) ?? venue?.timezone,
		spanMultipleDays: raw.dates?.spanMultipleDays === true ? true : undefined,
		status: isKnownStatus ? (normalised as TicketmasterEventStatus) : undefined,
		statusRaw: isKnownStatus ? undefined : code,
		attractions: toLineup(raw._embedded?.attractions),
		venue,
		classification: toClassification(raw.classifications),
		images: toImages(raw.images, options?.images),
		priceRanges: toPriceRanges(raw.priceRanges),
		sales: toSales(raw.sales),
		doors: Object.keys(doors).length === 0 ? undefined : doors,
		description: text(raw.description),
		info: text(raw.info),
		pleaseNote: text(raw.pleaseNote),
		seatmapUrl: webUrl(raw.seatmap?.staticUrl),
		ticketLimit: text(raw.ticketLimit?.info),
		ageRestricted: raw.ageRestrictions?.legalAgeEnforced === true ? true : undefined,
		allInclusivePricing: raw.ticketing?.allInclusivePricing?.enabled === true ? true : undefined,
		promoter: text(raw.promoter?.name) ?? text(list(raw.promoters)[0]?.name),
	});
}

/** A page of events. Records that are not objects are skipped; with `includeUndated: false`
 *  so are the events without a date. */
export function toTicketmasterEvents(
	raw: readonly TicketmasterRawEvent[],
	options?: TicketmasterTransformOptions & { includeUndated?: boolean },
): TicketmasterEvent[] {
	const events: TicketmasterEvent[] = [];
	for (const record of raw) {
		if (record === null || typeof record !== 'object') continue;
		const event = toTicketmasterEvent(record, options);
		if (options?.includeUndated === false && event.start.dateUndetermined) continue;
		events.push(event);
	}
	return events;
}
