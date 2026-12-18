import { foldName, isUuid, optionalObject, wordIndexOf } from '../core/internal';
import { argumentFailure } from './arguments';
import type { TicketmasterContext } from './context';
import { compareTicketmasterEventsByStart } from './dates';
import { eventOriginOf } from './events';
import type { TicketmasterEventsApi } from './events';
import { GENRE_RULE_FIELDS, genresConflict } from './genre-conflict';
import type { GenreRulesInput, TicketmasterGenreRules } from './genre-conflict';
import { KM_PER_MILE, ticketmasterDistanceKm } from './geo';
import type {
	TicketmasterArtistEvents,
	TicketmasterArtistEventsOptions,
	TicketmasterArtistRef,
	TicketmasterAttraction,
	TicketmasterAttractionMatch,
	TicketmasterReadOptions,
	TicketmasterEvent,
} from './model';
import { maxItemsOf } from './paging';
import { assertGeoCircle, countryCodeOf, formatTicketmasterDateTime, pinSegment } from './params';
import type { TicketmasterParams } from './params';
import type { TicketmasterRawAttraction, TicketmasterRawCollection } from './raw';
import type { StoreResult } from './store';
import { toTicketmasterAttraction } from './transform';
import { requestOptionsOf } from './transport';
import { TICKETMASTER_TRIBUTE_PATTERN, isTicketmasterTributeAct } from './tribute';

/** Candidates per resolve. Not 10: the window must hold the original behind every tribute
 *  act billing its name, or not even the identity match can find it. A bigger page costs the
 *  same one request. */
const CANDIDATE_PAGE_SIZE = 50;

/** What the keyword fallback stores per name. */
interface KeywordEvents {
	events: readonly TicketmasterEvent[];
	truncated: boolean;
	/** Clock reading when the response arrived; stored with the events (see `EventOrigin`). */
	fetchedAt: number;
}

type NameTier = Exclude<TicketmasterAttractionMatch['matchedBy'], 'musicbrainz'>;
const TIERS: readonly NameTier[] = ['exact-name', 'name-prefix', 'name-contains'];

/** The same act by name: equal after the fold (case, diacritics, outer whitespace), or equal
 *  once a leading "the " is added to or removed from either side. */
export function isSameTicketmasterArtistName(attractionName: string, artistName: string): boolean {
	const attraction = foldName(attractionName);
	const artist = foldName(artistName);
	if (attraction === '' || artist === '') return false;
	return attraction === artist || attraction === `the ${artist}` || artist === `the ${attraction}`;
}

/** The artist's MusicBrainz id, lower-case; `null` for a missing or malformed one (ignored,
 *  not an error). */
function mbidOf(artist: TicketmasterArtistRef): string | null {
	const mbid = typeof artist.mbid === 'string' ? artist.mbid.trim() : undefined;
	return isUuid(mbid) ? mbid.toLowerCase() : null;
}

/** Off contract: a record the API sent without an id. */
function hasId(candidate: TicketmasterAttraction): boolean {
	return typeof candidate.id === 'string' && candidate.id !== '';
}

/** The artist's name as whole words of the candidate's name: at its start (`name-prefix`) or
 *  anywhere else (`name-contains`). Whole words, so "Tide" is not found in "Tidewell" and "Oar"
 *  not in "Boardwalk Revue"; see `wordIndexOf` for scripts written without spaces. */
function tierOf(candidate: TicketmasterAttraction, artistName: string): NameTier | null {
	if (isSameTicketmasterArtistName(candidate.name, artistName)) return 'exact-name';
	const name = foldName(candidate.name);
	const artist = foldName(artistName);
	if (artist === '' || name === '') return null;
	const at = wordIndexOf(name, artist);
	if (at === 0) return 'name-prefix';
	return at > 0 ? 'name-contains' : null;
}

function identityMatch(
	candidates: readonly TicketmasterAttraction[],
	artist: TicketmasterArtistRef,
): TicketmasterAttractionMatch | null {
	const mbid = mbidOf(artist);
	if (mbid === null) return null;
	const attraction = candidates.find((candidate) => hasId(candidate) && candidate.mbids.includes(mbid));
	return attraction === undefined ? null : { attraction, matchedBy: 'musicbrainz' };
}

/** Whether `candidate` provably is another artist: it carries MusicBrainz ids, none of them
 *  `mbid`. */
