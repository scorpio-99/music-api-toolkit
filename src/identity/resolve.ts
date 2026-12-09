import { isMbid, wikidataIdFromRelations } from '../musicbrainz/index';
import { isQid } from '../wikidata/index';
import type { WikimediaRequestPriority } from '../wikimedia/index';
import { appleArtistUrls, assertAppleArtistId } from './apple-urls';
import {
	APPLE_ARTIST_ID_PROPERTY,
	MUSICBRAINZ_ARTIST_ID_PROPERTY,
	PartialLinksSignal,
	answeredResult,
	emptyLinks,
	failedResult,
	hostOfError,
	messageOfError,
	neverStale,
	partialResult,
	type IdentityContext,
} from './context';
import { readEntityDetails, type EntityDetailsRead } from './entity-details';
import {
	entityLinksKey,
	linksKey,
	musicBrainzArtistKey,
	musicBrainzItemKey,
	musicBrainzLinksKey,
} from './keys';
import { hasFreshNameMatch, resolveByName } from './name-match';
import type {
	ArtistLinks,
	ArtistLinksResult,
	IdentityMusicBrainzMode,
	IdentityResolveOptions,
} from './types';

const MUSICBRAINZ_MODES: ReadonlySet<string> = new Set<IdentityMusicBrainzMode>([
	'off',
	'when-unbridged',
	'when-unbridged-or-no-mbid',
]);

interface ComputedLinks {
	links: ArtistLinks;
	/** `false`: an optional read failed; returned to the caller, never stored. */
	complete: boolean;
	error?: unknown;
}

/** What the P2850 search said in THIS call. Unset when the resolve was answered from the
 *  cache or joined a resolve another caller had in flight. */
interface RouteTrace {
	search?: 'hit' | 'none' | 'failed';
}

/** The outcome of a P2850 search this call already ran, handed to the MusicBrainz-enabled
 *  resolve so it is not asked again. */
type SearchPreset = 'none' | { failed: unknown } | undefined;

/** The stored copy with an item behind it, whatever its age. A stored "no item" never
 *  answers a failure: past its lifetime a remembered miss is no evidence. */
async function storedFoundCopy(
	context: IdentityContext,
	key: string,
	qid: string | null,
): Promise<ArtistLinks | null> {
	try {
		const stored = await context.cache.peek<ArtistLinks | null>(key);
		const links = stored?.value;
		if (links === null || links === undefined || !isQid(links.wikidataQid)) return null;
		return qid === null || links.wikidataQid === qid ? links : null;
	} catch {
		return null;
	}
}

/**
 * One cached, joined resolve. A complete result (an item, or a definitive "none") is stored.
 * A partial one and a failure are not — the entry's lifetime would serve them as the complete
 * answer. Either is answered by a stored complete copy when there is one, even one past its
 * lifetime; this function decides that itself (`staleIfError` off) because the cache's own
 * fallback cannot tell a stored item from a stored miss.
 */
async function cachedLinks(
	context: IdentityContext,
	key: string,
	subject: string,
	compute: () => Promise<ComputedLinks>,
): Promise<ArtistLinksResult> {
	try {
		const links = await context.cache.wrap<ArtistLinks>(
			key,
			context.linksTtlMs,
			async () => {
				const computed = await compute();
				if (!computed.complete) throw new PartialLinksSignal(computed.links, computed.error);
				return computed.links;
			},
			{ staleIfError: neverStale },
		);
		return answeredResult(links);
	} catch (error) {
		const partial = error instanceof PartialLinksSignal ? error : null;
		const reason: unknown = partial === null ? error : partial.reason;
		const host = hostOfError(reason);
		context.logger.warn(
			`identity: ${partial === null ? 'the lookup' : 'an optional read'} for ${subject} got no answer from ${host}: ${messageOfError(reason)}`,
			{ subject, host, error: reason },
		);
		const stored = await storedFoundCopy(context, key, partial?.links.wikidataQid ?? null);
		if (stored !== null) return answeredResult(stored);
		return partial === null ? failedResult(reason) : partialResult(partial);
	}
}

