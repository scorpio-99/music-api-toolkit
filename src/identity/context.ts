import {
	createQueueTicket,
	isQueueTicket,
	queueBound,
	type Cache,
	type Logger,
	type StaleAnswerEvent,
	type StaleOnError,
} from '../core/internal';
import type { MusicBrainzClient, MusicBrainzReadOptions } from '../musicbrainz/index';
import type { WikidataClient, WikidataReadOptions } from '../wikidata/index';
import type { IdentityReadOptions } from './types';

/** The module's short name on its errors and stale events. */
export const IDENTITY_PROVIDER = 'identity';

/** What every part of one bridge works with. */
export interface IdentityContext {
	wikidata: WikidataClient;
	musicBrainz: MusicBrainzClient | undefined;
	cache: Cache;
	logger: Logger;
	/** The editions a result carries, by subdomain, in preference order, without repeats. */
	languages: readonly string[];
	/** The language codes of `languages`, in their order: what a label or a search is asked
	 *  with (`zh-min-nan` is an edition, `nan` its language). */
	labelLanguages: readonly string[];
	homeWikiByCountry: Readonly<Record<string, string>>;
	/** `languages` plus every edition of the table: what one sitelinks read asks for. */
	sitelinkLanguages: readonly string[];
	appleStorefronts: readonly string[];
	/** `0`: nothing is stored. */
	linksTtlMs: number;
	/** `0`: no verdict is stored. */
	nameMatchTtlMs: number;
	/** Oldest stored copy that may answer a failure as `stale`; 0 = none. */
	maxStaleMs: number;
	/** Which failed lookups a stored complete copy may answer. */
	staleOnError: StaleOnError;
	onStale: ((event: StaleAnswerEvent) => unknown) | undefined;
	configTag: string;
	storefrontTag: string;
}

export const APPLE_ARTIST_ID_PROPERTY = 'P2850';
export const MUSICBRAINZ_ARTIST_ID_PROPERTY = 'P434';

function invalidArgument(message: string): never {
	throw new RangeError(`${IDENTITY_PROVIDER}: ${message}`);
}

/**
 * What of a call's options every read below it carries: the priority, the refresh, the queue
 * bound and ONE ticket for the whole call (the caller's, else a new one), so the call's
 * follow-up requests keep its place in every queue instead of going to the back behind calls
 * that started after it. Taken once per public call, before anything is queued; a wrong ticket
 * or bound throws here, also for a call the caches would answer.
 */
export function callReadOf(options: IdentityReadOptions | undefined): WikidataReadOptions {
	const ticket = options?.ticket;
	if (ticket !== undefined && !isQueueTicket(ticket)) {
		throw new TypeError('identity: `ticket` must be a ticket from `createQueueTicket`.');
	}
	const maxQueueMs = options?.maxQueueMs;
	const read: WikidataReadOptions = {
		priority: options?.priority,
		refresh: options?.refresh === true,
		ticket: ticket ?? createQueueTicket(),
	};
	if (maxQueueMs !== undefined) read.maxQueueMs = queueBound(invalidArgument, 'maxQueueMs', maxQueueMs);
	return read;
}

/**
 * `callReadOf` for a call that assembles its result from several Wikidata reads (a resolve,
 * the titles path, the name match): every part is read with `staleOnError: 'never'`, whatever
 * the Wikidata client's own mode, so no part of a result is an old copy presented as fresh.
 * Whether an old result answers a failure is the bridge's own `staleOnError`, applied to the
 * whole result.
 */
export function partsReadOf(options: IdentityReadOptions | undefined): WikidataReadOptions {
	return { ...callReadOf(options), staleOnError: 'never' };
}

/** The same call's place for a MusicBrainz lookup (which has no `refresh`). */
export function musicBrainzReadOf(read: WikidataReadOptions): MusicBrainzReadOptions {
	const lookup: MusicBrainzReadOptions = { priority: read.priority, ticket: read.ticket };
	if (read.maxQueueMs !== undefined) lookup.maxQueueMs = read.maxQueueMs;
	return lookup;
}

/** The same call's read without `refresh`: for the Apple id search asked after a resolve this
 *  call did not compute itself, and for the name search (see their callers). */
export function searchReadOf(read: WikidataReadOptions): WikidataReadOptions {
	const search: WikidataReadOptions = { ...read };
	delete search.refresh;
	return search;
}
