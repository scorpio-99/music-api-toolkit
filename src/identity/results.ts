import { MusicApiError, brandError, deepFreeze, hasErrorBrand } from '../core/internal';
import { IDENTITY_PROVIDER } from './context';
import type { IdentityArtistLinks, IdentityArtistLinksResult } from './types';

// Every result's `links` is deep-frozen (core's `deepFreeze` rule): a stored copy is handed
// to every caller as it is, and a write to it throws instead of changing the next answer.

/** A new object per call: the links of a result are frozen. */
export function emptyLinks(): IdentityArtistLinks {
	return {
		qid: null,
		mbid: null,
		activeSince: null,
		origin: null,
		titles: {},
		homeLanguage: null,
		matchedBy: null,
	};
}

const PARTIAL_SIGNAL = 'PartialLinksSignal';

/**
 * Carries a result whose optional reads failed OUT of `Cache.wrap` as a throw, so that it is
 * not stored (the entry's lifetime would serve it as the complete answer) and so that the
 * failure path, which may answer from a stored complete copy, sees it. The caller still gets
 * the titles. Never reaches a caller of the bridge.
 */
class PartialLinksSignal extends MusicApiError {
	readonly links: IdentityArtistLinks;
	readonly reason: unknown;

	constructor(links: IdentityArtistLinks, reason: unknown) {
		super('identity: an optional read failed', { provider: IDENTITY_PROVIDER, cause: reason });
		this.name = PARTIAL_SIGNAL;
		brandError(this, PARTIAL_SIGNAL);
		this.links = links;
		this.reason = reason;
	}
}

export function partialSignal(links: IdentityArtistLinks, reason: unknown): Error {
	return new PartialLinksSignal(links, reason);
}

/** The links and the failure a partial signal carries, or `null` for any other error. */
export function partialOf(error: unknown): { links: IdentityArtistLinks; reason: unknown } | null {
	if (!hasErrorBrand(error, PARTIAL_SIGNAL)) return null;
	const signal = error as PartialLinksSignal;
	return { links: signal.links, reason: signal.reason };
}

/** `found` or `none`, by whether an item stands behind the links. */
export function answeredResult(links: IdentityArtistLinks): IdentityArtistLinksResult {
	return {
		status: links.qid === null ? 'none' : 'found',
		links: deepFreeze(links),
		partial: false,
	};
}

export function partialResult(links: IdentityArtistLinks, error: unknown): IdentityArtistLinksResult {
	return { status: 'found', links: deepFreeze(links), partial: true, error };
}

/** The last complete copy, answering a lookup that failed or came back partial. */
export function staleResult(
	links: IdentityArtistLinks,
	staleAgeMs: number,
	error: unknown,
): IdentityArtistLinksResult {
	return { status: 'found', links: deepFreeze(links), partial: false, stale: true, staleAgeMs, error };
}

/** A partial result of the same item as a stored complete copy: the titles just read stay
 *  (they are never replaced by older ones), and only the fields the failed reads may have
 *  left `null` are taken from the copy. */
export function filledFromCopy(
	fresh: IdentityArtistLinks,
	copy: IdentityArtistLinks,
	staleAgeMs: number,
	error: unknown,
): IdentityArtistLinksResult {
	let origin = fresh.origin ?? copy.origin;
	// The country was read but its label was not: the copy's label of the same country.
	if (origin !== null && origin.label === null && copy.origin?.qid === origin.qid) origin = copy.origin;
	const links: IdentityArtistLinks = {
		...fresh,
		mbid: fresh.mbid ?? copy.mbid,
		activeSince: fresh.activeSince ?? copy.activeSince,
		origin,
	};
	return { status: 'found', links: deepFreeze(links), partial: true, stale: true, staleAgeMs, error };
}

export function failedResult(error: unknown): IdentityArtistLinksResult {
	return { status: 'failed', links: deepFreeze(emptyLinks()), partial: false, error };
}
