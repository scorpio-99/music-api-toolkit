import { deepFreeze, neverStale, staleOnErrorCovers } from '../core/internal';
import { isMusicBrainzId, wikidataIdFromMusicBrainzRelations } from '../musicbrainz/index';
import { isWikidataQid, type WikidataReadOptions } from '../wikidata/index';
import { appleArtistUrls, assertAppleArtistId } from './apple-urls';
import {
	APPLE_ARTIST_ID_PROPERTY,
	MUSICBRAINZ_ARTIST_ID_PROPERTY,
	PartialLinksSignal,
	answeredResult,
	emptyLinks,
	failedResult,
	hostOfError,
	isProgrammingError,
	messageOfError,
	musicBrainzReadOf,
	partialResult,
	partialSignal,
	readOptionsOf,
	searchReadOf,
	staleResult,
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
	IdentityArtistLinks,
	IdentityArtistLinksResult,
	IdentityMusicBrainzMode,
	IdentityResolveOptions,
} from './types';

const MUSICBRAINZ_MODES: ReadonlySet<string> = new Set<IdentityMusicBrainzMode>([
	'off',
	'when-unbridged',
	'when-unbridged-or-no-mbid',
]);

interface ComputedLinks {
	links: IdentityArtistLinks;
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

/** The stored copy with an item behind it and its age, up to `maxStaleMs` old: beyond that an
 *  artist's item, titles and ids are no longer a fair answer to "the lookup failed". A stored
 *  "no item" never answers a failure: past its lifetime a remembered miss is no evidence. */
async function storedFoundCopy(
	context: IdentityContext,
	key: string,
	qid: string | null,
): Promise<{ links: IdentityArtistLinks; ageMs: number } | null> {
	try {
		const stored = await context.cache.peek<IdentityArtistLinks | null>(key);
		const links = stored?.value;
		if (stored === null || links === null || links === undefined || !isWikidataQid(links.wikidataQid))
			return null;
		// An age that is no number cannot be shown to be inside the bound.
		if (!(stored.ageMs <= context.maxStaleMs) || context.maxStaleMs === 0) return null;
		if (qid !== null && links.wikidataQid !== qid) return null;
		return { links, ageMs: Math.max(0, stored.ageMs) };
	} catch {
		return null;
	}
}

/** A partial result of the same item as a stored complete copy: the titles just read stay
 *  (they are never replaced by older ones), and only the fields the failed reads may have
 *  left `null` are taken from the copy. */
function filledFromCopy(
	fresh: IdentityArtistLinks,
	copy: IdentityArtistLinks,
	ageMs: number,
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
	return {
		status: 'found',
		links: deepFreeze(links),
		partial: true,
		stale: true,
		staleAgeMs: ageMs,
		error,
	};
}

/**
 * One cached, joined resolve. A complete result (an item, or a definitive "none") is stored.
 * A partial one and a failure are not — the entry's lifetime would serve them as the complete
 * answer. A failure is answered by a stored complete copy when there is one, even one past
 * its lifetime but no older than `ttl.maxStaleMs`, and the result says so (`stale`,
 * `staleAgeMs`); a partial result keeps its fresh titles and takes only the missing fields
 * from such a copy. This is the ONE place of the bridge and of the Wikidata reads below it
 * where an old copy answers a failure: the cache's own fallback is off everywhere
 * (`neverStale`), because it cannot tell a stored item from a stored miss. Which lookups it
 * answers is the bridge's `staleOnError`: by default not one made with `refresh`, whose
 * failure or partial result surfaces. A `TypeError` or `RangeError` is a mistake in the code,
 * not an outage: it rejects.
 */
async function cachedLinks(
	context: IdentityContext,
	key: string,
	subject: string,
	refresh: boolean,
	compute: () => Promise<ComputedLinks>,
): Promise<IdentityArtistLinksResult> {
	try {
		const links = await context.cache.wrap<IdentityArtistLinks>(
			key,
			context.linksTtlMs,
			async () => {
				const computed = await compute();
				if (!computed.complete) throw partialSignal(computed.links, computed.error);
				return deepFreeze(computed.links);
			},
			{ refresh, staleIfError: neverStale },
		);
		return answeredResult(links);
	} catch (error) {
		if (isProgrammingError(error)) throw error;
		const partial = error instanceof PartialLinksSignal ? error : null;
		const reason: unknown = partial === null ? error : partial.reason;
		const host = hostOfError(reason);
		context.logger.warn(
			`identity: ${partial === null ? 'the lookup' : 'an optional read'} for ${subject} got no answer from ${host}: ${messageOfError(reason)}`,
			{ subject, host, error: reason },
		);
		if (staleOnErrorCovers(context.staleOnError, refresh)) {
			const stored = await storedFoundCopy(context, key, partial?.links.wikidataQid ?? null);
			if (stored !== null) {
				return partial === null
					? staleResult(stored.links, stored.ageMs, reason)
					: filledFromCopy(partial.links, stored.links, stored.ageMs, reason);
			}
		}
		return partial === null ? failedResult(reason) : partialResult(partial);
	}
}

/** The same shape for an item id already held: no search. */
export async function resolveEntityLinks(
	context: IdentityContext,
	qid: string,
	read: WikidataReadOptions,
): Promise<IdentityArtistLinksResult> {
	if (!isWikidataQid(qid)) throw new TypeError('identity: expected a Wikidata item id such as "Q42".');
	const result = await cachedLinks(
		context,
		entityLinksKey(context.configTag, qid),
		qid,
		read.refresh === true,
		async () => {
			const entity = await readEntityDetails(context, qid, read);
			if (entity.details === null) return { links: emptyLinks(), complete: true };
			return {
				links: { ...entity.details, matchedBy: 'known-qid' },
				complete: entity.complete,
				error: entity.error,
			};
		},
	);
	const answeredBy = result.links.wikidataQid;
	// The asked item redirects (it was merged): the caller's stored id is out of date.
	return answeredBy !== null && answeredBy !== qid ? { ...result, correctedQid: answeredBy } : result;
}

function requireMusicBrainz(context: IdentityContext): NonNullable<IdentityContext['musicbrainz']> {
	if (context.musicbrainz === undefined) {
		throw new TypeError(
			'identity: this `musicBrainz` mode needs a bridge created with a `musicbrainz` client.',
		);
	}
	return context.musicbrainz;
}

/** The MusicBrainz artist behind the Apple URL forms, in ONE batched lookup. When the forms
 *  lead to more than one artist, the first in the order of the URLs wins. */
async function musicBrainzArtistId(
	context: IdentityContext,
	appleArtistId: string,
	read: WikidataReadOptions,
): Promise<string | null> {
	const musicbrainz = requireMusicBrainz(context);
	return context.cache.wrap<string | null>(
		musicBrainzArtistKey(context.storefrontTag, appleArtistId),
		context.linksTtlMs,
		async () => {
			const ids = await musicbrainz.findArtistIdsByUrls(
				appleArtistUrls(appleArtistId, context.appleStorefronts),
				musicBrainzReadOf(read),
			);
			const first = ids[0];
			return isMusicBrainzId(first) ? first.toLowerCase() : null;
		},
		{ refresh: read.refresh === true, staleIfError: neverStale },
	);
}

/** MusicBrainz artist → item: the artist's Wikidata relation, else the item that carries the
 *  MBID (P434) — an item carries that far more often than the Apple id. A failed P434 search
 *  rejects, so only its definitive "none" reaches a cacheable miss. */
async function itemOfMusicBrainzArtist(
	context: IdentityContext,
	mbid: string,
	read: WikidataReadOptions,
): Promise<string | null> {
	const musicbrainz = requireMusicBrainz(context);
	const related = await context.cache.wrap<string | null>(
		musicBrainzItemKey(mbid),
		context.linksTtlMs,
		async () => {
			const relations = await musicbrainz.getArtistUrlRelations(mbid, musicBrainzReadOf(read));
			return relations === null ? null : wikidataIdFromMusicBrainzRelations(relations);
		},
		{ refresh: read.refresh === true, staleIfError: neverStale },
	);
	if (isWikidataQid(related)) return related;
	const match = await context.wikidata.findEntityByExternalId(MUSICBRAINZ_ARTIST_ID_PROPERTY, mbid, read);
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
	read: WikidataReadOptions,
	trace: RouteTrace,
	preset: SearchPreset,
): Promise<ComputedLinks> {
	let searchFailure: { error: unknown } | null = null;
	let entity: EntityDetailsRead | null = null;
	let matchedBy: IdentityArtistLinks['matchedBy'] = 'apple-id';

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
				read,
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
		if (qid !== null) entity = await readEntityDetails(context, qid, read);
	}

