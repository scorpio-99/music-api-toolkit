// The `ticketmaster` module: a Discovery API v2 client for concerts and venues with
// identity-first artist matching and a neutral event model. Depends on `core` only.
export { createTicketmasterClient, type TicketmasterClient } from './client';
export {
	TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS,
	TICKETMASTER_MAX_COORDINATE_DECIMALS,
	TICKETMASTER_MUSIC_SEGMENT_ID,
	type TicketmasterArtistGenreSource,
	type TicketmasterClientConfig,
	type TicketmasterRateLimitConfig,
	type TicketmasterRetryConfig,
	type TicketmasterTtlConfig,
} from './config';
export {
	TicketmasterDeepPagingError,
	TicketmasterIncompleteResultError,
	TicketmasterQuotaError,
	isTicketmasterDeepPagingError,
	isTicketmasterIncompleteResultError,
	isTicketmasterQuotaError,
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
	TicketmasterRetryOverride,
	TicketmasterVenue,
	TicketmasterVenueEventCounts,
	TicketmasterVenueEventsOptions,
	TicketmasterVenueSearchOptions,
} from './model';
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
	ticketmasterGenresConflict,
	type TicketmasterGenreRules,
} from './genre-conflict';
export { isSameTicketmasterArtistName, isTicketmasterNamesakeEvent } from './artist-match';
export { TICKETMASTER_TRIBUTE_PATTERN, isTicketmasterTributeAct } from './tribute';
export { compareTicketmasterEventsByStart, ticketmasterEventStartMs } from './dates';
export { ticketmasterDistanceKm } from './geo';
export { dedupeTicketmasterVenues } from './venues';
