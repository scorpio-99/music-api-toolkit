// The product surface: the seven provider modules whole, and from core what a caller of their
// clients names (errors and guards, the cache contract, the logger and fetch types, the stale
// signal, priorities and tickets, the option groups that appear in client configs, the
// User-Agent helper). The building blocks for another client stay on `music-api-toolkit/core`.
// Every exported identifier must be unique package-wide. A name two modules declare is a TS2308
// error of `npm run typecheck`; the bundle would leave it out of this entry point without a
// word, so the type check is the guard.
export {
	ConfigError,
	HttpError,
	MusicApiError,
	NetworkError,
	ParseError,
	RateLimitError,
	StalledError,
	TimeoutError,
	createMemoryCache,
	createQueueTicket,
	createUserAgent,
	isConfigError,
	isHttpError,
	isMusicApiError,
	isNetworkError,
	isParseError,
	isRateLimitError,
	isStalledError,
	isTimeoutError,
	type AbortSignalLike,
	type Cache,
	type CachePeek,
	type CacheWrapOptions,
	type FetchInitLike,
	type FetchLike,
	type FetchResponseLike,
	type Logger,
	type MemoryCacheOptions,
	type QueueTicket,
	type RequestPriority,
	type ResponseHeadersLike,
	type StaleAnswerEvent,
	type StaleOnError,
	type StallBreakerOptions,
	type ThrottleOptions,
	type UserAgentParts,
} from './core/index';
export * from './wikimedia/index';
export * from './wikidata/index';
export * from './wikipedia/index';
export * from './musicbrainz/index';
export * from './identity/index';
export * from './apple-music/index';
export * from './ticketmaster/index';
