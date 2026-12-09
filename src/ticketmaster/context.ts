import type { ResolvedTicketmasterConfig } from './config';
import type { Lru } from './lru';
import type { TicketmasterEvent, TicketmasterEventPackage } from './model';
import type { TicketmasterStore } from './store';
import type { TicketmasterTransport } from './transport';

/** The state of ONE client instance, shared by its method groups. Nothing here is module
 *  state: two clients never share a limiter, a memo or an index. */
export interface TicketmasterContext {
	config: ResolvedTicketmasterConfig;
	transport: TicketmasterTransport;
	store: TicketmasterStore;
	/** Events by id from list answers that came from the NETWORK, so a detail read needs no
	 *  request. A list served from a cache must not write here: it could replace a fresher
	 *  single-event fetch. */
	eventIndex: Lru<TicketmasterEvent>;
	/** Packages by standard event id, from EVERY list answer (cached ones too): the
	 *  single-event endpoint knows nothing about sibling listings. */
	packageMemo: Lru<TicketmasterEventPackage[]>;
}