	let lookedUpMbid: string | null = null;
	let musicBrainzAsked = false;
	// No item: the search found none, failed, or named an item that no longer exists.
	if ((entity === null || entity.details === null) && useMusicBrainz) {
		lookedUpMbid = await musicBrainzArtistId(context, appleArtistId, read);
		musicBrainzAsked = true;
		const qid = lookedUpMbid === null ? null : await itemOfMusicBrainzArtist(context, lookedUpMbid, read);
		if (qid !== null) {
			entity = await readEntityDetails(context, qid, read);
			matchedBy = 'musicbrainz';
		}
	}

	if (entity === null || entity.details === null) {
		// MusicBrainz answered "none" but the search never answered: not a statement.
		if (searchFailure !== null) throw searchFailure.error;
		return { links: { ...emptyLinks(), mbid: lookedUpMbid }, complete: true };
	}

	// The item's own P434 is curated and wins; the URL lookup is the fallback.
	let mbid = entity.details.mbid ?? lookedUpMbid;
	let complete = entity.complete;
	let error = entity.error;
	// The item is known but carries no P434: MusicBrainz is then the only MBID source. One
	// lookup, and its failure costs the MBID alone, never the titles.
	if (mbid === null && useMusicBrainz && !musicBrainzAsked) {
		try {
			mbid = await musicBrainzArtistId(context, appleArtistId, read);
		} catch (lookupError) {
			if (complete) error = lookupError;
			complete = false;
		}
	}
	return { links: { ...entity.details, mbid, matchedBy }, complete, error };
}

