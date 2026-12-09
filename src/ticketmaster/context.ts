import type { ResolvedTicketmasterConfig } from './config';
import type { Lru } from './lru';
import type { TicketmasterEvent, TicketmasterEventPackage } from './model';
import type { TicketmasterKeys } from './params';
import type { TicketmasterStore } from './store';
import type { TicketmasterTransport } from './transport';

/** An event as one response delivered it. */
export interface IndexedEvent {
	event: TicketmasterEvent;
	/** Clock reading when the response that carried the event arrived. Every rule of the index
	 *  is a rule about this age. */
	fetchedAt: number;
}

export interface RememberedPackages {
	packages: TicketmasterEventPackage[];
	/** Clock reading when the OLDEST response these packages were built from arrived (a
	 *  package is put together from several listings). Never the time of a later read. */
	fetchedAt: number;
}

/** The state of ONE client instance, shared by its method groups. Nothing here is module
 *  state: two clients never share a limiter, a memo or an index. */
export interface TicketmasterContext {
	config: ResolvedTicketmasterConfig;
	transport: TicketmasterTransport;
	store: TicketmasterStore;
	keys: TicketmasterKeys;
	/**
	 * Events by id from answers that came from the NETWORK, so a detail read needs no request.
	 * It is a store of Event Content like the cache and obeys the same rules: an entry answers
	 * a read only while it is younger than the single-event TTL, answers a failed request only
	 * inside `ttl.maxStaleMs` and never after a 401 / 403, and answers a `refresh` only as the
	 * client's `staleOnError` allows.
	 * An entry is replaced only by one fetched LATER: a list served from a cache, or one chunk
	 * of it, must not put its older copy over a fresher single-event fetch.
	 * Holds nothing with `cache: false`.
	 */
	eventIndex: Lru<IndexedEvent>;
	/**
	 * Packages by standard event id, from every list answer: the single-event endpoint knows
	 * nothing about sibling listings. An entry carries the time its content was FETCHED, which
	 * a list read from a stored copy brings along; such a read never makes an entry younger,
	 * and an entry is replaced only by one fetched later. Read for 24 h after that time at
	 * most. Holds nothing with `cache: false`.
	 */
	packageMemo: Lru<RememberedPackages>;
}
