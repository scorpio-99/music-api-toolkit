// The neutral model and the option types of the client. Everything here is plain data:
// JSON-serialisable, no class instances, no provider resource shapes. Results are read-only:
// every object a read answers with is shared with the cache and the client's own memory, and
// is frozen.

import type { QueueTicket, RequestPriority } from '../core/internal';

/** A read's own bounds on re-sends, each at most the client's `retry` figure of the same
 *  name: a call can ask for fewer sends or shorter waits, never for more. */
export interface TicketmasterRetryOverride {
	/** Sends of the request when it ends in a 5xx, a timeout or a network failure, the first
	 *  included. A whole number >= 1; 1 never re-sends. */
	attempts?: number | undefined;
	/** Sends of the request when it is answered with a per-second or unclassified 429, the
	 *  first included. A whole number >= 1; 1 surfaces the first 429. */
	throttleAttempts?: number | undefined;
	/** The longest wait before a re-send, in ms. A number >= 0. */
	maxDelayMs?: number | undefined;
}

export interface TicketmasterReadOptions {
	/** Go to the network. The stored copy is replaced only on success; a failure SURFACES and is
	 *  not answered from a stored copy (a read without `refresh` may be), unless the client was
	 *  created with `staleOnError: 'reads-and-refresh'`. Default false. */
	refresh?: boolean | undefined;
	/** Bounds on the re-sends of THIS read's requests, for a read a person is waiting on: with
	 *  the client's defaults a request that keeps being throttled is given up after its fourth
	 *  send, about 14 seconds in (pauses of 2, 4 and 8 s), and `{ attempts: 1,
	 *  throttleAttempts: 1 }` fails at the first refusal instead. A lower `maxDelayMs` also
	 *  refuses the read at once while the client's shared pause has more than that left. Each
	 *  field is capped by the client's `retry` (a larger value changes nothing); a field left
	 *  out keeps the client's. A value that is not a whole number >= 1 (a number >= 0 for
	 *  `maxDelayMs`) rejects with `RangeError`, an unknown field with `TypeError`. Not part of
	 *  the cache key: a read that is answered from the cache, or joins a request already in
	 *  flight, is not affected. Default: the client's `retry`. */
	retry?: TicketmasterRetryOverride | undefined;
	/** Queue lane. Default 'normal'. A waiting request is served before every waiting request
	 *  of a lower lane: 'high' for what a person is looking at, 'low' for work nobody is waiting
	 *  on. Anything else is a `TypeError`. */
	priority?: RequestPriority | undefined;
	/** The call this read belongs to, from `createQueueTicket`: within a lane, requests are
	 *  served call by call, so a call that sends several requests (a page walk, the chunks of
	 *  an id list, the resolve and then the events of an artist) keeps its place instead of
	 *  going to the back behind every call made after it. Every read takes a ticket of its own
	 *  when none is given; pass one to make several reads one call. Anything else is a
	 *  `TypeError`. Not part of the cache key. */
	ticket?: QueueTicket | undefined;
	/** The longest each request of this read may wait for its turn before it is sent, in ms;
	 *  see the client's `maxQueueMs`, which it replaces for this read. A positive number or
	 *  `false`; anything else is a `RangeError`. Default: the client's. */
	maxQueueMs?: number | false | undefined;
}

export type TicketmasterDistanceUnit = 'km' | 'miles';

/** A point and a radius around it. */
export interface TicketmasterGeoCircle {
	/** -90..90; outside it a `RangeError`. Rounded to the client's `coordinateDecimals` before
	 *  it is sent. */
	latitude: number;
	/** -180..180; outside it a `RangeError`. Rounded like `latitude`. */
	longitude: number;
	/** Above 0 (`RangeError` otherwise); rounded to a whole number >= 1 before sending. */
	radius: number;
	/** Default 'km'. */
	unit?: TicketmasterDistanceUnit | undefined;
}

export type TicketmasterEventSort =
	| 'date,asc'
	| 'date,desc'
	| 'relevance,desc'
	| 'relevance,asc'
	| 'name,asc'
	| 'name,desc'
	| 'name,date,asc'
	| 'name,date,desc'
	| 'date,name,asc'
	| 'date,name,desc'
	| 'distance,asc'
	| 'distance,date,asc'
	| 'onSaleStartDate,asc'
	| 'venueName,asc'
	| 'venueName,desc'
	| 'random';