function isOtherArtist(candidate: TicketmasterAttraction, mbid: string | null): boolean {
	return mbid !== null && candidate.mbids.length > 0 && !candidate.mbids.includes(mbid);
}

/** The candidates a name tier may pick from, before the genre rule: no tribute act, and no
 *  candidate that provably is another artist. */
function nameCandidates(
	candidates: readonly TicketmasterAttraction[],
	artist: TicketmasterArtistRef,
	tributePattern: RegExp | null,
): { candidate: TicketmasterAttraction; tier: NameTier }[] {
	const mbid = mbidOf(artist);
	const eligible: { candidate: TicketmasterAttraction; tier: NameTier }[] = [];
	for (const candidate of candidates) {
		if (isTicketmasterTributeAct(candidate.name, artist.name, tributePattern)) continue;
		if (isOtherArtist(candidate, mbid)) continue;
		const tier = tierOf(candidate, artist.name);
		if (tier !== null) eligible.push({ candidate, tier });
	}
	return eligible;
}

/**
 * The decision of the resolve, as a pure function of the candidates.
 *
 * 1. Identity: the first candidate whose MusicBrainz ids contain `artist.mbid` wins outright,
 *    before any name or genre rule. A namesake's attraction never carries the right id.
 * 2. Otherwise the name tiers (exact, prefix, contains; the artist's name as whole words of
 *    the candidate's) among the candidates that are no tribute act and are not provably
 *    another artist. The first non-empty tier DECIDES; inside it the candidates that
 *    `ticketmasterGenresConflict` with `artist.genres` are dropped, and of the rest the one
 *    with the most upcoming events wins (the touring act, not an inactive namesake).
 * 3. No tier, or the deciding tier emptied by the genre rule: `null`. Never a lower tier and
 *    never the first candidate: the record that names the artist more closely is the evidence
 *    that the looser hits are other acts, and a wrong pick, once kept, delivers another
 *    artist's tour.
 *
 * A candidate without an id (off contract) cannot be a match, but it still takes part:
 * when it is the pick of the deciding tier the answer is `null`, not the best of a lower tier.
 *
 * `genreRules` default to `TICKETMASTER_DEFAULT_GENRE_RULES` (English genre names; see
 * `TicketmasterGenreRules`); `tributePattern` to `TICKETMASTER_TRIBUTE_PATTERN` (`null`:
 * no candidate is treated as a tribute act).
 */
export function matchTicketmasterAttraction(
	candidates: readonly TicketmasterAttraction[],
	artist: TicketmasterArtistRef,
	genreRules?: GenreRulesInput,
	tributePattern: RegExp | null = TICKETMASTER_TRIBUTE_PATTERN,
): TicketmasterAttractionMatch | null {
	const identity = identityMatch(candidates, artist);
	if (identity !== null) return identity;

	const named = nameCandidates(candidates, artist, tributePattern);
	const tier = TIERS.find((entry) => named.some((candidate) => candidate.tier === entry));
	if (tier === undefined) return null;
	let best: TicketmasterAttraction | undefined;
	for (const { candidate, tier: candidateTier } of named) {
		if (candidateTier !== tier) continue;
		if (
			genresConflict(
				artist.genres,
				[candidate.classification?.genre, candidate.classification?.subGenre],
				genreRules,
			)
		) {
			continue;
		}
		if (best === undefined || (candidate.upcomingEventsTotal ?? 0) > (best.upcomingEventsTotal ?? 0)) {
			best = candidate;
		}
	}
	return best !== undefined && hasId(best) ? { attraction: best, matchedBy: tier } : null;
}

/**
 * A keyword hit that is a NAMESAKE's event: at least one lineup entry carries the artist's
 * name and every such entry conflicts with the artist's genres. A name whose resolve rejected
 * every namesake must not get the namesakes' events back through the keyword search. No
 * lineup, or no genres on either side, is unknown and never a mismatch. `genreRules` as on
 * `ticketmasterGenresConflict`; an unknown field of it is a `TypeError`.
 */
export function isTicketmasterNamesakeEvent(
	event: TicketmasterEvent,
	artistName: string,
	artistGenres: readonly string[],
	genreRules?: TicketmasterGenreRules,
): boolean {
	return isNamesakeEvent(
		event,
		artistName,
		artistGenres,
		optionalObject(argumentFailure, 'genreRules', genreRules, GENRE_RULE_FIELDS),
	);
}

