import { callSafely, deepFreeze, errorMessage, neverStale, staleOnErrorCovers } from '../core/internal';
import { isMusicBrainzId, wikidataIdFromMusicBrainzRelations } from '../musicbrainz/index';
import { isWikidataQid, type WikidataReadOptions } from '../wikidata/index';
import { appleArtistUrls, assertAppleArtistId } from './apple-urls';
import {
	APPLE_ARTIST_ID_PROPERTY,
	IDENTITY_PROVIDER,
	MUSICBRAINZ_ARTIST_ID_PROPERTY,
	musicBrainzReadOf,
	partsReadOf,
	searchReadOf,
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
import { hostOfError, isProgrammingError, warnFailure } from './log';
import { hasFreshNameMatch, resolveByName } from './name-match';
import {
	answeredResult,
	emptyLinks,
	failedResult,
	filledFromCopy,
	partialOf,
	partialResult,
	partialSignal,
	staleResult,
} from './results';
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

/** What the P2850 search answered: the item that carries the Apple id, definitively no item,
 *  or no answer. */
type AppleIdSearch = { readonly qid: string } | 'none' | { readonly failed: unknown };

function isHit(search: AppleIdSearch): search is { readonly qid: string } {
	return typeof search === 'object' && 'qid' in search;
}

function failureOf(search: AppleIdSearch): { readonly failed: unknown } | null {
	return typeof search === 'object' && 'failed' in search ? search : null;
}

/**
 * The P2850 search of one call: asked at most once, by whichever step needs it first, and the
 * same answer for every step after. The Wikidata client caches the answer itself; this keeps a
 * failed search, which it does not cache, from being asked again within the call (a second ask
 * would only add a wait) and keeps every step of the call on one answer.
 */
interface AppleIdSearchStep {
	/** Whether the call has asked it yet. */
	readonly asked: boolean;
	/** `refresh` counts on the first ask only: a link computation asks with the call's
	 *  `refresh`; a route that needs the answer after a resolve the call did not compute itself
	 *  (answered from the cache, or joined to another caller's) asks without it, because the
	 *  resolve that ran has just asked. */
	outcome(refresh: boolean): Promise<AppleIdSearch>;
}

async function askAppleIdSearch(
	context: IdentityContext,
	appleArtistId: string,
	read: WikidataReadOptions,
): Promise<AppleIdSearch> {
	try {
		const hit = await context.wikidata.findEntityByExternalId(
			APPLE_ARTIST_ID_PROPERTY,
			appleArtistId,
			read,
		);
		return hit === null ? 'none' : { qid: hit.qid };
	} catch (error) {
		if (isProgrammingError(error)) throw error;
		return { failed: error };
	}
}

function appleIdSearchStep(
	context: IdentityContext,
	appleArtistId: string,
	read: WikidataReadOptions,
): AppleIdSearchStep {
	let answer: Promise<AppleIdSearch> | undefined;
	return {
		get asked() {
			return answer !== undefined;
		},
		outcome(refresh) {
			answer ??= askAppleIdSearch(context, appleArtistId, refresh ? read : searchReadOf(read));
			return answer;
		},
	};
}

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
		if (stored === null || links === null || links === undefined || !isWikidataQid(links.qid))
			return null;
		// An age that is no number cannot be shown to be inside the bound.
		if (!(stored.ageMs <= context.maxStaleMs) || context.maxStaleMs === 0) return null;
		if (qid !== null && links.qid !== qid) return null;
		return { links, ageMs: Math.max(0, stored.ageMs) };
	} catch {
		return null;
	}
}

/** Tells the caller's `onStale` that a stored copy answers in place of a failure. */
function reportStale(context: IdentityContext, key: string, ageMs: number, error: unknown): void {
	const { onStale } = context;
	if (onStale === undefined) return;
	callSafely(() => onStale({ provider: IDENTITY_PROVIDER, kind: 'links', key, ageMs, error }));
}

