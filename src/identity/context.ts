import { MusicApiError, type Cache, type Logger, type StaleOnError } from '../core/index';
import type { MusicBrainzClient } from '../musicbrainz/index';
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

/** A new object per call: cached values are shared between callers and must stay untouched. */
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
 * Carries a result whose optional reads failed OUT of `Cache.wrap` as a throw: the only way
 * the cache contract leaves a value unstored. The caller still gets the titles; nothing is
 * kept that the entry's lifetime would then serve as the complete answer.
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

/** What of a call's options every read below it carries: the priority and the refresh. */
export function readOptionsOf(options: IdentityReadOptions | undefined): WikidataReadOptions {
	return { priority: options?.priority, refresh: options?.refresh === true };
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
	if (typeof fields.provider === 'string') return HOST_BY_PROVIDER[fields.provider] ?? fields.provider;
	return 'an unknown host';
}

export function messageOfError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `found` or `none`, by whether an item stands behind the links. */
export function answeredResult(links: IdentityArtistLinks): IdentityArtistLinksResult {
	return { status: links.wikidataQid === null ? 'none' : 'found', links, partial: false };
}

export function partialResult(signal: PartialLinksSignal): IdentityArtistLinksResult {
	return { status: 'found', links: signal.links, partial: true, error: signal.reason };
}

/** The last complete copy, answering a lookup that failed or came back partial. */
export function staleResult(
	links: IdentityArtistLinks,
	staleAgeMs: number,
	error: unknown,
): IdentityArtistLinksResult {
	return { status: 'found', links, partial: false, stale: true, staleAgeMs, error };
}

export function failedResult(error: unknown): IdentityArtistLinksResult {
	return { status: 'failed', links: emptyLinks(), partial: false, error };
}
