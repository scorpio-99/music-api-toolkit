import { ParseError, isUuid } from '../core/internal';
import type { MusicBrainzArtistUrlRelation } from './types';

const WIKIDATA_ITEM_URL = /^https?:\/\/(?:www\.)?wikidata\.org\/(?:wiki|entity)\/(Q[1-9]\d*)$/;

/** A MusicBrainz id: a UUID, in either letter case. */
export function isMusicBrainzId(value: unknown): value is string {
	return isUuid(value);
}

/** An ok answer that is not the document asked for: read as "none", it would be taken for a
 *  statement about the artist. */
function malformedAnswer(message: string, entity: 'url' | 'artist'): ParseError {
	return new ParseError(`musicbrainz: ${message}`, {
		provider: 'musicbrainz',
		url: `https://musicbrainz.org/ws/2/${entity}`,
	});
}

interface UrlLookupEntry {
	resource?: unknown;
	relations?: unknown;
}

/**
 * The artist ids of a URL-lookup answer. The endpoint answers `{ urls: [...] }` when it was
 * asked for several resources and the bare URL entry when it was asked for one; both are
 * read. Ids come back lower-cased, without repeats, ordered by where their URL stands in
 * `askedUrls`. An id that is not a UUID is dropped: a value from a response must never reach
 * a request path or a caller unchecked. Throws `ParseError` for a body of neither shape.
 */
export function parseUrlLookup(data: unknown, askedUrls: readonly string[]): string[] {
	const { urls, resource } = (data ?? {}) as { urls?: unknown; resource?: unknown };
	if (!Array.isArray(urls) && typeof resource !== 'string') {
		throw malformedAnswer('the URL lookup answered without a URL entry', 'url');
	}
	const entries = (Array.isArray(urls) ? urls : [data]) as (UrlLookupEntry | null)[];

	const found: { mbid: string; position: number }[] = [];
	for (const entry of entries) {
		if (typeof entry !== 'object' || entry === null || !Array.isArray(entry.relations)) continue;
		const asked = typeof entry.resource === 'string' ? askedUrls.indexOf(entry.resource) : -1;
		const position = asked === -1 ? askedUrls.length : asked;
		for (const relation of entry.relations as ({ artist?: { id?: unknown } | null } | null)[]) {
			const id = relation?.artist?.id;
			if (isMusicBrainzId(id)) found.push({ mbid: id.toLowerCase(), position });
		}
	}
	// A stable sort: ids of one URL, and ids of URLs the answer does not name, keep their order.
	found.sort((a, b) => a.position - b.position);
	return [...new Set(found.map((entry) => entry.mbid))];
}

/**
 * The URL relations of an artist answer; entries without a type or a target are skipped.
 * Throws `ParseError` for a body without an artist id. The id decides, not `relations`: the
 * API documentation does not say whether an artist without relations carries an empty list or
 * none at all, so a missing list is read as no relations.
 */
export function parseArtistUrlRelations(data: unknown): MusicBrainzArtistUrlRelation[] {
	const { id, relations } = (data ?? {}) as { id?: unknown; relations?: unknown };
	if (!isMusicBrainzId(id)) {
		throw malformedAnswer('the artist lookup answered without an artist', 'artist');
	}
	if (!Array.isArray(relations)) return [];
	const result: MusicBrainzArtistUrlRelation[] = [];
	for (const relation of relations as ({
		type?: unknown;
		ended?: unknown;
		url?: { resource?: unknown } | null;
	} | null)[]) {
		const type = relation?.type;
		const url = relation?.url?.resource;
		if (typeof type !== 'string' || type === '' || typeof url !== 'string' || url === '') continue;
		result.push({ type, url, ended: relation?.ended === true });
	}
	return result;
}

/**
 * The Wikidata item id of the first `wikidata` relation that has not ended, or `null`. The
 * relation TYPE decides, not the look of the URL: a relation of another type may point at an
 * item page as well, and that is not a statement about the artist's own item.
 */
export function wikidataIdFromMusicBrainzRelations(
	relations: readonly MusicBrainzArtistUrlRelation[],
): string | null {
	for (const relation of relations) {
		if (relation.type !== 'wikidata' || relation.ended) continue;
		const match = WIKIDATA_ITEM_URL.exec(relation.url);
		if (match?.[1] !== undefined) return match[1];
	}
	return null;
}
