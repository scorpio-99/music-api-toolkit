import {
	MusicApiError,
	createQueueTicket,
	deepFreeze,
	isQueueTicket,
	type Cache,
	type Logger,
	type StaleOnError,
} from '../core/internal';
import type { MusicBrainzClient, MusicBrainzReadOptions } from '../musicbrainz/index';
import type { WikidataClient, WikidataReadOptions } from '../wikidata/index';
import type { IdentityArtistLinks, IdentityArtistLinksResult, IdentityReadOptions } from './types';

/** What every part of one bridge works with. */
export interface IdentityContext {
	wikidata: WikidataClient;
	musicbrainz: MusicBrainzClient | undefined;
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
	linksTtlMs: number;
	nameMatchTtlMs: number;
	/** Oldest stored copy that may answer a failure as `stale`; 0 = none. */
	maxStaleMs: number;
	/** Which failed lookups a stored complete copy may answer. */
	staleOnError: StaleOnError;
	configTag: string;
	storefrontTag: string;
}

export const APPLE_ARTIST_ID_PROPERTY = 'P2850';
export const MUSICBRAINZ_ARTIST_ID_PROPERTY = 'P434';

/** A new object per call: the links of a result are frozen. */
export function emptyLinks(): IdentityArtistLinks {
	return {
		wikidataQid: null,
		mbid: null,
		activeSince: null,
		origin: null,
		titles: {},
		homeLanguage: null,
		matchedBy: null,
	};
}

/**
 * Carries a result whose optional reads failed OUT of `Cache.wrap` as a throw, so that it is
 * not stored (the entry's lifetime would serve it as the complete answer) and so that the
 * failure path, which may answer from a stored complete copy, sees it. The caller still gets
 * the titles.
 */
export class PartialLinksSignal extends MusicApiError {
	readonly links: IdentityArtistLinks;
	readonly reason: unknown;

	constructor(message: string, options: { links: IdentityArtistLinks; reason: unknown }) {
		super(message, { provider: 'identity', cause: options.reason });
		this.name = 'PartialLinksSignal';
		this.links = options.links;
		this.reason = options.reason;
	}
}

export function partialSignal(links: IdentityArtistLinks, reason: unknown): PartialLinksSignal {
	return new PartialLinksSignal('identity: an optional read failed', { links, reason });
}

/**
 * What of a call's options every read below it carries: the priority, the refresh, the queue
 * bound and ONE ticket for the whole call (the caller's, else a new one), so the call's
 * follow-up requests keep its place in every queue instead of going to the back behind calls
 * that started after it. Taken once per public call, before anything is queued; a wrong ticket
 * or bound throws here, also for a call the caches would answer.
 */
export function readOptionsOf(options: IdentityReadOptions | undefined): WikidataReadOptions {
	const ticket = options?.ticket;
	if (ticket !== undefined && !isQueueTicket(ticket)) {
		throw new TypeError('identity: `ticket` must be a ticket from `createQueueTicket`.');
	}
	const maxQueueMs = options?.maxQueueMs;
	if (
		maxQueueMs !== undefined &&
		maxQueueMs !== false &&
		!(typeof maxQueueMs === 'number' && maxQueueMs > 0)
	) {
		throw new RangeError(
			`identity: \`maxQueueMs\` must be a positive number or false, got ${String(maxQueueMs)}.`,
		);
	}
	const read: WikidataReadOptions = {
		priority: options?.priority,
		refresh: options?.refresh === true,
		ticket: ticket ?? createQueueTicket(),
	};
	if (maxQueueMs !== undefined) read.maxQueueMs = maxQueueMs;
	return read;
}

/** The same call's place for a MusicBrainz lookup (which has no `refresh`). */
export function musicBrainzReadOf(read: WikidataReadOptions): MusicBrainzReadOptions {
	const lookup: MusicBrainzReadOptions = { priority: read.priority, ticket: read.ticket };
	if (read.maxQueueMs !== undefined) lookup.maxQueueMs = read.maxQueueMs;
	return lookup;
}

/** The same call's place for the Apple id search and the name search, which never refresh
 *  (see their callers). */
export function searchReadOf(read: WikidataReadOptions): WikidataReadOptions {
	const search: WikidataReadOptions = { priority: read.priority, ticket: read.ticket };
	if (read.maxQueueMs !== undefined) search.maxQueueMs = read.maxQueueMs;
	return search;
}

const URL_HOST_PATTERN = /^https?:\/\/([^/?#]+)/i;
const HOST_BY_PROVIDER: Readonly<Record<string, string>> = {
	musicbrainz: 'musicbrainz.org',
	wikidata: 'www.wikidata.org',
};

/** The host a failure belongs to, so a log tells a throttled Wikidata from a hanging
 *  MusicBrainz. */
export function hostOfError(error: unknown): string {
	const fields = (typeof error === 'object' && error !== null ? error : {}) as {
		host?: unknown;
		url?: unknown;
		provider?: unknown;
	};
	if (typeof fields.host === 'string' && fields.host !== '') return fields.host;
	if (typeof fields.url === 'string') {
		const host = URL_HOST_PATTERN.exec(fields.url)?.[1];
		if (host !== undefined) return host;
	}
	if (typeof fields.provider === 'string') {
		// Own entries only: a provider named "constructor" must not read the prototype.
		return Object.prototype.hasOwnProperty.call(HOST_BY_PROVIDER, fields.provider)
			? (HOST_BY_PROVIDER[fields.provider] as string)
			: fields.provider;
	}
	return 'an unknown host';
}

export function messageOfError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Every result's `links` is deep-frozen (core's `deepFreeze` rule): a stored copy is handed
// to every caller as it is, and a write to it throws instead of changing the next answer.

/** `found` or `none`, by whether an item stands behind the links. */
export function answeredResult(links: IdentityArtistLinks): IdentityArtistLinksResult {
	return {
		status: links.wikidataQid === null ? 'none' : 'found',
		links: deepFreeze(links),
		partial: false,
	};
}

export function partialResult(signal: PartialLinksSignal): IdentityArtistLinksResult {
	return { status: 'found', links: deepFreeze(signal.links), partial: true, error: signal.reason };
}

/** The last complete copy, answering a lookup that failed or came back partial. */
export function staleResult(
	links: IdentityArtistLinks,
	staleAgeMs: number,
	error: unknown,
): IdentityArtistLinksResult {
	return { status: 'found', links: deepFreeze(links), partial: false, stale: true, staleAgeMs, error };
}

export function failedResult(error: unknown): IdentityArtistLinksResult {
	return { status: 'failed', links: deepFreeze(emptyLinks()), partial: false, error };
}

/** A failure that is a mistake in the code (a caller's, an injected client's or this
 *  package's), not a provider answer: it surfaces instead of being answered as `failed` or
 *  from a stored copy. */
export function isProgrammingError(error: unknown): boolean {
	return error instanceof TypeError || error instanceof RangeError;
}