export interface TicketmasterEventQuery {
	/** Free text, matched by the API against event names, venues and descriptions; trimmed, a
	 *  blank one is no filter. A query with a keyword is kept in instance memory only, never in
	 *  the cache. */
	keyword?: string | undefined;
	/** One attraction id or several (sent comma-separated, de-duplicated and sorted); an empty
	 *  list is a `TypeError`. */
	attractionId?: string | readonly string[] | undefined;
	/** One venue id or several, as `attractionId`. */
	venueId?: string | readonly string[] | undefined;
	/** Events within a radius of a point. The point is rounded to the client's
	 *  `coordinateDecimals` in the request and in the cache key alike. */
	near?: TicketmasterGeoCircle | undefined;
	/** ISO 3166-1 alpha-2; trimmed and upper-cased. */
	countryCode?: string | undefined;
	/** Date or epoch ms; sent as `YYYY-MM-DDTHH:mm:ssZ` (UTC, whole seconds; assumed: the API
	 *  refuses fractional seconds). Anything that is no valid date is a `RangeError`. */
	startDateTime?: Date | number | undefined;
	/** The latest start, in the same form as `startDateTime`. */
	endDateTime?: Date | number | undefined;
	/** Shorthand for `startDateTime = now`, so the page budget is spent on upcoming events.
	 *  Ignored when `startDateTime` is given. */
	upcomingOnly?: boolean | undefined;
	/** The API's order. Default: the API's own (relevance). `listEvents` re-sorts a
	 *  `'date,asc'` answer with `compareTicketmasterEventsByStart`; every other order stays the
	 *  API's. */
	sort?: TicketmasterEventSort | undefined;
	/** Events per page, a whole number from 1 to 200 (`RangeError` otherwise). Default 100 for
	 *  `searchEvents`, the largest page for the list reads. */
	size?: number | undefined;
	/** Zero-based; `(page + 1) * size` must be <= 1000. Read by `searchEvents` only: the list
	 *  methods always drain from page 0. */
	page?: number | undefined;
	/** Overrides the client's segment pin for this call; `null` removes it. */
	segmentId?: string | null | undefined;
	/** Documented parameters this type does not model (`classificationName`, `dmaId`, …); part
	 *  of the cache key. A name the client sets itself (`apikey`, `size`, `page`, `locale`,
	 *  `segmentId`, `sort`, `keyword`, the id, geo, country and date filters) is refused with a
	 *  `TypeError`: through here it would bypass the deep-paging cap or replace the key. */
	extra?: Readonly<Record<string, string>> | undefined;
}

/** How upsell listings are recognised (`collapseTicketmasterUpsells`). An unknown field is a
 *  `TypeError` (a `ConfigError` in the client's configuration). */
export interface TicketmasterCollapseUpsellOptions {
	/** Replaces `TICKETMASTER_UPSELL_PATTERN`. */
	upsellPattern?: RegExp | undefined;
	/** Replaces `TICKETMASTER_ADDON_PATTERN`. */
	addOnPattern?: RegExp | undefined;
	/** Drop add-on listings that have no standard sibling. Default true. */
	dropOrphanAddOns?: boolean | undefined;
}

export interface TicketmasterListOptions extends TicketmasterReadOptions {
	/** Stop after this many items. A whole number of at least 1; anything else is a
	 *  `RangeError`. Whole pages are read, so a list can exceed it by less than one page (the
	 *  keyword fallback of `getEventsForArtist` cuts exactly). Default: drain to the
	 *  deep-paging cap. */
	maxItems?: number | undefined;
	/** Default: the client's `collapseUpsells`. */
	collapseUpsells?: boolean | TicketmasterCollapseUpsellOptions | undefined;
	/** Keep events that have no date yet (they come last). Default true. */
	includeUndated?: boolean | undefined;
}

export interface TicketmasterAttractionEventsOptions extends TicketmasterListOptions {
	/** Only events within this circle. */
	near?: TicketmasterGeoCircle | undefined;
	/** Only events in this country, ISO 3166-1 alpha-2. */
	countryCode?: string | undefined;
	/** Default true. */
	upcomingOnly?: boolean | undefined;
}

export interface TicketmasterNearEventsOptions extends TicketmasterListOptions {
	/** Default 'relevance,desc'. With a geo point that order is proximity-tiered: a large
	 *  radius mostly returns the centre. */
	sort?: TicketmasterEventSort | undefined;
	/** Default 100: one request. */
	maxItems?: number | undefined;
	/** Default false. */
	upcomingOnly?: boolean | undefined;
}

export interface TicketmasterVenueEventsOptions extends TicketmasterListOptions {
	/** Default 'date,asc'. */
	sort?: TicketmasterEventSort | undefined;
	/** Default false. */
	upcomingOnly?: boolean | undefined;
}