/** `isTicketmasterNamesakeEvent` under rules of either form. */
function isNamesakeEvent(
	event: TicketmasterEvent,
	artistName: string,
	artistGenres: readonly string[],
	genreRules: GenreRulesInput,
): boolean {
	const named = event.attractions.filter((attraction) =>
		isSameTicketmasterArtistName(attraction.name, artistName),
	);
	return (
		named.length > 0 &&
		named.every((attraction) =>
			genresConflict(artistGenres, [attraction.genre, attraction.subGenre], genreRules),
		)
	);
}

/** A call argument, so a wrong shape is a `TypeError` before anything is sent. */
function assertArtistRef(artist: TicketmasterArtistRef): void {
	if (typeof artist !== 'object' || artist === null || typeof artist.name !== 'string') {
		throw new TypeError('ticketmaster: an artist needs a `name` string.');
	}
	if (artist.mbid !== undefined && artist.mbid !== null && typeof artist.mbid !== 'string') {
		throw new TypeError('ticketmaster: `artist.mbid` must be a string or null.');
	}
	if (artist.attractionId !== undefined && typeof artist.attractionId !== 'string') {
		throw new TypeError('ticketmaster: `artist.attractionId` must be a string.');
	}
	if (
		artist.genres !== undefined &&
		(!Array.isArray(artist.genres) || artist.genres.some((genre) => typeof genre !== 'string'))
	) {
		throw new TypeError('ticketmaster: `artist.genres` must be an array of strings.');
	}
}