/** The same shape for an item id already held: no search. */
export async function resolveEntityLinks(
	context: IdentityContext,
	qid: string,
	priority: WikimediaRequestPriority | undefined,
): Promise<ArtistLinksResult> {
	if (!isQid(qid)) throw new TypeError('Expected a Wikidata item id such as "Q42".');
	const result = await cachedLinks(context, entityLinksKey(context.configTag, qid), qid, async () => {
		const read = await readEntityDetails(context, qid, priority);
		if (read.details === null) return { links: emptyLinks(), complete: true };
		return {
			links: { ...read.details, matchedBy: 'known-qid' },
			complete: read.complete,
			error: read.error,
		};
	});
	const answeredBy = result.links.wikidataQid;
	// The asked item redirects (it was merged): the caller's stored id is out of date.
	return answeredBy !== null && answeredBy !== qid ? { ...result, correctedQid: answeredBy } : result;
}

function requireMusicBrainz(context: IdentityContext): NonNullable<IdentityContext['musicbrainz']> {
	if (context.musicbrainz === undefined) {
		throw new TypeError('This `musicBrainz` mode needs a bridge created with a `musicbrainz` client.');
	}
	return context.musicbrainz;
}

/** The MusicBrainz artist behind the Apple URL forms, in ONE batched lookup. When the forms
 *  lead to more than one artist, the first in the order of the URLs wins. */
async function musicBrainzArtistId(context: IdentityContext, appleArtistId: string): Promise<string | null> {
	const musicbrainz = requireMusicBrainz(context);
	return context.cache.wrap<string | null>(
		musicBrainzArtistKey(context.storefrontTag, appleArtistId),
		context.linksTtlMs,
		async () => {
			const ids = await musicbrainz.findArtistIdsByUrls(
				appleArtistUrls(appleArtistId, context.appleStorefronts),
			);
			const first = ids[0];
			return isMbid(first) ? first.toLowerCase() : null;
		},
		{ staleIfError: neverStale },
	);
}

/** MusicBrainz artist → item: the artist's Wikidata relation, else the item that carries the
 *  MBID (P434) — an item carries that far more often than the Apple id. A failed P434 search
 *  rejects, so only its definitive "none" reaches a cacheable miss. */
async function itemOfMusicBrainzArtist(
	context: IdentityContext,
	mbid: string,
	priority: WikimediaRequestPriority | undefined,
): Promise<string | null> {
	const musicbrainz = requireMusicBrainz(context);
	const related = await context.cache.wrap<string | null>(
		musicBrainzItemKey(mbid),
		context.linksTtlMs,
		async () => {
			const relations = await musicbrainz.getArtistUrlRelations(mbid);
			return relations === null ? null : wikidataIdFromRelations(relations);
		},
		{ staleIfError: neverStale },
	);
	if (isQid(related)) return related;
	const match = await context.wikidata.findEntityByExternalId(MUSICBRAINZ_ARTIST_ID_PROPERTY, mbid, {
		priority,
	});
	return match?.qid ?? null;
}

/**
 * The identifier routes for one Apple id: the P2850 search, and — `useMusicBrainz` only —
 * the MusicBrainz URL lookup when the search found no item, ALSO when the search failed (a
 * busy search backend must not block the other identifier route). Rejects unless every route
 * it asked answered: only then is "no item" a statement.
 */