export interface TicketmasterAttractionSearchOptions extends TicketmasterReadOptions {
	/** A whole number from 1 to 200 (`RangeError` otherwise). Default 20. */
	size?: number | undefined;
	/** Zero-based page number; `(page + 1) * size` must be <= 1000. Default 0. */
	page?: number | undefined;
	/** Overrides the client's segment pin for this search; `null` removes it. */
	segmentId?: string | null | undefined;
}

export interface TicketmasterVenueSearchOptions extends TicketmasterReadOptions {
	/** A whole number from 1 to 200 (`RangeError` otherwise). Default 20. */
	size?: number | undefined;
	/** Zero-based page number; `(page + 1) * size` must be <= 1000. Default 0. */
	page?: number | undefined;
	/** Biases keyword ranking toward one market: without it a generic word ("arena") surfaces
	 *  North American venues first. ISO 3166-1 alpha-2. */
	countryCode?: string | undefined;
	/** The API's order. Default: the API's own for `searchVenues`, 'relevance,desc' for
	 *  `searchVenuesNear`. */
	sort?: 'relevance,desc' | 'name,asc' | 'name,desc' | 'distance,asc' | undefined;
}

/** The artist a match or an event list is asked for. */
export interface TicketmasterArtistRef {
	name: string;
	/** MusicBrainz artist id (UUID). Enables the identity match. `null`: none known (as the
	 *  identity bridge answers it). */
	mbid?: string | null | undefined;
	/** Genres of THIS artist when the caller already has them; skips `getArtistGenres`. */
	genres?: readonly string[] | undefined;
	/** A known attraction id: skips the resolve entirely. */
	attractionId?: string | undefined;
	/** Opaque ids handed through to `getArtistGenres` (a catalog id, say); never read here. */
	ids?: Readonly<Record<string, string>> | undefined;
}

/** `upcomingOnly` and `maxItems` hold on the keyword fallback as well: it asks for upcoming
 *  events only (default true) and returns at most `maxItems` of them. `refresh` re-reads the
 *  events, never the attraction candidates of the resolve step, which stays a plain read. */
export interface TicketmasterArtistEventsOptions extends TicketmasterAttractionEventsOptions {
	/** Run the keyword search when no attraction resolves. Default true. */
	keywordFallback?: boolean | undefined;
}

/** The API's `page` object, or one built from what was read where the API sent none. */
export interface TicketmasterPageInfo {
	/** The page size the answer was asked with. */
	readonly size: number;
	/** The zero-based number of this page. */
	readonly number: number;
	/** Matches of the query over every page, as the API counted them (before the upsell
	 *  collapse). */
	readonly totalElements: number;
	/** Pages of `size` the matches fill; the deep-paging cap can make the later ones
	 *  unreachable. */
	readonly totalPages: number;
}

/** ONE page of a search. */
export interface TicketmasterPage<T> {
	readonly items: readonly T[];
	readonly page: TicketmasterPageInfo;
}

export interface TicketmasterEventList {
	readonly events: readonly TicketmasterEvent[];
	/** `page.totalElements` of the first response (before the collapse and the de-duplication),
	 *  when the API reported it. */
	readonly total?: number;
	/** True when the deep-paging cap or `maxItems` stopped the read before the last page: "the
	 *  list ends here" and "the read stopped here" are different facts. */
	readonly truncated: boolean;
}

/** The answer of `countEventsByVenue`. */
export interface TicketmasterVenueEventCounts {
	/** Upcoming events per asked venue id, after the upsell collapse; 0 for a venue without
	 *  any. */
	readonly counts: Readonly<Record<string, number>>;
	/** True when the deep-paging cap stopped the read of at least one group of venues: the
	 *  tallies are lower bounds, not the totals. */
	readonly truncated: boolean;
}

export type TicketmasterEventStatus = 'onsale' | 'offsale' | 'canceled' | 'postponed' | 'rescheduled';

export interface TicketmasterEventStart {
	/** UTC instant (ISO 8601). Present only when the API has a start time. */
	readonly dateTime?: string;
	/** The VENUE's calendar day, `YYYY-MM-DD`. Every calendar-day decision reads this first:
	 *  the day of `dateTime` on another clock can be a different one. */
	readonly localDate?: string;
	/** Venue-local wall time, `HH:mm:ss`. */
	readonly localTime?: string;
	/** No day yet: the API flags `dateTBA` or `dateTBD`, or sends neither `dateTime` nor
	 *  `localDate`. */
	readonly dateUndetermined: boolean;
	/** A day but no time: the API flags `timeTBA` or `noSpecificTime`, or sends `localDate`
	 *  without `dateTime`. */
	readonly dateOnly: boolean;
	/** The API's flags, unmerged. An event flagged `dateTBD` can still carry a placeholder
	 *  `localDate`. */
	readonly flags: {
		readonly dateTBA: boolean;
		readonly dateTBD: boolean;
		readonly timeTBA: boolean;
		readonly noSpecificTime: boolean;
	};
}

