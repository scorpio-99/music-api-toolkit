import type { WikidataReadOptions } from '../wikidata/index';
import { isWikidataQid } from '../wikidata/index';
import { assertAppleArtistId } from './apple-urls';
import { APPLE_ARTIST_ID_PROPERTY, partsReadOf, type IdentityContext } from './context';
import { readOriginQid, readSitelinks, selectTitles } from './entity-details';
import { musicBrainzLinksKey } from './keys';
import type {
	IdentityArticleTitles,
	IdentityArticleTitlesOptions,
	IdentityArtistLinks,
	IdentityReadOptions,
} from './types';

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
		const qid = stored.value?.qid;
		return inBound && isWikidataQid(qid) ? qid : null;
	} catch {
		return null;
	}
}

/** The titles of one item: the sitelinks and — only when the item has an article outside
 *  `languages`, the one case a home edition can add a title — the origin claim. */
async function titlesOfItem(
	context: IdentityContext,
	qid: string,
	read: WikidataReadOptions,
): Promise<IdentityArticleTitles | null> {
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

/**
 * The titles-only path for lists and grids: the search, then the titles of the item. Never
 * MusicBrainz, never the name match.
 *
 * Caches read: the Wikidata client's own entries for the Apple id search, the sitelinks and
 * the P495 / P27 claims (the same entries the full resolve fills, each within its lifetime;
 * every part is read with `staleOnError: 'never'`, so a failed read rejects and an expired
 * entry never answers), and — only when that search answered "no item" — the bridge's
 * MusicBrainz-enabled links entries for this artist, read for their item id alone, within
 * their lifetime or `ttl.maxStaleMs`. Nothing here has a key of its own and nothing is
 * written to the bridge's cache. `refresh` renews the Wikidata reads; the stored item id of a
 * MusicBrainz-enabled entry is used as it is, because this path never asks MusicBrainz.
 */
export async function getArticleTitles(
	context: IdentityContext,
	appleArtistId: string | number,
	options: IdentityArticleTitlesOptions = {},
): Promise<IdentityArticleTitles | null> {
	// The id is checked even when the item is held: a wrong one is a mistake of the caller
	// either way.
	const id = assertAppleArtistId(appleArtistId);
	const read = partsReadOf(options);
	let qid = isWikidataQid(options.knownQid) ? options.knownQid : null;
	if (qid === null) {
		const hit = await context.wikidata.findEntityByExternalId(APPLE_ARTIST_ID_PROPERTY, id, read);
		// An item without any sitelink has no article: answered without a second request.
		// An unknown count (`null`: the `wb-sitelinks` page prop was missing) reads the sitelinks.
		if (hit !== null && hit.sitelinkCount === 0) return null;
		qid = hit === null ? await storedBridgedQid(context, id) : hit.qid;
	}
	return qid === null ? null : titlesOfItem(context, qid, read);
}

/** The titles of an item id already held: no search. */
export async function getEntityArticleTitles(
	context: IdentityContext,
	qid: string,
	options: IdentityReadOptions | undefined,
): Promise<IdentityArticleTitles | null> {
	if (!isWikidataQid(qid)) throw new TypeError('identity: expected a Wikidata item id such as "Q1000001".');
	return titlesOfItem(context, qid, partsReadOf(options));
}