function resolveIdentity(
	context: IdentityContext,
	appleArtistId: string,
	useMusicBrainz: boolean,
	read: WikidataReadOptions,
	trace: RouteTrace,
	preset?: SearchPreset,
): Promise<IdentityArtistLinksResult> {
	// Its own entry per MusicBrainz reach: a Wikidata-only miss must not pin "none" for a
	// caller willing to pay the MusicBrainz route.
	const key = useMusicBrainz
		? musicBrainzLinksKey(context.configTag, context.storefrontTag, appleArtistId)
		: linksKey(context.configTag, appleArtistId);
	return cachedLinks(context, key, appleArtistId, read.refresh === true, () =>
		computeIdentityLinks(context, appleArtistId, useMusicBrainz, read, trace, preset),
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
	read: WikidataReadOptions,
): Promise<IdentityArtistLinksResult> {
	const nameWanted =
		options.allowNameMatch === true && options.artistName !== undefined && options.artistName !== null;
	const trace: RouteTrace = {};
	/** `undefined`: the name route was not asked in this call. `null`: it gave no result. */
	let byName: IdentityArtistLinksResult | null | undefined;
	let nameRead: Promise<string> | undefined;

	/** The name, read ONCE per call: a thunk may cost its caller a request. */
	function artistName(): Promise<string> {
		nameRead ??= readArtistName(options.artistName);
		return nameRead;
	}

	/** A failed search says nothing, and asking it once more would only add a wait. Without a
	 *  trace (cached or joined resolve) the search's own cached answer is read — never with
	 *  `refresh`: the resolve this call joined has just asked. */
	async function searchAnsweredNone(): Promise<boolean> {
		if (trace.search !== undefined) return trace.search === 'none';
		try {
			const hit = await context.wikidata.findEntityByExternalId(
				APPLE_ARTIST_ID_PROPERTY,
				appleArtistId,
				searchReadOf(read),
			);
			return hit === null;
		} catch {
			return false;
		}
	}

	/** `mbid`: the MusicBrainz artist the identifier routes found for this Apple id, when
	 *  they found one; the guard then refuses every act whose P434 names another. */
	async function askByName(mbid: string | null): Promise<IdentityArtistLinksResult | null> {
		const name = await artistName();
		return name === '' ? null : resolveByName(context, appleArtistId, name, read, mbid);
	}

	/** Whether a name match stored for this call's name may answer in place of MusicBrainz.
	 *  The stored match is keyed by the name, so the name is read here: before MusicBrainz,
	 *  and only once the search is known not to have named an item or failed in this call. */
	async function nameMatchStands(): Promise<boolean> {
		// A refresh asks the identifier routes again; a guess stored earlier answers nothing.
		if (!nameWanted || read.refresh === true) return false;
		if (trace.search !== undefined && trace.search !== 'none') return false;
		const name = await artistName();
		if (name === '' || !(await hasFreshNameMatch(context, appleArtistId, name))) return false;
		return searchAnsweredNone();
	}

	async function withMusicBrainz(preset: SearchPreset): Promise<IdentityArtistLinksResult> {
		// While a name match is fresh, MusicBrainz is not asked: during an outage it would cost
		// its timeout on every call. Checked BEFORE the shared resolve, so a caller without the
		// name match never joins a resolve that skipped MusicBrainz. Once the match expires
		// MusicBrainz is asked first again, and an identifier replaces the guess.
		if (await nameMatchStands()) {
			// MusicBrainz is not asked, so no MBID is known: the stored guess answers as it is.
			byName = await askByName(null);
			if (byName !== null && byName.status === 'found') return byName;
		}
		return resolveIdentity(context, appleArtistId, true, read, trace, preset);
	}

	let result: IdentityArtistLinksResult;
	if (mode === 'when-unbridged-or-no-mbid') {
		result = await withMusicBrainz(undefined);
	} else {
		result = await resolveIdentity(context, appleArtistId, false, read, trace);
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
		if (nameWanted && byName === undefined && (await searchAnsweredNone())) {
			// A `none` names the MusicBrainz artist of this Apple id when MusicBrainz knew it.
			byName = await askByName(result.status === 'none' ? result.links.mbid : null);
		}
		// A match, or a guard that did not answer. "No acceptable item" leaves what the
		// identifier routes said.
		if (byName !== null && byName !== undefined) result = byName;
	}
	return result;
}

function hasTitles(links: IdentityArtistLinks): boolean {
	return Object.keys(links.titles).length > 0;
}

export async function resolveArtistLinks(
	context: IdentityContext,
	appleArtistId: string | number,
	options: IdentityResolveOptions = {},
): Promise<IdentityArtistLinksResult> {
	const id = assertAppleArtistId(appleArtistId);
	const mode = options.musicBrainz ?? 'off';
	if (!MUSICBRAINZ_MODES.has(mode)) {
		throw new TypeError(
			'identity: `musicBrainz` must be "off", "when-unbridged" or "when-unbridged-or-no-mbid".',
		);
	}
	if (mode !== 'off') requireMusicBrainz(context);
	const read = readOptionsOf(options);

	const knownQid = isWikidataQid(options.knownQid) ? options.knownQid : null;
	const known = knownQid === null ? null : await resolveEntityLinks(context, knownQid, read);
	// A stored id is used without any search while it still leads to an article.
	if (known !== null && known.status === 'found' && hasTitles(known.links)) {
		return mode === 'when-unbridged-or-no-mbid' && known.links.mbid === null
			? withLookedUpMbid(context, id, known, read)
			: known;
	}

	const result = await resolveByRoutes(context, id, mode, options, read);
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
	// The MBID the Apple id led to stays with the answer, behind the item's own P434.
	if (known.links.mbid === null && result.links.mbid !== null) {
		return { ...known, links: deepFreeze({ ...known.links, mbid: result.links.mbid }) };
	}
	return known;
}

/** The item a caller holds, without a P434, in the mode that asks MusicBrainz for the MBID of
 *  such an item: the same one cached lookup as without `knownQid`. Its failure costs the MBID
 *  alone (`partial`), never the titles. */
async function withLookedUpMbid(
	context: IdentityContext,
	appleArtistId: string,
	known: IdentityArtistLinksResult,
	read: WikidataReadOptions,
): Promise<IdentityArtistLinksResult> {
	try {
		const mbid = await musicBrainzArtistId(context, appleArtistId, read);
		return mbid === null ? known : { ...known, links: deepFreeze({ ...known.links, mbid }) };
	} catch (error) {
		if (isProgrammingError(error)) throw error;
		context.logger.warn(
			`identity: an optional read for ${appleArtistId} got no answer from ${hostOfError(error)}: ${messageOfError(error)}`,
			{ subject: appleArtistId, host: hostOfError(error), error },
		);
		return { ...known, partial: true, error: known.error ?? error };
	}
}
