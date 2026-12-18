// What the provider modules share and no entry point exports: the resolvers a factory runs,
// the validators, the guards around caller callbacks, the clock, and the small text and list
// helpers. Imported as `../core/internal`; not a build entry, so nothing here is public and any
// of it may change in any release.
export * from './index';
export { brandError, hasErrorBrand } from './errors';
export { resolveFetch } from './fetch';
export { retryAfterMsOf } from './request';
export { resolveCache } from './memory-cache';
export { resolveStaleOnError, staleCopyMayAnswer, staleOnErrorCovers, type StaleCopyRule } from './stale';
export { loggerOption, safeLogger, silentLogger } from './logger';
export { checkedQueueTicket, isQueueTicket } from './queue';
export { createClock, elapsedMs, remainingMs, type Clock, type Countdown, type Instant } from './clock';
export { MAX_TIMER_MS } from './timeout';
export { isStallError } from './stall-breaker';
export { decodeHtmlEntities, foldName } from './text';
export { mapWithConcurrency } from './concurrency';
export {
	assertKnownFields,
	configFailure,
	nonNegativeInteger,
	nonNegativeNumber,
	nonNegativeOrDefault,
	optionalObject,
	orDefault,
	positiveInteger,
	positiveIntegerOrDefault,
	positiveNumber,
	queueBound,
	rangeFailure,
	resolveUserAgent,
	shownValue,
	typeFailure,
	type Fail,
} from './config';
export { callSafely } from './callback';
export { priorityRank } from './priority';
export {
	DAY_MS,
	DEFAULT_MAX_STALE_MS,
	HOUR_MS,
	MINUTE_MS,
	chunksOf,
	encodeText,
	errorMessage,
	finiteNumberOf,
	hasOwn,
	isStorefrontCode,
	isUuid,
	ownValueOf,
	queryString,
	uniqueSorted,
} from './util';
export { hasWordCharacter, patternMatches, wordIndexOf } from './words';
export { BASE64_ALPHABET, base64Encode, base64UrlEncode, utf8Bytes } from './redact';
