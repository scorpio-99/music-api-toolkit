// The `ticketmaster` module: a Discovery API v2 client for concerts and venues with
// identity-first artist matching and a neutral event model. Depends on `core` only.
export { createTicketmasterClient, type TicketmasterClient } from './client';
export {
	TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS,
	TICKETMASTER_MAX_COORDINATE_DECIMALS,
	TICKETMASTER_MUSIC_SEGMENT_ID,
	type TicketmasterClientConfig,
	type TicketmasterRateLimitConfig,
	type TicketmasterRetryConfig,
	type TicketmasterTtlConfig,
} from './config';
export {
	TicketmasterDeepPagingError,
	TicketmasterIncompleteResultError,
	TicketmasterQuotaError,
	type TicketmasterDeepPagingErrorOptions,
	type TicketmasterIncompleteResultErrorOptions,
	type TicketmasterQuotaErrorOptions,
} from './errors';
export type {
	TicketmasterArtistEvents,
	TicketmasterArtistEventsOptions,
	TicketmasterArtistRef,
	TicketmasterAttraction,
	TicketmasterAttractionEventsOptions,
	TicketmasterAttractionMatch,
	TicketmasterAttractionSearchOptions,
	TicketmasterReadOptions,
	TicketmasterClassification,
	TicketmasterCollapseUpsellOptions,
	TicketmasterDistanceUnit,
	TicketmasterEvent,
	TicketmasterEventAttraction,
	TicketmasterEventList,
	TicketmasterEventPackage,
	TicketmasterEventQuery,
	TicketmasterEventSort,
	TicketmasterEventStart,
	TicketmasterEventStatus,
	TicketmasterEventVenue,
	TicketmasterGenreLabels,
	TicketmasterGeoCircle,
	TicketmasterImage,
	TicketmasterImageSelection,
	TicketmasterListOptions,
	TicketmasterNearEventsOptions,
	TicketmasterPage,
	TicketmasterPageInfo,
	TicketmasterPickImageOptions,
	TicketmasterPriceRange,
	TicketmasterQuotaSnapshot,
	TicketmasterRateLimitEvent,
	TicketmasterRequestPriority,
	TicketmasterRetryOverride,
	TicketmasterStaleEvent,
	TicketmasterStaleKind,
	TicketmasterVenue,
	TicketmasterVenueEventCounts,
	TicketmasterVenueEventsOptions,
	TicketmasterVenueSearchOptions,
} from './model';
export type {
	TicketmasterRawAttraction,
	TicketmasterRawClassification,
	TicketmasterRawCollection,
	TicketmasterRawEvent,
	TicketmasterRawEventDates,
	TicketmasterRawExternalLink,
	TicketmasterRawExternalLinks,
	TicketmasterRawFault,
	TicketmasterRawImage,
	TicketmasterRawNamed,
	TicketmasterRawPage,
	TicketmasterRawPromoter,
	TicketmasterRawUpcomingEvents,
	TicketmasterRawVenue,
} from './raw';
export {
	toTicketmasterAttraction,
	toTicketmasterEvent,
	toTicketmasterEvents,
	toTicketmasterVenue,
	type TicketmasterTransformOptions,
} from './transform';
export { pickTicketmasterImage } from './images';
export {
	TICKETMASTER_ADDON_PATTERN,
	TICKETMASTER_UPSELL_PATTERN,
	collapseTicketmasterUpsells,
	isTicketmasterUpsellName,
	ticketmasterPackageLabel,
} from './upsell';
export {
	TICKETMASTER_DEFAULT_GENRE_RULES,
	hasTicketmasterDiscriminativeGenre,
	ticketmasterGenresConflict,
	ticketmasterGenresOverlap,
	type TicketmasterGenreRules,
} from './genre-conflict';
export {
	isSameTicketmasterArtistName,
	isTicketmasterNamesakeEvent,
	matchTicketmasterAttraction,
} from './artist-match';
export { TICKETMASTER_TRIBUTE_PATTERN, isTicketmasterTributeAct } from './tribute';
export { compareTicketmasterEventsByStart, ticketmasterEventStartMs } from './dates';
export { ticketmasterDistanceKm } from './geo';
export { dedupeTicketmasterVenues } from './venues';
export { ticketmasterMaxPagesFor } from './paging';
export { parseTicketmasterRateLimitHeaders } from './rate-limit';
