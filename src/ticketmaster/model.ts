// The neutral model and the option types of the client. Everything here is plain data:
// JSON-serialisable, no class instances, no provider resource shapes.

import type { QueueTicket } from '../core/internal';

export type TicketmasterRequestPriority = 'high' | 'normal' | 'low';

/** A read's own bounds on re-sends, each at most the client's `retry` figure of the same
 *  name: a call can ask for fewer sends or shorter waits, never for more. */
export interface TicketmasterRetryOverride {
	/** Sends of the request when it ends in a 5xx, a timeout or a network failure, the first
	 *  included. A whole number >= 1; 1 never re-sends. */
	attempts?: number;
	/** Sends of the request when it is answered with a per-second or unclassified 429, the
	 *  first included. A whole number >= 1; 1 surfaces the first 429. */
	throttleAttempts?: number;
	/** The longest wait before a re-send. A number >= 0. */
	maxDelayMs?: number;
}

export interface TicketmasterReadOptions {
	/** Go to the network. The stored copy is replaced only on success; a failure SURFACES and is
	 *  not answered from a stored copy (a read without `refresh` may be), unless the client was
	 *  created with `staleOnError: 'reads-and-refresh'`. Default false. */
	refresh?: boolean;
	/** Bounds on the re-sends of THIS read's requests, for a read a person is waiting on: with
	 *  the client's defaults a request that keeps being throttled is given up after its fourth
	 *  send, about 14 seconds in (pauses of 2, 4 and 8 s), and `{ attempts: 1,
	 *  throttleAttempts: 1 }` fails at the first refusal instead. A lower `maxDelayMs` also
	 *  refuses the read at once while the client's shared pause has more than that left. Each field is capped by the client's `retry` (a larger value changes nothing);
	 *  a field left out keeps the client's. A value that is not a whole number >= 1 (a number
	 *  >= 0 for `maxDelayMs`) rejects with `RangeError`. Not part of the cache key: a read
	 *  that is answered from the cache, or joins a request already in flight, is not affected.
	 *  Default: the client's `retry`. */
	retry?: TicketmasterRetryOverride;
	/** Queue lane. Default 'normal'. A waiting request is served before every waiting request
	 *  of a lower lane: 'high' for what a person is looking at, 'low' for work nobody is waiting
	 *  on. */
	priority?: TicketmasterRequestPriority;
	/** The call this read belongs to, from core's `createQueueTicket`: within a lane, requests
	 *  are served call by call, so a call that sends several requests (a page walk, the chunks
	 *  of an id list, the resolve and then the events of an artist) keeps its place instead of
	 *  going to the back behind every call made after it. Every read takes a ticket of its own
	 *  when none is given; pass one to make several reads one call. Anything else is a
	 *  `TypeError`. Not part of the cache key. */
	ticket?: QueueTicket;
	/** The longest each request of this read may wait for its turn before it is sent; see the
	 *  client's `maxQueueMs`, which it replaces for this read. A positive number or `false`;
	 *  anything else is a `RangeError`. Default: the client's. */
	maxQueueMs?: number | false;
}

export type TicketmasterDistanceUnit = 'km' | 'miles';

export interface TicketmasterGeoCircle {
	latitude: number;
	longitude: number;
	/** Rounded to a whole number >= 1 before sending. */
	radius: number;
	/** Default 'km'. */
	unit?: TicketmasterDistanceUnit;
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
	keyword?: string;
	attractionId?: string | readonly string[];
	venueId?: string | readonly string[];
	near?: TicketmasterGeoCircle;
	/** ISO 3166-1 alpha-2. */
	countryCode?: string;
	/** Date or epoch ms; sent as `YYYY-MM-DDTHH:mm:ssZ` (the API rejects fractional seconds). */
	startDateTime?: Date | number;
	endDateTime?: Date | number;
	/** Shorthand for `startDateTime = now`, so the page budget is spent on upcoming events.
	 *  Ignored when `startDateTime` is given. */
	upcomingOnly?: boolean;
	sort?: TicketmasterEventSort;
	/** 1..200. Default 100. */
	size?: number;
	/** Zero-based; `(page + 1) * size` must be <= 1000. Read by `searchEvents` only: the list
	 *  methods always drain from page 0. */
	page?: number;
	/** Overrides the client's segment pin for this call; `null` removes it. */
	segmentId?: string | null;
	/** Documented parameters this type does not model (`classificationName`, `dmaId`, …); part
	 *  of the cache key. A name the client sets itself (`apikey`, `size`, `page`, `locale`,
	 *  `segmentId`, `sort`, `keyword`, the id, geo, country and date filters) is refused with a
	 *  `TypeError`: through here it would bypass the deep-paging cap or replace the key. */
	extra?: Readonly<Record<string, string>>;
}

