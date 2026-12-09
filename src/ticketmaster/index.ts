// The `ticketmaster` module: a Discovery API v2 client for concerts and venues with
// identity-first artist matching and a neutral event model. Depends on `core` only.
export { createTicketmasterClient, type TicketmasterClient } from './client';
export {
	TICKETMASTER_EVENT_CONTENT_MAX_AGE_MS,
	TICKETMASTER_MAX_COORDINATE_DECIMALS,
	TICKETMASTER_MUSIC_SEGMENT_ID,
	type TicketmasterClientConfig,
	type TicketmasterRateLimitConfig,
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
	TicketmasterCallOptions,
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
	TicketmasterStaleEvent,
	TicketmasterStaleKind,
	TicketmasterVenue,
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
	collapseUpsells,
	isUpsellName,
	packageLabel,
} from './upsell';
export { genresConflict, genresOverlap, hasDiscriminativeGenre } from './genre-conflict';
export { isNamesakeEvent, isSameArtistName, isTributeAct, matchAttraction } from './artist-match';
export { compareEventsByStart, eventStartMs } from './dates';
export { distanceKm } from './geo';
export { dedupeVenues } from './venues';
export { maxPagesFor } from './paging';
export { parseTicketmasterRateLimitHeaders } from './rate-limit';
