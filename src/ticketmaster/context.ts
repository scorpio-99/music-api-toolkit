import type { ResolvedTicketmasterConfig } from './config';
import type { Lru } from './lru';
import type { TicketmasterEvent, TicketmasterEventPackage } from './model';
import type { TicketmasterKeys } from './params';
import type { TicketmasterStore } from './store';
import type { TicketmasterTransport } from './transport';

/**
 * What the client knows about one event id from the answers it received. Each part carries the
 * time its content was FETCHED (a list read from a stored copy brings that time along), never
 * the time of a later read, and is replaced only by one fetched later.
 */
export interface IndexedEvent {
	/** The event as a response from the NETWORK delivered it, so a detail read needs no
	 *  request. Absent when only its packages are known (they came with a stored list). */
	event?: TicketmasterEvent;
	/** Clock reading when the response that carried `event` arrived (the oldest of its parts,
	 *  folded packages included). Every rule about `event` is a rule about this age. */
	fetchedAt?: number;
	/** Upsell listings folded onto this event by a list answer: the single-event endpoint knows
	 *  nothing about sibling listings, so a detail read takes them from here. */
	packages?: readonly TicketmasterEventPackage[];
	/** Clock reading when the OLDEST response the packages were built from arrived. */
	packagesFetchedAt?: number;
}

/** The state of ONE client instance, shared by its method groups. Nothing here is module
 *  state: two clients never share a limiter, a memo or an index. */
export interface TicketmasterContext {
	config: ResolvedTicketmasterConfig;
	transport: TicketmasterTransport;
	store: TicketmasterStore;
	keys: TicketmasterKeys;
	/**
	 * Events by id. A store of Event Content like the cache, under the same rules: an `event`
	 * answers a read only while it is younger than the single-event TTL, answers a failed
	 * request only inside `ttl.maxStaleMs` and never after a 401 / 403, and answers a `refresh`
	 * only as the client's `staleOnError` allows; `packages` are attached for 24 h after they
	 * were fetched at most. A list served from a cache, or one chunk of it, must not put its
	 * older copy over a fresher single-event fetch. Holds nothing with `cache: false`.
	 */
	eventIndex: Lru<IndexedEvent>;
}
