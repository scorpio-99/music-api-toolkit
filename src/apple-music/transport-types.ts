import type { CachePeek, Logger } from '../core/internal';
import type { ResolvedTtl } from './defaults';
import type { AppleMusicReadOptions } from './options';

/** The kind of read an `onStale` event names: the resource family it belongs to. */
export type ReadKind =
	| 'songs'
	| 'albums'
	| 'artists'
	| 'playlists'
	| 'music-videos'
	| 'charts'
	| 'search'
	| 'genres'
	| 'storefronts'
	| 'request';

type QueryValue = string | number | readonly (string | number)[] | null | undefined;
export type Query = Record<string, QueryValue>;

export interface TransportRequest {
	/** The resource family, for the stale signal. */
	kind: ReadKind;
	/** `catalog` (default): `/v1/catalog/{storefront}{path}`. `global`: `/v1{path}`, for the
	 *  routes that live outside a storefront. */
	root?: 'catalog' | 'global';
	/** Starts with `/`, carries no query string. */
	path: string;
	query?: Query | undefined;
	options?: AppleMusicReadOptions | undefined;
	/** `null`: not cached unless the call passes `cache: { ttlMs }`. */
	ttlMs: number | null;
	/** Which 404 is an answer rather than a failure. `resource`: any 404 is `null`.
	 *  `relationship`: 404 with code 40403 is the envelope `{ data: [] }`, any other 404 is
	 *  `null`. A `null` is remembered for `ttl.notFoundMs` only. Default: every 404 throws. */
	miss?: 'resource' | 'relationship';
	/** `true` for the escape hatch: the answer is filed under a key of its own, so a caller who
	 *  asked for Apple's document never reads what a typed method stored in its place (a
	 *  remembered miss, a synthetic empty page). */
	raw?: boolean;
	/** `true` for an id-list request: an answer without any entry is a remembered miss of its
	 *  ids, kept for `ttl.notFoundMs` like the 404 of a single one. */
	emptyIsMiss?: boolean;
	/** `false` for an ok answer that cannot be true (an empty chart): returned, not stored. */
	shouldStore?: (envelope: unknown) => boolean;
	/** `false` keeps a high-cardinality key (a typed search term) out of durable storage. */
	persist?: boolean;
	/** The member an ok answer of this route must carry: `data` (an array) for the resource,
	 *  list and relationship routes, `results` (an object) for search and charts. Anything else
	 *  (a gateway's own JSON, a JSON `null`) is a `ParseError`, never stored: read as an empty
	 *  answer it would be remembered as "not there". Left out by the escape hatch only. */
	expect?: 'data' | 'results';
}

export interface Transport {
	/** Guarded: it neither throws nor prints a token. */
	readonly logger: Logger;
	/** Scheme, host and any path prefix every request goes to, without a trailing slash. */
	readonly baseUrl: string;
	readonly ttl: ResolvedTtl;
	/** The storefront a call with these options goes to. Validates. */
	storefrontOf(options?: AppleMusicReadOptions): string;
	/** The parsed envelope as Apple sent it, or what `miss` names for a 404; deep-frozen
	 *  (core's `deepFreeze` rule): the cache hands every caller the same object. */
	get(request: TransportRequest): Promise<unknown>;
	/** The cache key `request` is filed under. Validates like `get`. */
	keyOf(request: TransportRequest): string;
	/** The envelope stored for `request` (a remembered miss is `null`) with its age, when a
	 *  read with its options would be answered from it without a request: cached, no `refresh`,
	 *  fresh under the lifetime that read applies. Otherwise `undefined`. Never fetches; not a
	 *  use of the entry. */
	storedFresh(request: TransportRequest): Promise<CachePeek<unknown> | undefined>;
	/** Which id-list request's answer holds a resource, by the key of that resource's own by-id
	 *  request: a memo of this client (not of the cache), bounded, a hint and never an answer
	 *  by itself — the entry it points to may be gone or expired. */
	readonly batches: BatchIndex;
}

export interface BatchIndex {
	note(byIdKey: string, batch: TransportRequest): void;
	find(byIdKey: string): TransportRequest | undefined;
}

/** Where one request goes and what it is filed under. */
export interface Target {
	url: string;
	/** What follows the storefront, without the query (a search term is no part of an error,
	 *  a log line or a callback payload). */
	path: string;
	storefront: string;
	key: string;
}
