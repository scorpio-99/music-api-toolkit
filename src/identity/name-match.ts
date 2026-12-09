import { foldName, neverStale } from '../core/index';
import { isWikidataQid, wikidataStringOf, type WikidataReadOptions } from '../wikidata/index';
import {
	APPLE_ARTIST_ID_PROPERTY,
	MUSICBRAINZ_ARTIST_ID_PROPERTY,
	PartialLinksSignal,
	answeredResult,
	failedResult,
	hostOfError,
	messageOfError,
	partialResult,
	partialSignal,
	type IdentityContext,
} from './context';
import { readEntityDetails } from './entity-details';
import { nameMatchKey } from './keys';
import type { IdentityArtistLinks, IdentityArtistLinksResult } from './types';

const NAME_SEARCH_LIMIT = 7;
/** Exact-name candidates whose claims are read. More of them and the name is too common to
 *  tell one act from the unread rest. */
const MAX_EXACT_CANDIDATES = 5;

async function claimStrings(
	context: IdentityContext,
	qid: string,
	property: string,
	read: WikidataReadOptions,
): Promise<string[]> {
	const claims = await context.wikidata.getClaims(qid, property, read);
	const values: string[] = [];
	for (const claim of claims) {
		const value = wikidataStringOf(claim.value);
		if (value !== null) values.push(value);
	}
	return values;
}

/**
 * The LAST resort for an artist no identifier reaches: the one Wikidata item whose label,
 * matched text or alias IS the artist name (under `foldName`: case, diacritics, outer
 * whitespace) and that is a music act. Deliberately narrow, because no biography beats a
 * wrong one:
 *   - a MusicBrainz artist id (P434) marks the music act; no class hierarchy is walked;
 *   - EXACTLY ONE candidate may carry one — two namesake acts give `null`, and so do more
 *     exact-name items than are read;
 *   - that item must not list Apple ids (P2850) without this one: it is then another artist's.
 * `null` = no acceptable item. Rejects when the search or a claims read did not answer: that
 * is no verdict. The claims reads reject on a failure whatever the Wikidata cache holds, so
 * the guard never passes on a remembered "no such statement".
 */
async function findNameMatchedQid(
	context: IdentityContext,
	appleArtistId: string,
	name: string,
	read: WikidataReadOptions,
): Promise<string | null> {
	const wanted = foldName(name);
	if (wanted === '') return null;
	const found = await context.wikidata.searchEntities(name, {
		language: context.labelLanguages[0] ?? 'en',
		limit: NAME_SEARCH_LIMIT,
		priority: read.priority,
	});
	const candidates: string[] = [];
	for (const candidate of found) {
		if (!isWikidataQid(candidate.qid) || candidates.includes(candidate.qid)) continue;
		const texts = [candidate.label, candidate.matchedText, ...candidate.aliases];
		if (texts.some((text) => typeof text === 'string' && foldName(text) === wanted)) {
			candidates.push(candidate.qid);
		}
	}
	if (candidates.length === 0 || candidates.length > MAX_EXACT_CANDIDATES) return null;

	const mbids = await Promise.all(
		candidates.map((qid) => claimStrings(context, qid, MUSICBRAINZ_ARTIST_ID_PROPERTY, read)),
	);
	const acts = candidates.filter((_, index) => (mbids[index]?.length ?? 0) > 0);
	const act = acts[0];
	if (act === undefined || acts.length !== 1) return null;
	// An item without any Apple id passes, and so does one that lists the asked id (the search
	// index may lag behind the statement).
	const appleIds = await claimStrings(context, act, APPLE_ARTIST_ID_PROPERTY, read);
	return appleIds.length > 0 && !appleIds.includes(appleArtistId) ? null : act;
}

/**
 * The links of the name-matched item, on their own short-lived key — never an identifier
 * key, so no call without the name match can read a guess. The key carries the folded name:
 * a verdict answers for the name it was reached with and for no other spelling. `null` = the
 * guard answered "no acceptable item" (a stored verdict). The item's own P434 stays out: a
 * guess must never feed an identity match elsewhere. An expired guess answers nothing, not
 * even a failure.
 */
export async function resolveByName(
	context: IdentityContext,
	appleArtistId: string,
	name: string,
	read: WikidataReadOptions,
): Promise<IdentityArtistLinksResult | null> {
	try {
		const links = await context.cache.wrap<IdentityArtistLinks | null>(
			nameMatchKey(context.configTag, appleArtistId, foldName(name)),
			context.nameMatchTtlMs,
			async () => {
				const qid = await findNameMatchedQid(context, appleArtistId, name, read);
				if (qid === null) return null;
				context.logger.debug('identity: no identifier route, an item matched by name', {
					appleArtistId,
					qid,
				});
				const entity = await readEntityDetails(context, qid, read, false);
				if (entity.details === null) return null;
				const matched: IdentityArtistLinks = { ...entity.details, mbid: null, matchedBy: 'name' };
				if (!entity.complete) throw partialSignal(matched, entity.error);
				return matched;
			},
			{ refresh: read.refresh === true, staleIfError: neverStale },
		);
		return links === null ? null : answeredResult(links);
	} catch (error) {
		if (error instanceof PartialLinksSignal) return partialResult(error);
		context.logger.warn(
			`identity: the name match for ${appleArtistId} got no answer from ${hostOfError(error)}: ${messageOfError(error)}`,
			{ appleArtistId, host: hostOfError(error), error },
		);
		return failedResult(error);
	}
}

/** A name match stored for THIS name (not a stored "no acceptable item") that is still within
 *  its lifetime. A cache read, no request. */
export async function hasFreshNameMatch(
	context: IdentityContext,
	appleArtistId: string,
	name: string,
): Promise<boolean> {
	try {
		const stored = await context.cache.peek<IdentityArtistLinks | null>(
			nameMatchKey(context.configTag, appleArtistId, foldName(name)),
		);
		return (
			stored !== null &&
			stored.ageMs < context.nameMatchTtlMs &&
			isWikidataQid(stored.value?.wikidataQid)
		);
	} catch {
		return false;
	}
}