async function computeIdentityLinks(
	context: IdentityContext,
	appleArtistId: string,
	useMusicBrainz: boolean,
	priority: WikimediaRequestPriority | undefined,
	trace: RouteTrace,
	preset: SearchPreset,
): Promise<ComputedLinks> {
	let searchFailure: { error: unknown } | null = null;
	let read: EntityDetailsRead | null = null;
	let matchedBy: ArtistLinks['matchedBy'] = 'apple-id';

	if (preset === 'none') {
		trace.search = 'none';
	} else if (preset !== undefined) {
		trace.search = 'failed';
		searchFailure = { error: preset.failed };
	} else {
		let qid: string | null = null;
		try {
			const hit = await context.wikidata.findEntityByExternalId(
				APPLE_ARTIST_ID_PROPERTY,
				appleArtistId,
				{
					priority,
				},
			);
			qid = hit?.qid ?? null;
			trace.search = qid === null ? 'none' : 'hit';
		} catch (error) {
			trace.search = 'failed';
			if (!useMusicBrainz) throw error;
			searchFailure = { error };
			context.logger.warn(
				`identity: the Apple id search for ${appleArtistId} got no answer from ${hostOfError(error)}, asking MusicBrainz: ${messageOfError(error)}`,
				{ appleArtistId, host: hostOfError(error), error },
			);
		}
		if (qid !== null) read = await readEntityDetails(context, qid, priority);
	}

	let lookedUpMbid: string | null = null;
	let musicBrainzAsked = false;
	// No item: the search found none, failed, or named an item that no longer exists.
	if ((read === null || read.details === null) && useMusicBrainz) {
		lookedUpMbid = await musicBrainzArtistId(context, appleArtistId);
		musicBrainzAsked = true;
		const qid =
			lookedUpMbid === null ? null : await itemOfMusicBrainzArtist(context, lookedUpMbid, priority);
		if (qid !== null) {
			read = await readEntityDetails(context, qid, priority);
			matchedBy = 'musicbrainz';
		}
	}

	if (read === null || read.details === null) {
		// MusicBrainz answered "none" but the search never answered: not a statement.
		if (searchFailure !== null) throw searchFailure.error;
		return { links: { ...emptyLinks(), mbid: lookedUpMbid }, complete: true };
	}

	// The item's own P434 is curated and wins; the URL lookup is the fallback.
	let mbid = read.details.mbid ?? lookedUpMbid;
	let complete = read.complete;
	let error = read.error;
	// The item is known but carries no P434: MusicBrainz is then the only MBID source. One
	// lookup, and its failure costs the MBID alone, never the titles.
	if (mbid === null && useMusicBrainz && !musicBrainzAsked) {
		try {
			mbid = await musicBrainzArtistId(context, appleArtistId);
		} catch (lookupError) {
			if (complete) error = lookupError;
			complete = false;
		}
	}
	return { links: { ...read.details, mbid, matchedBy }, complete, error };
}

function resolveIdentity(
	context: IdentityContext,
	appleArtistId: string,
	useMusicBrainz: boolean,
	priority: WikimediaRequestPriority | undefined,
	trace: RouteTrace,
	preset?: SearchPreset,
): Promise<ArtistLinksResult> {
	// Its own entry per MusicBrainz reach: a Wikidata-only miss must not pin "none" for a
	// caller willing to pay the MusicBrainz route.
	const key = useMusicBrainz
		? musicBrainzLinksKey(context.configTag, context.storefrontTag, appleArtistId)
		: linksKey(context.configTag, appleArtistId);
	return cachedLinks(context, key, appleArtistId, () =>
		computeIdentityLinks(context, appleArtistId, useMusicBrainz, priority, trace, preset),
	);
}

/** The name as given, trimmed; `''` when there is none. A thunk that throws closes the name
 *  route silently. */
async function readArtistName(source: IdentityResolveOptions['artistName']): Promise<string> {
	try {
		const name = typeof source === 'function' ? await source() : source;
		return typeof name === 'string' ? name.trim() : '';
	} catch {
		return '';
	}
}

/** The identifier routes in the order the mode allows, then — opt-in, and only when the
 *  P2850 search ANSWERED "none" — the guarded name match. */