export interface TicketmasterImage {
	readonly url: string;
	/** In pixels. */
	readonly width?: number;
	/** In pixels. */
	readonly height?: number;
	/** API form: '16_9', '3_2', '4_3'. */
	readonly ratio?: string;
	/** True for the API's generic placeholder artwork. */
	readonly fallback?: boolean;
	/** Credit line when the API supplies one, as sent. */
	readonly attribution?: string;
}

export interface TicketmasterClassification {
	readonly segment?: string;
	readonly genre?: string;
	readonly subGenre?: string;
}

/** A price band as the API publishes it; only a band with a currency, a minimum and a
 *  maximum is kept. */
export interface TicketmasterPriceRange {
	/** The API's kind of band ('standard', 'standard including fees', …), verbatim. */
	readonly type?: string;
	/** Currency code as the API writes it (ISO 4217: 'EUR', 'USD'). */
	readonly currency: string;
	/** Lowest price of the band, in units of `currency` (not cents). */
	readonly min: number;
	/** Highest price of the band, in units of `currency`. */
	readonly max: number;
}

export interface TicketmasterEventAttraction {
	readonly id?: string;
	readonly name: string;
	readonly genre?: string;
	readonly subGenre?: string;
	readonly url?: string;
}

export interface TicketmasterEventVenue {
	readonly id?: string;
	readonly name?: string;
	/** True when `name` was recovered from the venue URL slug (diacritics are lost there). */
	readonly nameDerivedFromUrl?: boolean;
	readonly city?: string;
	readonly stateCode?: string;
	readonly country?: string;
	readonly countryCode?: string;
	readonly addressLine1?: string;
	readonly postalCode?: string;
	readonly latitude?: number;
	readonly longitude?: number;
	/** IANA zone. */
	readonly timezone?: string;
	readonly url?: string;
}

export interface TicketmasterEventPackage {
	/** The upsell listing's own event id. */
	readonly id: string;
	/** Short label: 'Box Seat', 'VIP Packages'. */
	readonly label: string;
	/** The listing's full billed name. */
	readonly name: string;
	readonly url?: string;
	readonly priceRanges?: readonly TicketmasterPriceRange[];
}

export interface TicketmasterEvent {
	readonly id: string;
	readonly name: string;
	/** The Ticketmaster event page. Always carried through; link to it for purchase. */
	readonly url?: string;
	readonly start: TicketmasterEventStart;
	/** As `start`: an instant in UTC, the venue's day and wall time. */
	readonly end?: { readonly dateTime?: string; readonly localDate?: string; readonly localTime?: string };
	/** IANA zone of the event (`dates.timezone`, else the venue's). */
	readonly timezone?: string;
	readonly spanMultipleDays?: boolean;
	readonly status?: TicketmasterEventStatus;
	/** The API's status code verbatim when it is not a `TicketmasterEventStatus`. */
	readonly statusRaw?: string;
	/** Billing order as published. The API has no headliner/support role. */
	readonly attractions: readonly TicketmasterEventAttraction[];
	/** The first embedded venue. */
	readonly venue?: TicketmasterEventVenue;
	readonly classification?: TicketmasterClassification;
	readonly images: readonly TicketmasterImage[];
	readonly priceRanges?: readonly TicketmasterPriceRange[];
	readonly sales?: {
		/** Start of the public sale: an instant, ISO 8601 as the API writes it
		 *  (`2027-03-05T09:00:00Z`). */
		readonly publicStart?: string;
		/** End of the public sale, in the same form. */
		readonly publicEnd?: string;
		/** The presales, each with its name and its window in the same form. */
		readonly presales?: readonly {
			readonly name?: string;
			readonly start?: string;
			readonly end?: string;
		}[];
	};
	readonly doors?: {
		/** When the doors open: an instant, ISO 8601 as the API writes it. */
		readonly dateTime?: string;
		/** The same as venue-local wall time, `HH:mm:ss`. */
		readonly localTime?: string;
	};
	readonly description?: string;
	readonly info?: string;
	readonly pleaseNote?: string;
	readonly seatmapUrl?: string;
	readonly ticketLimit?: string;
	readonly ageRestricted?: boolean;
	readonly allInclusivePricing?: boolean;
	readonly promoter?: string;
	/** Upsell listings folded onto this (standard) event. Only a list answer can build these:
	 *  the single-event endpoint knows nothing about sibling listings. */
	readonly packages?: readonly TicketmasterEventPackage[];
	/** This event reads as an upsell listing and has no standard sibling in its list. A concert
	 *  worded like a package is flagged too (see `isTicketmasterUpsellName`). */
	readonly isPackageListing?: boolean;
}

