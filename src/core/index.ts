// The `core` module: what every provider module is built from, and usable on its own. The
// errors, the one-attempt JSON request with its timeout, the retry and back-off arithmetic,
// redaction of URLs and secrets, the cache contract with an in-memory implementation, the
// semaphore and the rate limiter, the logger and the User-Agent helpers. Depends on nothing;
// every other module depends on it. Every exported name is unique package-wide (the root entry
// re-exports all modules).
export {
	ConfigError,
	HttpError,
	MusicApiError,
	NetworkError,
	ParseError,
	RateLimitError,
	TimeoutError,
	type HttpErrorOptions,
	type MusicApiErrorOptions,
	type NetworkErrorOptions,
	type ParseErrorOptions,
	type TimeoutErrorOptions,
} from './errors';
export {
	resolveFetch,
	type AbortSignalLike,
	type FetchInitLike,
	type FetchLike,
	type FetchResponseLike,
	type PlatformAbortSignal,
	type ResponseHeadersLike,
} from './fetch';
export { DEFAULT_TIMEOUT_MS, MAX_TIMER_MS, sleep, withTimeout } from './timeout';
export {
	DEFAULT_BACKOFF_MAX_MS,
	backoffDelay,
	httpRetryDelay,
	parseRetryAfter,
	retry,
	retryAfterExceeds,
	type BackoffOptions,
	type RetryOptions,
} from './retry';
export {
	redactText,
	redactUrl,
	requestJson,
	toHttpError,
	type JsonRequest,
	type JsonResponse,
} from './request';
export { neverStale, type Cache, type CachePeek, type CacheWrapOptions } from './cache';
export { deepFreeze } from './freeze';
export { assertBaseUrl, type BaseUrlOptions } from './base-url';
export { createMemoryCache, resolveCache, type MemoryCacheOptions } from './memory-cache';
export {
	resolveStaleOnError,
	staleOnErrorCovers,
	wrapWithStaleOnError,
	type StaleAnswerEvent,
	type StaleOnError,
	type StaleOnErrorWrapOptions,
} from './stale';
export { createSemaphore, type Semaphore } from './semaphore';
export {
	DEFAULT_RATE_MARGIN_MS,
	createRateLimiter,
	type RateLimiter,
	type RateLimiterOptions,
} from './rate-limiter';
export { safeLogger, silentLogger, type Logger } from './logger';
export { assertUserAgent, createUserAgent, type UserAgentParts } from './user-agent';
export { decodeHtmlEntities, foldName } from './text';
export { mapWithConcurrency } from './concurrency';