export interface TicketmasterCollapseUpsellOptions {
	/** Replaces `TICKETMASTER_UPSELL_PATTERN`. */
	upsellPattern?: RegExp;
	/** Replaces `TICKETMASTER_ADDON_PATTERN`. */
	addOnPattern?: RegExp;
	/** Drop add-on listings that have no standard sibling. Default true. */
	dropOrphanAddOns?: boolean;
}

export interface TicketmasterListOptions extends TicketmasterReadOptions {
	/** Stop after this many items. A whole number of at least 1; anything else is a
	 *  `RangeError`. Whole pages are read, so a list can exceed it by less than one page (the
	 *  keyword fallback of `getEventsForArtist` cuts exactly). Default: drain to the
	 *  deep-paging cap. */
	maxItems?: number;
	/** Default: the client's `collapseUpsells`. */
	collapseUpsells?: boolean | TicketmasterCollapseUpsellOptions;
	/** Keep events that have no date yet (they come last). Default true. */
	includeUndated?: boolean;
}

export interface TicketmasterAttractionEventsOptions extends TicketmasterListOptions {
	near?: TicketmasterGeoCircle;
	countryCode?: string;
	/** Default true. */
	upcomingOnly?: boolean;
}

export interface TicketmasterNearEventsOptions extends TicketmasterListOptions {
	/** Default 'relevance,desc'. With a geo point that order is proximity-tiered: a large
	 *  radius mostly returns the centre. */
	sort?: TicketmasterEventSort;
	/** Default 100: one request. */
	maxItems?: number;
	/** Default false. */
	upcomingOnly?: boolean;
}

export interface TicketmasterVenueEventsOptions extends TicketmasterListOptions {
	/** Default 'date,asc'. */
	sort?: TicketmasterEventSort;
	/** Default false. */
	upcomingOnly?: boolean;
}

export interface TicketmasterAttractionSearchOptions extends TicketmasterReadOptions {
	/** 1..200. Default 20. */
	size?: number;
	page?: number;
	segmentId?: string | null;
}

export interface TicketmasterVenueSearchOptions extends TicketmasterReadOptions {
	/** 1..200. Default 20. */
	size?: number;
	page?: number;
	/** Biases keyword ranking toward one market: without it a generic word ("arena") surfaces
	 *  North American venues first. */
	countryCode?: string;
	sort?: 'relevance,desc' | 'name,asc' | 'name,desc' | 'distance,asc';
}

export interface TicketmasterArtistRef {
	name: string;
	/** MusicBrainz artist id (UUID). Enables the identity match. */
	mbid?: string;
	/** Genres of THIS artist when the caller already has them; skips `getArtistGenres`. */
	genres?: readonly string[];
	/** A known attraction id: skips the resolve entirely. */
	attractionId?: string;
	/** Opaque ids handed through to `getArtistGenres` (a catalog id, say); never read here. */
	ids?: Readonly<Record<string, string>>;
}

/** `upcomingOnly` and `maxItems` hold on the keyword fallback as well: it asks for upcoming
 *  events only (default true) and returns at most `maxItems` of them. `refresh` re-reads the
 *  events, never the attraction candidates of the resolve step, which stays a plain read. */
export interface TicketmasterArtistEventsOptions extends TicketmasterAttractionEventsOptions {
	/** Run the keyword search when no attraction resolves. Default true. */
	keywordFallback?: boolean;
}

export interface TicketmasterPageInfo {
	size: number;
	number: number;
	totalElements: number;
	totalPages: number;
}

export interface TicketmasterPage<T> {
	items: T[];
	page: TicketmasterPageInfo;
}

export interface TicketmasterEventList {
	events: TicketmasterEvent[];
	/** `page.totalElements` of the first response (before the collapse and the de-duplication),
	 *  when the API reported it. */
	total?: number;
	/** True when the deep-paging cap or `maxItems` stopped the read before the last page: "the
	 *  list ends here" and "the read stopped here" are different facts. */
	truncated: boolean;
}