export interface TicketmasterAttraction {
	readonly id: string;
	readonly name: string;
	readonly url?: string;
	readonly classification?: TicketmasterClassification;
	readonly images: readonly TicketmasterImage[];
	/** MusicBrainz artist ids read from `externalLinks.musicbrainz`, lower-case. */
	readonly mbids: readonly string[];
	/** Other external links, the URLs per kind (homepage, wiki, …). */
	readonly externalLinks?: Readonly<Record<string, readonly string[]>>;
	/** `upcomingEvents._total`: every source system and every segment. A ranking hint, not a
	 *  count of music events. */
	readonly upcomingEventsTotal?: number;
}

export interface TicketmasterVenue extends TicketmasterEventVenue {
	readonly id: string;
	readonly images: readonly TicketmasterImage[];
	/** Same caveat as `TicketmasterAttraction.upcomingEventsTotal`; `countEventsByVenue` gives
	 *  the number an event query would return. */
	readonly upcomingEventsTotal?: number;
}

export interface TicketmasterAttractionMatch {
	readonly attraction: TicketmasterAttraction;
	readonly matchedBy: 'musicbrainz' | 'exact-name' | 'name-prefix' | 'name-contains';
}

export interface TicketmasterArtistEvents {
	/** `null` when the keyword fallback (or nothing) answered. */
	readonly match: TicketmasterAttractionMatch | null;
	readonly source: 'known-id' | 'attraction' | 'keyword' | 'none';
	readonly events: readonly TicketmasterEvent[];
	/** As on `TicketmasterEventList`. For source 'keyword': the search had more hits than the
	 *  one page that was read, or `maxItems` cut the list. */
	readonly truncated: boolean;
}

export interface TicketmasterQuotaSnapshot {
	/** `Rate-Limit` */
	readonly limit: number;
	/** `Rate-Limit-Available` */
	readonly available: number;
	/** `Rate-Limit-Over` */
	readonly over?: number;
	/** `Rate-Limit-Reset`, epoch ms (assumed: the header carries epoch ms); 0 when absent. */
	readonly resetAtMs: number;
	/** Clock reading when the response arrived, epoch ms. */
	readonly observedAtMs: number;
}

export interface TicketmasterRateLimitEvent {
	readonly kind: 'spike' | 'quota' | 'unknown';
	/** `fault.detail.errorcode`, when the body carried one. */
	readonly errorCode: string | null;
	/** Epoch ms the instance refuses calls until; set for kind 'quota'. */
	readonly resetAtMs?: number;
	/** Request path without the query, so without the key. */
	readonly path: string;
	/** Whether the request will be re-sent. */
	readonly willRetry: boolean;
}

/** One image pick (`pickTicketmasterImage`). An unknown field is a `TypeError` (a
 *  `ConfigError` in the client's `images`). */
export interface TicketmasterPickImageOptions {
	/** Smallest acceptable width, in pixels. Default 0. */
	minWidth?: number | undefined;
	/** Largest acceptable width, in pixels. Default Infinity. */
	maxWidth?: number | undefined;
	/** What is returned when no image is `minWidth` to `maxWidth` wide. `'nearest'` (default):
	 *  the image closest to the band from above — the smallest one wider than `maxWidth` (it
	 *  can be scaled down without loss) — else the widest one below `minWidth`, else the first
	 *  image (none has a known width). `'none'`: `undefined`, for a slot that would rather
	 *  show its own placeholder than an image of the wrong size. Anything else throws
	 *  `TypeError`. */
	outOfBand?: 'nearest' | 'none' | undefined;
	/** Preferred ratio(s), best first, API form ('16_9'). */
	ratio?: string | readonly string[] | undefined;
	/** Within the band, take the 'largest' (default) or the 'smallest'. */
	prefer?: 'largest' | 'smallest' | undefined;
	/** Skip the API's generic placeholder artwork. Default false. */
	excludeFallback?: boolean | undefined;
}

/** Which images a transformed resource keeps: all, none, or one pick per option set. */
export type TicketmasterImageSelection = 'all' | 'none' | readonly TicketmasterPickImageOptions[];

/** Genre labels as either side carries them; entries that are not non-blank strings are
 *  ignored. */
export type TicketmasterGenreLabels = readonly (string | null | undefined)[] | undefined;