/**
 * One cached, joined resolve. A complete result (an item, or a definitive "none") is stored.
 * A partial one and a failure are not — the entry's lifetime would serve them as the complete
 * answer. A failure is answered by a stored complete copy when there is one, even one past
 * its lifetime but no older than `ttl.maxStaleMs`, and the result says so (`stale`,
 * `staleAgeMs`, `onStale`); a partial result keeps its fresh titles and takes only the missing
 * fields from such a copy. This is the ONE place of the bridge and of the Wikidata reads below
 * it where an old copy answers a failure: the cache's own fallback is off everywhere
 * (`neverStale`), because it cannot tell a stored item from a stored miss, and the Wikidata
 * reads are made with `staleOnError: 'never'`. Which lookups it answers is the bridge's
 * `staleOnError`: by default not one made with `refresh`, whose failure or partial result
 * surfaces. A `TypeError` or `RangeError` is a mistake in the code, not an outage: it rejects.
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
		const partial = partialOf(error);
		const reason: unknown = partial === null ? error : partial.reason;
		warnFailure(context, partial === null ? 'the lookup' : 'an optional read', subject, reason);
		if (staleOnErrorCovers(context.staleOnError, refresh)) {
			const stored = await storedFoundCopy(context, key, partial?.links.qid ?? null);
			if (stored !== null) {
				reportStale(context, key, stored.ageMs, reason);
				return partial === null
					? staleResult(stored.links, stored.ageMs, reason)
					: filledFromCopy(partial.links, stored.links, stored.ageMs, reason);
			}
		}
		return partial === null ? failedResult(reason) : partialResult(partial.links, partial.reason);
	}
}

/** The same shape for an item id already held: no search. */
export async function resolveEntityLinks(
	context: IdentityContext,
	qid: string,
	read: WikidataReadOptions,
): Promise<IdentityArtistLinksResult> {
	if (!isWikidataQid(qid)) throw new TypeError('identity: expected a Wikidata item id such as "Q1000001".');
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
	const answeredBy = result.links.qid;
	// The asked item redirects (it was merged): the caller's stored id is out of date.
	return answeredBy !== null && answeredBy !== qid ? { ...result, correctedQid: answeredBy } : result;
}

function requireMusicBrainz(context: IdentityContext): NonNullable<IdentityContext['musicBrainz']> {
	if (context.musicBrainz === undefined) {
		throw new TypeError(
			'identity: this `musicBrainzMode` needs a bridge created with a `musicBrainz` client.',
		);
	}
	return context.musicBrainz;
}

/** The MusicBrainz artist behind the Apple URL forms, in ONE batched lookup. When the forms
 *  lead to more than one artist, the first in the order of the URLs wins. */