/** The answer of `countEventsByVenue`. */
export interface TicketmasterVenueEventCounts {
	/** Upcoming events per asked venue id, after the upsell collapse; 0 for a venue without
	 *  any. */
	counts: Record<string, number>;
	/** True when the deep-paging cap stopped the read of at least one group of venues: the
	 *  tallies are lower bounds, not the totals. */
	truncated: boolean;
}

export type TicketmasterEventStatus = 'onsale' | 'offsale' | 'canceled' | 'postponed' | 'rescheduled';

export interface TicketmasterEventStart {
	/** UTC instant (ISO 8601). Present only when the API has a start time. */
	dateTime?: string;
	/** The VENUE's calendar day, `YYYY-MM-DD`. Every calendar-day decision reads this first:
	 *  the day of `dateTime` on another clock can be a different one. */
	localDate?: string;
	/** Venue-local wall time, `HH:mm:ss`. */
	localTime?: string;
	/** No day yet: the API flags `dateTBA` or `dateTBD`, or sends neither `dateTime` nor
	 *  `localDate`. */
	dateUndetermined: boolean;
	/** A day but no time: the API flags `timeTBA` or `noSpecificTime`, or sends `localDate`
	 *  without `dateTime`. */
	dateOnly: boolean;
	/** The API's flags, unmerged. An event flagged `dateTBD` can still carry a placeholder
	 *  `localDate`. */
	flags: { dateTBA: boolean; dateTBD: boolean; timeTBA: boolean; noSpecificTime: boolean };
}

export interface TicketmasterImage {
	url: string;
	width?: number;
	height?: number;
	/** API form: '16_9', '3_2', '4_3'. */
	ratio?: string;
	/** True for the API's generic placeholder artwork. */
	fallback?: boolean;
	/** Credit line when the API supplies one. Show it with the image. */
	attribution?: string;
}

export interface TicketmasterClassification {
	segment?: string;
	genre?: string;
	subGenre?: string;
}

export interface TicketmasterPriceRange {
	type?: string;
	currency: string;
	min: number;
	max: number;
}

export interface TicketmasterEventAttraction {
	id?: string;
	name: string;
	genre?: string;
	subGenre?: string;
	url?: string;
}

export interface TicketmasterEventVenue {
	id?: string;
	name?: string;
	/** True when `name` was recovered from the venue URL slug (diacritics are lost there). */
	nameDerivedFromUrl?: boolean;
	city?: string;
	stateCode?: string;
	country?: string;
	countryCode?: string;
	addressLine1?: string;
	postalCode?: string;
	latitude?: number;
	longitude?: number;
	/** IANA zone. */
	timezone?: string;
	url?: string;
}

export interface TicketmasterEventPackage {
	/** The upsell listing's own event id. */
	id: string;
	/** Short label: 'Box Seat', 'VIP Packages'. */
	label: string;
	/** The listing's full billed name. */
	name: string;
	url?: string;
	priceRanges?: TicketmasterPriceRange[];
}

export interface TicketmasterEvent {
	id: string;
	name: string;
	/** The Ticketmaster event page. Always carried through; link to it for purchase. */
	url?: string;
	start: TicketmasterEventStart;
	end?: { dateTime?: string; localDate?: string; localTime?: string };
	/** IANA zone of the event (`dates.timezone`, else the venue's). */
	timezone?: string;
	spanMultipleDays?: boolean;
	status?: TicketmasterEventStatus;
	/** The API's status code verbatim when it is not a `TicketmasterEventStatus`. */
	statusRaw?: string;
	/** Billing order as published. The API has no headliner/support role. */
	attractions: TicketmasterEventAttraction[];
	/** The first embedded venue. */
	venue?: TicketmasterEventVenue;
	classification?: TicketmasterClassification;
	images: TicketmasterImage[];
	priceRanges?: TicketmasterPriceRange[];
	sales?: {
		publicStart?: string;
		publicEnd?: string;
		presales?: { name?: string; start?: string; end?: string }[];
	};
	doors?: { dateTime?: string; localTime?: string };
	description?: string;
	info?: string;
	pleaseNote?: string;
	seatmapUrl?: string;
	ticketLimit?: string;
	ageRestricted?: boolean;
	allInclusivePricing?: boolean;
	promoter?: string;
	/** Upsell listings folded onto this (standard) event. Only a list answer can build these:
	 *  the single-event endpoint knows nothing about sibling listings. */
	packages?: TicketmasterEventPackage[];
	/** This event IS an upsell listing with no standard sibling in its list. */
	isPackageListing?: boolean;
}