async function resolveByRoutes(
	context: IdentityContext,
	appleArtistId: string,
	mode: IdentityMusicBrainzMode,
	options: IdentityResolveOptions,
): Promise<ArtistLinksResult> {
	const { priority } = options;
	const nameWanted =
		options.allowNameMatch === true && options.artistName !== undefined && options.artistName !== null;
	const trace: RouteTrace = {};
	/** `undefined`: the name route was not asked in this call. `null`: it gave no result. */
	let byName: ArtistLinksResult | null | undefined;

	/** A failed search says nothing, and asking it once more would only add a wait. Without a
	 *  trace (cached or joined resolve) the search's own cached answer is read. */
	async function searchAnsweredNone(): Promise<boolean> {
		if (trace.search !== undefined) return trace.search === 'none';
		try {
			const hit = await context.wikidata.findEntityByExternalId(
				APPLE_ARTIST_ID_PROPERTY,
				appleArtistId,
				{
					priority,
				},
			);
			return hit === null;
		} catch {
			return false;
		}
	}

	async function askByName(): Promise<ArtistLinksResult | null> {
		const name = await readArtistName(options.artistName);
		return name === '' ? null : resolveByName(context, appleArtistId, name, priority);
	}

	async function withMusicBrainz(preset: SearchPreset): Promise<ArtistLinksResult> {
		// While a name match is fresh, MusicBrainz is not asked: during an outage it would cost
		// its timeout on every call. Checked BEFORE the shared resolve, so a caller without the
		// name match never joins a resolve that skipped MusicBrainz. Once the match expires
		// MusicBrainz is asked first again, and an identifier replaces the guess.
		if (nameWanted && (await hasFreshNameMatch(context, appleArtistId)) && (await searchAnsweredNone())) {
			byName = await askByName();
			if (byName !== null && byName.status === 'found') return byName;
		}
		return resolveIdentity(context, appleArtistId, true, priority, trace, preset);
	}

	let result: ArtistLinksResult;
	if (mode === 'when-unbridged-or-no-mbid') {
		result = await withMusicBrainz(undefined);
	} else {
		result = await resolveIdentity(context, appleArtistId, false, priority, trace);
		// An item the search named is never taken to MusicBrainz in this mode, whether its
		// details answered or not; a named item that no longer exists counts as no item.
		const itemNamed = trace.search === 'hit' && result.status === 'failed';
		if (mode === 'when-unbridged' && result.links.wikidataQid === null && !itemNamed) {
			let preset: SearchPreset;
			if (trace.search === 'none') preset = 'none';
			else if (trace.search === 'failed') preset = { failed: result.error };
			result = await withMusicBrainz(preset);
		}
	}

	if (result.links.wikidataQid === null) {
		if (nameWanted && byName === undefined && (await searchAnsweredNone())) byName = await askByName();
		// A match, or a guard that did not answer. "No acceptable item" leaves what the
		// identifier routes said.
		if (byName !== null && byName !== undefined) result = byName;
	}
	return result;
}

function hasTitles(links: ArtistLinks): boolean {
	return Object.keys(links.titles).length > 0;
}

export async function resolveArtistLinks(
	context: IdentityContext,
	appleArtistId: string | number,
	options: IdentityResolveOptions = {},
): Promise<ArtistLinksResult> {
	const id = assertAppleArtistId(appleArtistId);
	const mode = options.musicBrainz ?? 'off';
	if (!MUSICBRAINZ_MODES.has(mode)) {
		throw new TypeError('`musicBrainz` must be "off", "when-unbridged" or "when-unbridged-or-no-mbid".');
	}
	if (mode !== 'off') requireMusicBrainz(context);

	const knownQid = isQid(options.knownQid) ? options.knownQid : null;
	const known = knownQid === null ? null : await resolveEntityLinks(context, knownQid, options.priority);
	// A stored id is used without any search while it still leads to an article.
	if (known !== null && known.status === 'found' && hasTitles(known.links)) return known;

	const result = await resolveByRoutes(context, id, mode, options);
	if (known === null) return result;
	if (result.links.wikidataQid !== null) {
		// Only an identifier may replace what the caller stored; a guess never does.
		const corrected = result.links.matchedBy !== 'name' && result.links.wikidataQid !== knownQid;
		return corrected ? { ...result, correctedQid: result.links.wikidataQid } : result;
	}
	// The stored item has no article and nothing replaced it: that is an answer only when
	// both sides answered.
	if (known.status === 'failed') return failedResult(known.error);
	if (result.status === 'failed') return result;
	return known;
}
