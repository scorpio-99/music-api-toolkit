// One builder per cache key, shared by writer and reader: with two spellings of a key, a
// version bump moves one side and the other keeps reading the old entries. A key carries
// everything its value depends on. The shapes are internal and may change between releases.

export function externalIdKey(property: string, value: string): string {
	return `wikidata:ext:v1:${property}:${value}`;
}

/** `editions`: the site filter as sent, sorted, or `all`. */
export function sitelinksKey(editions: string, qid: string): string {
	return `wikidata:sitelinks:v1:${editions}:${qid}`;
}

export function claimsKey(qid: string, property: string): string {
	return `wikidata:claims:v1:${qid}:${property}`;
}

/** `languages` in preference ORDER: the order decides which label answers. */
export function labelKey(languages: readonly string[], qid: string): string {
	return `wikidata:label:v1:${languages.join(',')}:${qid}`;
}

export function genresKey(languages: readonly string[], limit: number, qid: string): string {
	return `wikidata:genres:v1:${languages.join(',')}:${limit}:${qid}`;
}