export interface TicketmasterAttraction {
	id: string;
	name: string;
	url?: string;
	classification?: TicketmasterClassification;
	images: TicketmasterImage[];
	/** MusicBrainz artist ids read from `externalLinks.musicbrainz`, lower-case. */
	mbids: string[];
	/** Other external links, the URLs per kind (homepage, wiki, …). */
	externalLinks?: Record<string, string[]>;
	/** `upcomingEvents._total`: every source system and every segment. A ranking hint, not a
	 *  count of music events. */
	upcomingEventsTotal?: number;
}

export interface TicketmasterVenue extends TicketmasterEventVenue {
	id: string;
	images: TicketmasterImage[];
	/** Same caveat as `TicketmasterAttraction.upcomingEventsTotal`; `countEventsByVenue` gives
	 *  the number an event query would return. */
	upcomingEventsTotal?: number;
}

export interface TicketmasterAttractionMatch {
	attraction: TicketmasterAttraction;
	matchedBy: 'musicbrainz' | 'exact-name' | 'name-prefix' | 'name-contains';
}

export interface TicketmasterArtistEvents {
	/** `null` when the keyword fallback (or nothing) answered. */
	match: TicketmasterAttractionMatch | null;
	source: 'known-id' | 'attraction' | 'keyword' | 'none';
	events: TicketmasterEvent[];
	/** As on `TicketmasterEventList`. For source 'keyword': the search had more hits than the
	 *  one page that was read, or `maxItems` cut the list. */
	truncated: boolean;
}

export interface TicketmasterQuotaSnapshot {
	/** `Rate-Limit` */
	limit: number;
	/** `Rate-Limit-Available` */
	available: number;
	/** `Rate-Limit-Over` */
	over?: number;
	/** `Rate-Limit-Reset`, epoch ms; 0 when absent. */
	resetAt: number;
	/** Clock reading when the response arrived. */
	observedAt: number;
}

export interface TicketmasterRateLimitEvent {
	kind: 'spike' | 'quota' | 'unknown';
	/** `fault.detail.errorcode`, when the body carried one. */
	errorCode: string | null;
	/** Epoch ms the instance refuses calls until; set for kind 'quota'. */
	resetAt?: number;
	/** Request path without the query, so without the key. */
	path: string;
	/** Whether the request will be re-sent. */
	willRetry: boolean;
}

/** What a stored answer holds, named by the scope of its cache key. */
export type TicketmasterStaleKind =
	| 'events:list'
	| 'events:page'
	| 'event'
	| 'venue-counts'
	| 'venues:near'
	| 'venue'
	| 'attraction'
	| 'attraction-candidates'
	| 'artist-keyword-events';

/** A read was answered from a stored copy because its request failed. */
export interface TicketmasterStaleEvent {
	/** Which stored answer stood in. One call can report several (a list read in chunks, the
	 *  candidates and the events behind `getEventsForArtist`). */
	kind: TicketmasterStaleKind;
	/** The failure the copy answered: what the call would have rejected with. */
	error: unknown;
	/** Time since the copy was fetched, at most `ttl.maxStaleMs`. */
	ageMs: number;
}

export interface TicketmasterPickImageOptions {
	/** Smallest acceptable width, in pixels. Default 0. */
	minWidth?: number;
	/** Largest acceptable width, in pixels. Default Infinity. */
	maxWidth?: number;
	/** What is returned when no image is `minWidth` to `maxWidth` wide. `'nearest'` (default):
	 *  the image closest to the band from above — the smallest one wider than `maxWidth` (it
	 *  can be scaled down without loss) — else the widest one below `minWidth`, else the first
	 *  image (none has a known width). `'none'`: `undefined`, for a slot that would rather
	 *  show its own placeholder than an image of the wrong size. Anything else throws
	 *  `TypeError`. */
	outOfBand?: 'nearest' | 'none';
	/** Preferred ratio(s), best first, API form ('16_9'). */
	ratio?: string | readonly string[];
	/** Within the band, take the 'largest' (default) or the 'smallest'. */
	prefer?: 'largest' | 'smallest';
	/** Skip the API's generic placeholder artwork. Default false. */
	excludeFallback?: boolean;
}

/** Which images a transformed resource keeps: all, none, or one pick per option set. */
export type TicketmasterImageSelection = 'all' | 'none' | readonly TicketmasterPickImageOptions[];

export type TicketmasterGenreLabels = readonly (string | null | undefined)[] | undefined;