async function musicBrainzArtistId(
	context: IdentityContext,
	appleArtistId: string,
	read: WikidataReadOptions,
): Promise<string | null> {
	const musicBrainz = requireMusicBrainz(context);
	return context.cache.wrap<string | null>(
		musicBrainzArtistKey(context.storefrontTag, appleArtistId),
		context.linksTtlMs,
		async () => {
			const ids = await musicBrainz.findArtistIdsByUrls(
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
	const musicBrainz = requireMusicBrainz(context);
	const related = await context.cache.wrap<string | null>(
		musicBrainzItemKey(mbid),
		context.linksTtlMs,
		async () => {
			const relations = await musicBrainz.getArtistUrlRelations(mbid, musicBrainzReadOf(read));
			return relations === null ? null : wikidataIdFromMusicBrainzRelations(relations);
		},
		{ refresh: read.refresh === true, staleIfError: neverStale },
	);
	if (isWikidataQid(related)) return related;
	const match = await context.wikidata.findEntityByExternalId(MUSICBRAINZ_ARTIST_ID_PROPERTY, mbid, read);
	return match?.qid ?? null;
}

/**
 * The identifier routes for one Apple id under `mode`: the P2850 search, and — unless `'off'`
 * — the MusicBrainz URL lookup when the search found no item, ALSO when the search failed (a
 * busy search backend must not block the other identifier route). Both MusicBrainz modes also
 * ask for the MBID of an item the search found without a P434, because they share one entry;
 * `'when-unbridged'` meets such an item here only behind an older stored "none". Rejects unless
 * every route it asked answered: only then is "no item" a statement.
 */
async function computeIdentityLinks(
	context: IdentityContext,
	appleArtistId: string,
	mode: IdentityMusicBrainzMode,
	search: AppleIdSearchStep,
	read: WikidataReadOptions,
): Promise<ComputedLinks> {
	const firstAsk = !search.asked;
	const searched = await search.outcome(read.refresh === true);
	const searchFailure = failureOf(searched);
	if (searchFailure !== null) {
		if (mode === 'off') throw searchFailure.failed;
		// Reported once per call: a failure an earlier step of the call met is reported there.
		if (firstAsk) {
			const host = hostOfError(searchFailure.failed);
			context.logger.warn(
				`identity: the Apple id search for ${appleArtistId} got no answer from ${host}, asking MusicBrainz: ${errorMessage(searchFailure.failed)}`,
				{ subject: appleArtistId, host, error: searchFailure.failed },
			);
		}
	}
	let entity: EntityDetailsRead | null = isHit(searched)
		? await readEntityDetails(context, searched.qid, read)
		: null;
	let matchedBy: IdentityArtistLinks['matchedBy'] = 'apple-id';

	let lookedUpMbid: string | null = null;
	let musicBrainzAsked = false;
	// No item: the search found none, failed, or named an item that no longer exists.
	if ((entity === null || entity.details === null) && mode !== 'off') {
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
		if (searchFailure !== null) throw searchFailure.failed;
		return { links: { ...emptyLinks(), mbid: lookedUpMbid }, complete: true };
	}

	// The item's own P434 is curated and wins; the URL lookup is the fallback.
	let mbid = entity.details.mbid ?? lookedUpMbid;
	let complete = entity.complete;
	let error = entity.error;
	// The item is known but carries no P434: MusicBrainz is then the only MBID source. One
	// lookup, and its failure costs the MBID alone, never the titles.
	if (mbid === null && mode !== 'off' && !musicBrainzAsked) {
		try {
			mbid = await musicBrainzArtistId(context, appleArtistId, read);
		} catch (lookupError) {
			if (complete) error = lookupError;
			complete = false;
		}
	}
	return { links: { ...entity.details, mbid, matchedBy }, complete, error };
}

/** The resolve of one mode, on its own entry: a Wikidata-only miss must not pin "none" for a
 *  caller willing to pay the MusicBrainz route, and a Wikidata-only result, which lacks the
 *  MBID of an item without a P434, must not answer the mode that asks MusicBrainz for it. */
function resolveIdentity(
	context: IdentityContext,
	appleArtistId: string,
	mode: IdentityMusicBrainzMode,
	search: AppleIdSearchStep,
	read: WikidataReadOptions,
): Promise<IdentityArtistLinksResult> {
	const key =
		mode === 'off'
			? linksKey(context.configTag, appleArtistId)
			: musicBrainzLinksKey(context.configTag, context.storefrontTag, appleArtistId);
	return cachedLinks(context, key, appleArtistId, read.refresh === true, () =>
		computeIdentityLinks(context, appleArtistId, mode, search, read),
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

/** The opt-in guess by name for one call: the name is read at most once (a thunk may cost its
 *  caller a request), the guard is asked at most once. */
interface NameRoute {
	/** The call opened the route: `allowNameMatch` and an `artistName`. */
	readonly wanted: boolean;
	/** Whether the call has asked the guard yet. */
	readonly asked: boolean;
	/** A match stored for this call's name is still within its lifetime. */
	hasFreshMatch(): Promise<boolean>;
	/** The guard's verdict, asked once; later calls get the first answer. `mbid`: the
	 *  MusicBrainz artist the identifier routes found for this Apple id, when they found one;
	 *  the guard then refuses every act whose P434 names another. `null`: no name, or no
	 *  acceptable item. */
	verdict(mbid: string | null): Promise<IdentityArtistLinksResult | null>;
}

function nameRouteOf(
	context: IdentityContext,
	appleArtistId: string,
	options: IdentityResolveOptions,
	read: WikidataReadOptions,
): NameRoute {
	let nameRead: Promise<string> | undefined;
	let answer: Promise<IdentityArtistLinksResult | null> | undefined;
	function artistName(): Promise<string> {
		nameRead ??= readArtistName(options.artistName);
		return nameRead;
	}
	async function ask(mbid: string | null): Promise<IdentityArtistLinksResult | null> {
		const name = await artistName();
		return name === '' ? null : resolveByName(context, appleArtistId, name, read, mbid);
	}
	return {
		wanted:
			options.allowNameMatch === true &&
			options.artistName !== undefined &&
			options.artistName !== null,
		get asked() {
			return answer !== undefined;
		},
		async hasFreshMatch() {
			const name = await artistName();
			return name !== '' && (await hasFreshNameMatch(context, appleArtistId, name));
		},
		verdict(mbid) {
			answer ??= ask(mbid);
			return answer;
		},
	};
}

/** The MusicBrainz artist a failed resolve had already found for this Apple id: its result is
 *  empty, but the lookup behind it stored the answer. `null`: none found, or nothing is stored
 *  (`cache: false`, `ttl.linksMs: 0`); the name guard then does not know the artist. */
async function storedMusicBrainzArtist(
	context: IdentityContext,
	appleArtistId: string,
): Promise<string | null> {
	try {
		const stored = await context.cache.peek<string | null>(
			musicBrainzArtistKey(context.storefrontTag, appleArtistId),
		);
		return stored !== null && stored.ageMs < context.linksTtlMs ? stored.value : null;
	} catch {
		return null;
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
	const search = appleIdSearchStep(context, appleArtistId, read);
	const byName = nameRouteOf(context, appleArtistId, options, read);

	/** Whether a name match stored for this call's name may answer in place of MusicBrainz.
	 *  The stored match is keyed by the name, so the name is read here: before MusicBrainz,
	 *  and only while the search is not known to have named an item or failed in this call. */
	async function nameMatchStands(): Promise<boolean> {
		// A refresh asks the identifier routes again; a guess stored earlier answers nothing.
		if (!byName.wanted || read.refresh === true) return false;
		if (search.asked && (await search.outcome(false)) !== 'none') return false;
		if (!(await byName.hasFreshMatch())) return false;
		return (await search.outcome(false)) === 'none';
	}

	async function withMusicBrainz(
		musicBrainzMode: Exclude<IdentityMusicBrainzMode, 'off'>,
	): Promise<IdentityArtistLinksResult> {
		// While a name match is fresh, MusicBrainz is not asked: during an outage it would cost
		// its timeout on every call. Checked BEFORE the shared resolve, so a caller without the
		// name match never joins a resolve that skipped MusicBrainz. Once the match expires
		// MusicBrainz is asked first again, and an identifier replaces the guess. MusicBrainz is
		// not asked, so no MBID is known: the stored guess answers as it is.
		if (await nameMatchStands()) {
			const match = await byName.verdict(null);
			if (match !== null && match.status === 'found') return match;
		}
		return resolveIdentity(context, appleArtistId, musicBrainzMode, search, read);
	}

	/** No item carries the Apple id, as far as this call can tell: the Wikidata-only answer is
	 *  "none" (the search found no item, or the item it named no longer exists), or that
	 *  answer failed and the search did not name an item. A named item whose details did not
	 *  answer is bridged: MusicBrainz is not asked for it. */
	async function isUnbridged(answer: IdentityArtistLinksResult): Promise<boolean> {
		if (answer.status === 'none') return true;
		if (answer.status !== 'failed') return false;
		return !isHit(await search.outcome(false));
	}

	let result: IdentityArtistLinksResult;
	if (mode === 'when-unbridged-or-no-mbid') {
		result = await withMusicBrainz(mode);
	} else {
		result = await resolveIdentity(context, appleArtistId, 'off', search, read);
		if (mode === 'when-unbridged' && (await isUnbridged(result))) result = await withMusicBrainz(mode);
	}

	if (result.links.qid === null && byName.wanted) {
		let match: IdentityArtistLinksResult | null = null;
		if (byName.asked) match = await byName.verdict(null);
		else if ((await search.outcome(false)) === 'none') {
			// A `none` names the MusicBrainz artist of this Apple id when MusicBrainz knew it; a
			// `failed` does not, although the artist may have been found before a later step failed.
			const mbid =
				result.status === 'failed' && mode !== 'off'
					? await storedMusicBrainzArtist(context, appleArtistId)
					: result.links.mbid;
			match = await byName.verdict(mbid);
		}
		// A match, or a guard that did not answer. "No acceptable item" leaves what the
		// identifier routes said.
		if (match !== null) result = match;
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
	const mode = options.musicBrainzMode ?? 'off';
	if (!MUSICBRAINZ_MODES.has(mode)) {
		throw new TypeError(
			'identity: `musicBrainzMode` must be "off", "when-unbridged" or "when-unbridged-or-no-mbid".',
		);
	}
	if (mode !== 'off') requireMusicBrainz(context);
	const read = partsReadOf(options);

	const knownQid = isWikidataQid(options.knownQid) ? options.knownQid : null;
	const known = knownQid === null ? null : await resolveEntityLinks(context, knownQid, read);
	// A stored id is used without any search while it still leads to an article.
	if (known !== null && known.status === 'found' && hasTitles(known.links)) {
		return mode === 'when-unbridged-or-no-mbid' && known.links.mbid === null
			? withLookedUpMbid(context, id, known, read)
			: known;
	}

	// While the item the caller holds exists, a guess by name may not answer in its place: the
	// name may belong to another act.
	const routes = known?.status === 'found' ? { ...options, allowNameMatch: false } : options;
	const result = await resolveByRoutes(context, id, mode, routes, read);
	if (known === null) return result;
	if (result.links.qid !== null) {
		// Only an identifier may replace what the caller stored; a guess never does.
		const corrected = result.links.matchedBy !== 'name' && result.links.qid !== knownQid;
		return corrected ? { ...result, correctedQid: result.links.qid } : result;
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
		warnFailure(context, 'an optional read', appleArtistId, error);
		return { ...known, partial: true, error: known.error ?? error };
	}
}
