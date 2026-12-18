// One builder per cache key, shared by writer and reader: with two spellings of a key, a
// version bump moves one side and the other keeps reading the old entries. The shapes are
// internal and may change between releases.

/** FNV-1a, 32 bit, in base 36: a short stable tag for a configuration, not a security hash. */
function shortHash(text: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(36);
}

/** The tag of everything a links entry is shaped by, so two bridges with different settings
 *  on one cache never read each other's entries. Language ORDER counts: it picks the label. */
export function configTag(
	languages: readonly string[],
	homeWikiByCountry: Readonly<Record<string, string>>,
): string {
	const table = Object.entries(homeWikiByCountry)
		.map(([country, edition]) => `${country}=${edition}`)
		.sort()
		.join(',');
	return shortHash(`${languages.join(',')}|${table}`);
}

/** The storefront list decides which URL forms MusicBrainz is asked for. */
export function storefrontTag(storefronts: readonly string[]): string {
	return shortHash(storefronts.join(','));
}

/** A Wikidata-only resolve, complete or a definitive miss. */
export function linksKey(config: string, appleArtistId: string): string {
	return `identity:links:v1:${config}:${appleArtistId}`;
}

/** A MusicBrainz-enabled resolve: its own entry, because a Wikidata-only miss must not pin
 *  "none" for a caller willing to pay the MusicBrainz route. Shared by both modes, so both
 *  must compute the same answer: a `'when-unbridged'` resolve can find an item here too (the
 *  stored Wikidata-only "none" may be older than the search's answer), and it then asks
 *  MusicBrainz for a missing MBID like the other mode. */
export function musicBrainzLinksKey(config: string, storefronts: string, appleArtistId: string): string {
	return `identity:links:v1:${config}:${appleArtistId}:mb:${storefronts}`;
}

export function entityLinksKey(config: string, qid: string): string {
	return `identity:links-qid:v1:${config}:${qid}`;
}

/** Never an identifier key: a call without the name match can then never read a guess.
 *  `foldedName` is the name under `foldName`, the form the guard compares: the verdict is a
 *  statement about that name, and another spelling of the artist must not be answered by it.
 *  Last, because it is free text and may contain the separator. */
export function nameMatchKey(config: string, appleArtistId: string, foldedName: string): string {
	return `identity:name:v1:${config}:${appleArtistId}:${foldedName}`;
}

/** The MusicBrainz artist id behind the Apple URL forms (`null` = none stored). */
export function musicBrainzArtistKey(storefronts: string, appleArtistId: string): string {
	return `identity:mb-artist:v1:${storefronts}:${appleArtistId}`;
}

/** The Wikidata relation of a MusicBrainz artist. */
export function musicBrainzItemKey(mbid: string): string {
	return `identity:mb-item:v1:${mbid}`;
}
