// The `core` module: what every provider module is built from, and usable on its own. The
// errors, the one-attempt JSON request with its timeout, the retry and back-off arithmetic,
// redaction of URLs and secrets, the cache contract with an in-memory implementation, the
// semaphore and the rate limiter with call-ordered queues and queue deadlines, the shared
// throttle and the stall breaker, the clock, the logger and the User-Agent helpers. Depends on nothing;
// every other module depends on it. Every exported name is unique package-wide (the root entry
// re-exports all modules).
export {
	ConfigError,
	HttpError,
	MusicApiError,
	NetworkError,
	ParseError,
	RateLimitError,
	StalledError,
	TimeoutError,
	type HttpErrorOptions,
	type MusicApiErrorOptions,
	type NetworkErrorOptions,
	type ParseErrorOptions,
	type StalledErrorOptions,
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
export {
	DEFAULT_MEMORY_CACHE_MAX_BYTES,
	createMemoryCache,
	resolveCache,
	type MemoryCacheOptions,
} from './memory-cache';
export {
	resolveStaleOnError,
	staleOnErrorCovers,
	wrapWithStaleOnError,
	type StaleAnswerEvent,
	type StaleOnError,
	type StaleOnErrorWrapOptions,
} from './stale';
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
	isQueueTicket,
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
	type ThrottleOptions,
	type ThrottleRefusal,
} from './throttle';
export {
	DEFAULT_STALL_COOLDOWN_MS,
	DEFAULT_STALL_FAILURES,
	createStallBreaker,
	isStallError,
	type StallBreaker,
	type StallBreakerContext,
	type StallBreakerOptions,
} from './stall-breaker';
export { createClock, elapsedMs, remainingMs, type Clock, type Countdown, type Instant } from './clock';
export { safeLogger, silentLogger, type Logger } from './logger';
export { assertUserAgent, createUserAgent, type UserAgentParts } from './user-agent';
export { decodeHtmlEntities, foldName } from './text';
export { mapWithConcurrency } from './concurrency';