export function createTicketmasterArtistApi(context: TicketmasterContext, events: TicketmasterEventsApi) {
	const { config, transport, store, keys } = context;
	const { now } = config;

	function searchParams(name: string, size: number): TicketmasterParams {
		const params: TicketmasterParams = { locale: config.locale };
		pinSegment(params, config.segmentId);
		params.keyword = name;
		params.size = String(size);
		return params;
	}

	/** The key of a per-name entry: the folded name, so "Nova Lark" and "nova lark " share it. */
	function nameParams(name: string, params: TicketmasterParams): TicketmasterParams {
		return { ...params, keyword: foldName(name) };
	}

	// What is stored is the candidate LIST, never the verdict: the matcher runs on every call
	// with whatever identity the caller holds. Two same-name artists share one request and
	// still get different answers, and a changed rule takes effect at once.
	async function loadCandidates(
		name: string,
		options: TicketmasterReadOptions | undefined,
	): Promise<readonly TicketmasterAttraction[]> {
		const params = searchParams(name, CANDIDATE_PAGE_SIZE);
		const { value } = await store.cached<readonly TicketmasterAttraction[]>(
			// Candidates are stored without images, so the image selection is not in their key.
			keys.key('attraction-candidates', nameParams(name, params)),
			config.ttl.attractionsMs,
			async () => {
				const data = (await transport.get('/attractions.json', params, requestOptionsOf(options))) as
					TicketmasterRawCollection<'attractions', TicketmasterRawAttraction> | null | undefined;
				const raw = Array.isArray(data?._embedded?.attractions) ? data._embedded.attractions : [];
				// A record without an id stays in (as `id: ''`): `matchTicketmasterAttraction` needs to see it.
				return raw
					.filter((attraction) => attraction !== null && typeof attraction === 'object')
					.map((attraction) => ({
						...toTicketmasterAttraction(attraction, { images: 'none' }),
						id: typeof attraction.id === 'string' ? attraction.id : '',
					}));
			},
			{
				kind: 'attraction-candidates',
				refresh: options?.refresh,
				// An artist gains an attraction when a tour is announced: a miss is kept shorter.
				ttlFor: (candidates) =>
					candidates.length === 0 ? config.ttl.attractionMissMs : config.ttl.attractionsMs,
				isMiss: (candidates) => candidates.length === 0,
			},
		);
		return value;
	}

	function knownGenres(artist: TicketmasterArtistRef): readonly string[] | null {
		return Array.isArray(artist.genres) && artist.genres.length > 0 ? artist.genres : null;
	}

	/** The caller's genre source as a promise of an array, whatever it does: a synchronous
	 *  throw becomes a rejection, a plain array is taken as it is, anything that is not an
	 *  array answers "no genres". */
	async function askGenres(artist: TicketmasterArtistRef): Promise<readonly string[]> {
		const source = config.getArtistGenres;
		if (source === undefined) return [];
		const genres: unknown = await source(artist);
		return Array.isArray(genres) ? (genres as readonly string[]) : [];
	}

	/** The resolve, with what the keyword fallback needs of it: the genres it had to ask for
	 *  (`undefined` when it needed none), so the genre source is not asked twice, and the ids of
	 *  the candidates that provably are another artist. */
	async function resolve(
		artist: TicketmasterArtistRef,
		options: TicketmasterReadOptions | undefined,
	): Promise<{
		match: TicketmasterAttractionMatch | null;
		genres?: readonly string[];
		otherIds: ReadonlySet<string>;
	}> {
		const name = artist.name.trim();
		if (name === '') return { match: null, otherIds: new Set() };
		const candidates = await loadCandidates(name, options);

		const named = { ...artist, name };
		const mbid = mbidOf(named);
		const otherIds = new Set(
			candidates.filter((candidate) => isOtherArtist(candidate, mbid)).map(({ id }) => id),
		);
		// Identity needs no genres, so they are not fetched for it.
		const identity = identityMatch(candidates, named);
		if (identity !== null) return { match: identity, otherIds };
		if (nameCandidates(candidates, named, config.tributePattern).length === 0) {
			return { match: null, otherIds };
		}

		// A rejection here REJECTS the resolve: a name-only pick made without the guard is
		// exactly the wrong answer a caller would keep. An empty answer degrades to name-only.
		const genres = knownGenres(artist) ?? (await askGenres(artist));
		return {
			match: matchTicketmasterAttraction(
				candidates,
				{ ...named, genres },
				config.genreRules,
				config.tributePattern,
			),
			genres,
			otherIds,
		};
	}

	async function resolveAttraction(
		artist: TicketmasterArtistRef,
		options?: TicketmasterReadOptions,
	): Promise<TicketmasterAttractionMatch | null> {
		assertArtistRef(artist);
		return (await resolve(artist, options)).match;
	}

	// The keyword search matches titles, venues and descriptions alike, so only events with
	// the artist in their lineup are kept. Stored per NAME, before the genre rule, the scope
	// cut and `maxItems`: one entry serves every asking identity.
	async function loadKeywordEvents(
		name: string,
		options: TicketmasterArtistEventsOptions | undefined,
	): Promise<StoreResult<KeywordEvents>> {
		const pageSize = config.keywordFallbackPageSize;
		const params = { ...searchParams(name, pageSize), sort: 'date,asc' };
		// The same default as the attraction path: upcoming events unless the caller asks for
		// all. The key carries the flag, not the instant (that would make every key unique).
		const upcomingOnly = options?.upcomingOnly !== false;
		const keyParams = nameParams(name, upcomingOnly ? { ...params, '~upcoming': '1' } : params);
		return store.cached<KeywordEvents>(
			keys.imageKey('artist-keyword-events', keyParams),
			config.ttl.eventsMs,
			async () => {
				const batch = await events.fetchEventPage(
					upcomingOnly ? { ...params, startDateTime: formatTicketmasterDateTime(now()) } : params,
					options,
				);
				return {
					fetchedAt: now(),
					events: batch.items.filter((event) =>
						event.attractions.some((attraction) =>
							isSameTicketmasterArtistName(attraction.name, name),
						),
					),
					// ONE page is read. The reported total decides whether the search had more hits
					// than were looked at (records counted as the API sent them, the ones the
					// transform skipped included); without one, a full page is taken to mean more.
					truncated:
						batch.total === undefined ? batch.received >= pageSize : batch.total > batch.received,
				};
			},
			{
				kind: 'artist-keyword-events',
				refresh: options?.refresh,
				// An artist who is not touring rarely changes within hours.
				ttlFor: (found) =>
					found.events.length === 0 ? config.ttl.emptyArtistEventsMs : config.ttl.eventsMs,
				isMiss: (found) => found.events.length === 0,
			},
		);
	}

	// The keyword search is worldwide: the caller's scope is applied here, or a fallback artist
	// leaks a global tour into a scoped list. Both filters hold when both are given, as they do
	// on the attraction path, where both go into the query. An event without coordinates
	// cannot prove it is in range, one without a country code not that it is in the country.
	function inScope(
		event: TicketmasterEvent,
		options: TicketmasterArtistEventsOptions | undefined,
	): boolean {
		const near = options?.near;
		if (near !== undefined) {
			const { latitude, longitude } = event.venue ?? {};
			if (latitude === undefined || longitude === undefined) return false;
			// The same radius the attraction path sends: a whole number of at least 1.
			const radius = Math.max(1, Math.round(near.radius));
			const radiusKm = near.unit === 'miles' ? radius * KM_PER_MILE : radius;
			if (ticketmasterDistanceKm(near, { latitude, longitude }) > radiusKm) {
				return false;
			}
		}
		const country = countryCodeOf(options?.countryCode);
		if (country !== undefined && event.venue?.countryCode?.trim().toUpperCase() !== country) {
			return false;
		}
		return true;
	}

	async function getEventsForArtist(
		artist: TicketmasterArtistRef,
		options?: TicketmasterArtistEventsOptions,
	): Promise<TicketmasterArtistEvents> {
		// Before the first request: the limit and the scope hold on every path, so a wrong one
		// fails them all.
		assertArtistRef(artist);
		const limit = maxItemsOf(options?.maxItems);
		if (options?.near !== undefined) assertGeoCircle(options.near);
		const knownId = artist.attractionId?.trim();
		if (knownId !== undefined && knownId !== '') {
			const list = await events.getEventsByAttraction(knownId, options);
			return { match: null, source: 'known-id', events: list.events, truncated: list.truncated };
		}

		// `refresh` is NOT handed to the resolve: it re-reads the events of this call, never the
		// attraction candidates. Which attraction an artist is does not change with a pull, and
		// re-reading it would cost one more request per artist. The resolve is therefore a plain
		// read here, stored copy and stale answer included; `resolveAttraction` is the method
		// that takes `refresh` for the candidates.
		const { match, genres: askedGenres, otherIds } = await resolve(artist, requestOptionsOf(options));
		if (match !== null) {
			const list = await events.getEventsByAttraction(match.attraction.id, options);
			return { match, source: 'attraction', events: list.events, truncated: list.truncated };
		}

		const name = artist.name.trim();
		if (options?.keywordFallback === false || name === '') {
			return { match: null, source: 'none', events: [], truncated: false };
		}
		return keywordFallback(artist, name, askedGenres, otherIds, limit, options);
	}

	/** The guarded keyword search of `getEventsForArtist` when no attraction resolves: the
	 *  events whose lineup names the artist, without the namesakes' and inside the caller's
	 *  scope, at most `limit` of them. */
	async function keywordFallback(
		artist: TicketmasterArtistRef,
		name: string,
		askedGenres: readonly string[] | undefined,
		otherIds: ReadonlySet<string>,
		limit: number | undefined,
		options: TicketmasterArtistEventsOptions | undefined,
	): Promise<TicketmasterArtistEvents> {
		const loaded = await loadKeywordEvents(name, options);
		// An attraction the resolve told apart by its MusicBrainz id is another artist here too.
		let found = loaded.value.events.filter((event) =>
			event.attractions.some(
				({ id, name: billed }) =>
					isSameTicketmasterArtistName(billed, name) && (id === undefined || !otherIds.has(id)),
			),
		);
		if (found.length > 0) {
			// Best effort here: a failing genre source degrades to "no genres" instead of
			// failing a path that is already the fallback.
			const genres =
				askedGenres ??
				knownGenres(artist) ??
				(await askGenres(artist).catch((): readonly string[] => []));
			found = found.filter(
				(event) =>
					!isNamesakeEvent(event, name, genres, config.genreRules) && inScope(event, options),
			);
		}
		const finished = events
			.finishEvents(found, options, eventOriginOf(loaded))
			.sort(compareTicketmasterEventsByStart);
		// No more than `maxItems` events, and `truncated` when the list was cut. Cut AFTER the
		// sort, so what stays are the next shows.
		const cut = limit !== undefined && finished.length > limit;
		return {
			match: null,
			source: 'keyword',
			events: cut ? finished.slice(0, limit) : finished,
			truncated: loaded.value.truncated || cut,
		};
	}

	return { resolveAttraction, getEventsForArtist };
}
