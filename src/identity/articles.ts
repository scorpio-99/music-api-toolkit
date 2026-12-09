import { isQid } from '../wikidata/index';
import { assertAppleArtistId } from './apple-urls';
import { APPLE_ARTIST_ID_PROPERTY, type IdentityContext } from './context';
import { readOriginQid, selectTitles } from './entity-details';
import { musicBrainzLinksKey } from './keys';
import type { ArtistArticleTitles, ArtistLinks, IdentityReadOptions } from './types';

/** The item a MusicBrainz-enabled resolve stored for this id, whatever its age: an artist
 *  once resolved in full then shows the same data in a list. A cache read, no request. */
async function storedBridgedQid(context: IdentityContext, appleArtistId: string): Promise<string | null> {
	try {
		const stored = await context.cache.peek<ArtistLinks | null>(
			musicBrainzLinksKey(context.configTag, context.storefrontTag, appleArtistId),
		);
		const qid = stored?.value?.wikidataQid;
		return isQid(qid) ? qid : null;
	} catch {
		return null;
	}
}

/**
 * The titles-only path for lists and grids: the search, the sitelinks and — only when the
 * item has an article outside `languages`, the one case a home edition can add a title — the
 * origin claim. Never MusicBrainz, never the name match. Every read is the cached one the
 * full resolve shares, so nothing here has a key of its own.
 */
export async function getArticleTitles(
	context: IdentityContext,
	appleArtistId: string | number,
	options: IdentityReadOptions & { knownQid?: string | null } = {},
): Promise<ArtistArticleTitles | null> {
	const id = assertAppleArtistId(appleArtistId);
	const { priority } = options;

	let qid = isQid(options.knownQid) ? options.knownQid : null;
	if (qid === null) {
		const hit = await context.wikidata.findEntityByExternalId(APPLE_ARTIST_ID_PROPERTY, id, { priority });
		// An item without any sitelink has no article: answered without a second request.
		if (hit !== null && hit.sitelinkCount <= 0) return null;
		qid = hit === null ? await storedBridgedQid(context, id) : hit.qid;
		if (qid === null) return null;
	}

	const sitelinks = (
		await context.wikidata.getSitelinks([qid], { languages: context.sitelinkLanguages, priority })
	)[qid];
	if (sitelinks === null || sitelinks === undefined) return null;

	const outside = Object.keys(sitelinks.titles).some((language) => !context.languages.includes(language));
	const originQid = outside ? await readOriginQid(context, sitelinks.qid, priority) : null;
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
