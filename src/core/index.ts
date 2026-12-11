// The `core` module: what every provider module is built from, and usable on its own to build
// another client. The errors and their guards, the one-attempt JSON request with its timeout,
// the back-off arithmetic, redaction of URLs and secrets, the cache contract with an in-memory
// implementation and the stale-on-error wrapper, the semaphore and the rate limiter with
// call-ordered queues and queue deadlines, the shared throttle and the stall breaker, and the
// User-Agent helpers. Depends on nothing; every other module depends on it. Every exported name
// is unique package-wide. What the root entry re-exports from here is the stable part; the
// building blocks only this entry exports may change in a minor release until 1.0.
export {
	ConfigError,
	HttpError,
	MusicApiError,
	NetworkError,
	ParseError,
	RateLimitError,
	StalledError,
	TimeoutError,
	isConfigError,
	isHttpError,
	isMusicApiError,
	isNetworkError,
	isParseError,
	isRateLimitError,
	isStalledError,
	isTimeoutError,
	type HttpErrorOptions,
	type MusicApiErrorOptions,
	type NetworkErrorOptions,
	type ParseErrorOptions,
	type StalledErrorOptions,
	type TimeoutErrorOptions,
} from './errors';
export type {
	AbortSignalLike,
	FetchInitLike,
	FetchLike,
	FetchResponseLike,
	PlatformAbortSignal,
	ResponseHeadersLike,
} from './fetch';
export { DEFAULT_TIMEOUT_MS, sleep, withTimeout } from './timeout';
export {
	DEFAULT_BACKOFF_MAX_DELAY_MS,
	backoffDelay,
	parseRetryAfter,
	retryAfterExceeds,
	type BackoffOptions,
} from './retry';
export { requestJson, toHttpError, type JsonRequest, type JsonResponse } from './request';
export { redactText, redactUrl } from './redact';
export { neverStale, type Cache, type CachePeek, type CacheWrapOptions } from './cache';
export { deepFreeze } from './freeze';
export { assertBaseUrl, type BaseUrlOptions } from './base-url';
export { DEFAULT_MEMORY_CACHE_MAX_BYTES, createMemoryCache, type MemoryCacheOptions } from './memory-cache';
export {
	wrapWithStaleOnError,
	type StaleAnswerEvent,
	type StaleOnError,
	type StaleOnErrorWrapOptions,
} from './stale';
export type { RequestPriority } from './priority';
export { createSemaphore, type Semaphore, type SemaphoreOptions } from './semaphore';
export {
	DEFAULT_RATE_MARGIN_MS,
	createRateLimiter,
	type RateLimiter,
	type RateLimiterOptions,
} from './rate-limiter';
export { DEFAULT_AGING_MS } from './wait-queue';
export {
	createQueueDeadline,
	createQueueTicket,
	type QueueDeadline,
	type QueueDeadlineOptions,
	type QueuePlace,
	type QueueTicket,
} from './queue';
export {
	DEFAULT_THROTTLE_BASE_DELAY_MS,
	DEFAULT_THROTTLE_MAX_DELAY_MS,
	DEFAULT_THROTTLE_MAX_PAUSE_MS,
	DEFAULT_THROTTLE_MAX_WAIT_MS,
	createThrottle,
	type Throttle,
	type ThrottleContext,
	type ThrottleOptions,
	type ThrottleRefusal,
} from './throttle';
export {
	DEFAULT_STALL_COOLDOWN_MS,
	DEFAULT_STALL_FAILURES,
	createStallBreaker,
	type StallBreaker,
	type StallBreakerContext,
	type StallBreakerOptions,
} from './stall-breaker';
export type { Logger } from './logger';
export { assertUserAgent, createUserAgent, type UserAgentParts } from './user-agent';
