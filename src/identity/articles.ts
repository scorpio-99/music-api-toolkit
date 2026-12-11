import { isWikidataQid } from '../wikidata/index';
import { assertAppleArtistId } from './apple-urls';
import { APPLE_ARTIST_ID_PROPERTY, readOptionsOf, type IdentityContext } from './context';
import { readOriginQid, readSitelinks, selectTitles } from './entity-details';
import { musicBrainzLinksKey } from './keys';
import type { IdentityArticleTitles, IdentityArtistLinks, IdentityReadOptions } from './types';

/** The item a MusicBrainz-enabled resolve stored for this id, within the entry's lifetime or
 *  no older than `ttl.maxStaleMs` (the bound a failed resolve is answered within): an artist
 *  once resolved in full then shows the same data in a list. A cache read, no request. */
async function storedBridgedQid(context: IdentityContext, appleArtistId: string): Promise<string | null> {
	try {
		const stored = await context.cache.peek<IdentityArtistLinks | null>(
			musicBrainzLinksKey(context.configTag, context.storefrontTag, appleArtistId),
		);
		if (stored === null) return null;
		// An age that is no number cannot be shown to be inside either bound.
		const inBound = stored.ageMs < context.linksTtlMs || stored.ageMs <= context.maxStaleMs;
		const qid = stored.value?.wikidataQid;
		return inBound && isWikidataQid(qid) ? qid : null;
	} catch {
		return null;
	}
}

/**
 * The titles-only path for lists and grids: the search, the sitelinks and — only when the
 * item has an article outside `languages`, the one case a home edition can add a title — the
 * origin claim. Never MusicBrainz, never the name match.
 *
 * Caches read: the Wikidata client's own entries for the Apple id search, the sitelinks and
 * the P495 / P27 claims (the same entries the full resolve fills, each within its lifetime;
 * a failed read rejects, an expired entry never answers), and — only when that search
 * answered "no item" — the bridge's MusicBrainz-enabled links entry for this artist, read
 * for its item id alone, within its lifetime or `ttl.maxStaleMs`. Nothing here has a key of its own and nothing is
 * written to the bridge's cache. `refresh` renews the Wikidata reads; the stored item id of
 * the MusicBrainz-enabled entry is used as it is, because this path never asks MusicBrainz.
 */
export async function getArticleTitles(
	context: IdentityContext,
	appleArtistId: string | number | null,
	options: IdentityReadOptions & { knownQid?: string | null } = {},
): Promise<IdentityArticleTitles | null> {
	let qid = isWikidataQid(options.knownQid) ? options.knownQid : null;
	if (appleArtistId === null && qid === null) {
		throw new TypeError(
			'identity: without an Apple artist id, `knownQid` must be a Wikidata item id such as "Q42".',
		);
	}
	// An id that is given is checked even when the item is held: a wrong one is a mistake of
	// the caller either way.
	const id = appleArtistId === null ? null : assertAppleArtistId(appleArtistId);
	const read = readOptionsOf(options);

	if (qid === null && id !== null) {
		const hit = await context.wikidata.findEntityByExternalId(APPLE_ARTIST_ID_PROPERTY, id, read);
		// An item without any sitelink has no article: answered without a second request.
		// UNVERIFIED: that the search always carries the `wb-sitelinks` page prop of an item
		// that has sitelinks; the count is 0 also when the prop is missing.
		if (hit !== null && hit.sitelinkCount <= 0) return null;
		qid = hit === null ? await storedBridgedQid(context, id) : hit.qid;
	}
	if (qid === null) return null;

	// An answer that does not mention the item rejects, as in the full resolve: it is no
	// statement that the item has no article.
	const sitelinks = await readSitelinks(context, qid, read);
	if (sitelinks === null) return null;

	const outside = Object.keys(sitelinks.titles).some((language) => !context.languages.includes(language));
	const originQid = outside ? await readOriginQid(context, sitelinks.qid, read) : null;
	const selected = selectTitles(context, sitelinks.titles, originQid);
	if (Object.keys(selected.titles).length === 0) return null;
	// A home edition that is one of `languages` is not reported: it would be known only for
	// the artists whose origin happened to be read.
	const homeLanguage =
		selected.homeLanguage !== null && !context.languages.includes(selected.homeLanguage)
			? selected.homeLanguage
			: null;
	return { qid: sitelinks.qid, titles: selected.titles, homeLanguage };
}
