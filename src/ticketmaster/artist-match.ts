import { foldName } from '../core/index';
import type { TicketmasterContext } from './context';
import { compareEventsByStart } from './dates';
import type { TicketmasterEventsApi } from './events';
import { genresConflict } from './genre-conflict';
import { KM_PER_MILE, distanceKm } from './geo';
import type {
	TicketmasterArtistEvents,
	TicketmasterArtistEventsOptions,
	TicketmasterArtistRef,
	TicketmasterAttraction,
	TicketmasterAttractionMatch,
	TicketmasterCallOptions,
	TicketmasterEvent,
} from './model';
import { cacheKey } from './params';
import type { TicketmasterParams } from './params';
import type { TicketmasterRawAttraction, TicketmasterRawCollection } from './raw';
import { toTicketmasterAttraction } from './transform';

/** Candidates per resolve. Not 10: the window must hold the original behind every tribute
 *  act billing its name, or not even the identity match can find it. A bigger page costs the
 *  same one request. */
const CANDIDATE_PAGE_SIZE = 50;
const KEYWORD_FALLBACK_PAGE_SIZE = 50;

/** Names a tribute or cover act carries. */
const TRIBUTE_PATTERN =
	/\b(?:tribut\w*|hommage|homage|cover\s?band|the music of|celebrating|celebration of|salute to|in the style of|experience)\b/i;

const MBID_PATTERN = /^[0-9a-f-]{36}$/i;

type NameTier = Exclude<TicketmasterAttractionMatch['matchedBy'], 'musicbrainz'>;
const TIERS: readonly NameTier[] = ['exact-name', 'name-prefix', 'name-contains'];

/** The same act by name: equal after the fold (case, diacritics, outer whitespace), or equal
 *  once a leading "the " is added to or removed from either side. */
export function isSameArtistName(attractionName: string, artistName: string): boolean {
	const attraction = foldName(attractionName);
	const artist = foldName(artistName);
	if (attraction === '' || artist === '') return false;
	return attraction === artist || attraction === `the ${artist}` || artist === `the ${attraction}`;
}

/** A tribute or cover act of `artistName`: its name carries a tribute marker and the asking
 *  artist's own name does not (an act really named "… Experience" still resolves to itself). */
export function isTributeAct(attractionName: string, artistName: string): boolean {
	return TRIBUTE_PATTERN.test(attractionName) && !TRIBUTE_PATTERN.test(artistName);
}

/** The artist's MusicBrainz id, lower-case; `null` for a missing or malformed one (ignored,
 *  not an error). */
function mbidOf(artist: TicketmasterArtistRef): string | null {
	const mbid = artist.mbid?.trim();
	return mbid !== undefined && MBID_PATTERN.test(mbid) ? mbid.toLowerCase() : null;
}

function tierOf(candidate: TicketmasterAttraction, artistName: string): NameTier | null {
	if (isSameArtistName(candidate.name, artistName)) return 'exact-name';
	const name = foldName(candidate.name);
	const artist = foldName(artistName);
	if (artist === '' || name === '') return null;
	if (name.startsWith(artist)) return 'name-prefix';
	if (name.includes(artist)) return 'name-contains';
	return null;
}

function identityMatch(
	candidates: readonly TicketmasterAttraction[],
	artist: TicketmasterArtistRef,
): TicketmasterAttractionMatch | null {
	const mbid = mbidOf(artist);
	if (mbid === null) return null;
	const attraction = candidates.find((candidate) => candidate.mbids.includes(mbid));
	return attraction === undefined ? null : { attraction, matchedBy: 'musicbrainz' };
}

/** The candidates a name tier may pick from, before the genre rule: no tribute act, and no
 *  candidate that provably is another artist (it carries MusicBrainz ids, none the artist's). */
function nameCandidates(
	candidates: readonly TicketmasterAttraction[],
	artist: TicketmasterArtistRef,
): { candidate: TicketmasterAttraction; tier: NameTier }[] {
	const mbid = mbidOf(artist);
	const eligible: { candidate: TicketmasterAttraction; tier: NameTier }[] = [];
	for (const candidate of candidates) {
		if (isTributeAct(candidate.name, artist.name)) continue;
		if (mbid !== null && candidate.mbids.length > 0 && !candidate.mbids.includes(mbid)) continue;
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
 * 2. Otherwise the name tiers (exact, prefix, contains) among the candidates that are no
 *    tribute act, are not provably another artist, and do not `genresConflict` with
 *    `artistGenres`. The first non-empty tier decides; inside it the candidate with the most
 *    upcoming events wins (the touring act, not an inactive namesake).
 * 3. No tier: `null`. Never the first candidate: a wrong pick, once kept, delivers another
 *    artist's tour.
 */
export function matchAttraction(
	candidates: readonly TicketmasterAttraction[],
	artist: TicketmasterArtistRef,
	artistGenres: readonly string[],
): TicketmasterAttractionMatch | null {
	const identity = identityMatch(candidates, artist);
	if (identity !== null) return identity;

	const eligible = nameCandidates(candidates, artist).filter(
		({ candidate }) =>
			!genresConflict(artistGenres, [
				candidate.classification?.genre,
				candidate.classification?.subGenre,
			]),
	);
	for (const tier of TIERS) {
		let best: TicketmasterAttraction | undefined;
		for (const entry of eligible) {
			if (entry.tier !== tier) continue;
			if (
				best === undefined ||
				(entry.candidate.upcomingEventsTotal ?? 0) > (best.upcomingEventsTotal ?? 0)
			) {
				best = entry.candidate;
			}
		}
		if (best !== undefined) return { attraction: best, matchedBy: tier };
	}
	return null;
}

/**
 * A keyword hit that is a NAMESAKE's event: at least one lineup entry carries the artist's
 * name and every such entry conflicts with the artist's genres. A name whose resolve rejected
 * every namesake must not get the namesakes' events back through the keyword search. No
 * lineup, or no genres on either side, is unknown and never a mismatch.
 */
export function isNamesakeEvent(
	event: TicketmasterEvent,
	artistName: string,
	artistGenres: readonly string[],
): boolean {
	const named = event.attractions.filter((attraction) => isSameArtistName(attraction.name, artistName));
	return (
		named.length > 0 &&
		named.every((attraction) => genresConflict(artistGenres, [attraction.genre, attraction.subGenre]))
	);
}

export function createTicketmasterArtistApi(context: TicketmasterContext, events: TicketmasterEventsApi) {
	const { config, transport, store } = context;

	function searchParams(name: string, size: number): TicketmasterParams {
		const params: TicketmasterParams = { locale: config.locale };
		if (config.segmentId !== null && config.segmentId !== '') params.segmentId = config.segmentId;
		params.keyword = name;
		params.size = String(size);
		return params;
	}

	/** The key of a per-name entry: the folded name, so "Nova Lark" and "nova lark " share it. */
	function nameKey(scope: string, name: string, params: TicketmasterParams): string {
		return cacheKey(scope, { ...params, keyword: foldName(name) });
	}

	// What is stored is the candidate LIST, never the verdict: the matcher runs on every call
	// with whatever identity the caller holds. Two same-name artists share one request and
	// still get different answers, and a changed rule takes effect at once.
	async function loadCandidates(
		name: string,
		options: TicketmasterCallOptions | undefined,
	): Promise<TicketmasterAttraction[]> {
		const params = searchParams(name, CANDIDATE_PAGE_SIZE);
		const { value } = await store.cached<TicketmasterAttraction[]>(
			nameKey('attraction-candidates', name, params),
			config.ttl.attractionCandidates,
			async () => {
				const data = (await transport.get('/attractions.json', params, {
					priority: options?.priority,
				})) as TicketmasterRawCollection<'attractions', TicketmasterRawAttraction> | null | undefined;
				const raw = Array.isArray(data?._embedded?.attractions) ? data._embedded.attractions : [];
				return raw
					.filter((attraction) => typeof attraction?.id === 'string' && attraction.id !== '')
					.map((attraction) => toTicketmasterAttraction(attraction, { images: 'none' }));
			},
			{
				refresh: options?.refresh,
				// An artist gains an attraction when a tour is announced: a miss is kept shorter.
				ttlFor: (candidates) =>
					candidates.length === 0 ? config.ttl.attractionMiss : config.ttl.attractionCandidates,
				isMiss: (candidates) => candidates.length === 0,
			},
		);
		return value;
	}

	function knownGenres(artist: TicketmasterArtistRef): readonly string[] | null {
		return artist.genres !== undefined && artist.genres.length > 0 ? artist.genres : null;
	}

	async function resolveAttraction(
		artist: TicketmasterArtistRef,
		options?: TicketmasterCallOptions,
	): Promise<TicketmasterAttractionMatch | null> {
		const name = artist.name.trim();
		if (name === '') return null;
		const candidates = await loadCandidates(name, options);

		// Identity needs no genres, so they are not fetched for it.
		const identity = matchAttraction(candidates, { ...artist, name }, []);
		if (identity?.matchedBy === 'musicbrainz') return identity;
		if (nameCandidates(candidates, { ...artist, name }).length === 0) return null;

		// A rejection here REJECTS the resolve: a name-only pick made without the guard is
		// exactly the wrong answer a caller would keep. An empty answer degrades to name-only.
		const genres =
			knownGenres(artist) ?? (config.getArtistGenres ? await config.getArtistGenres(artist) : []);
		return matchAttraction(candidates, { ...artist, name }, genres);
	}

	// The keyword search matches titles, venues and descriptions alike, so only events with
	// the artist in their lineup are kept. Stored per NAME, before the genre rule and the
	// scope cut: one entry serves every asking identity.
	async function loadKeywordEvents(
		name: string,
		options: TicketmasterArtistEventsOptions | undefined,
	): Promise<{ events: TicketmasterEvent[]; fromNetwork: boolean }> {
		const params = { ...searchParams(name, KEYWORD_FALLBACK_PAGE_SIZE), sort: 'date,asc' };
		const { value, fromNetwork } = await store.cached<TicketmasterEvent[]>(
			nameKey('artist-keyword-events', name, params),
			config.ttl.events,
			async () => {
				const batch = await events.fetchEventPage(params, options?.priority);
				return batch.items.filter((event) =>
					event.attractions.some((attraction) => isSameArtistName(attraction.name, name)),
				);
			},
			{
				refresh: options?.refresh,
				// An artist who is not touring rarely changes within hours.
				ttlFor: (found) => (found.length === 0 ? config.ttl.emptyArtistEvents : config.ttl.events),
			},
		);
		return { events: value, fromNetwork };
	}

	// The keyword search is worldwide: the caller's scope is applied here, or a fallback artist
	// leaks a global tour into a scoped list. An event without coordinates cannot prove it is
	// in range.
	function inScope(
		event: TicketmasterEvent,
		options: TicketmasterArtistEventsOptions | undefined,
	): boolean {
		const near = options?.near;
		if (near !== undefined) {
			const { latitude, longitude } = event.venue ?? {};
			if (latitude === undefined || longitude === undefined) return false;
			const radiusKm = near.unit === 'miles' ? near.radius * KM_PER_MILE : near.radius;
			return distanceKm(near.latitude, near.longitude, latitude, longitude) <= radiusKm;
		}
		if (options?.countryCode !== undefined && options.countryCode !== '') {
			return event.venue?.countryCode?.toUpperCase() === options.countryCode.toUpperCase();
		}
		return true;
	}

	async function getEventsForArtist(
		artist: TicketmasterArtistRef,
		options?: TicketmasterArtistEventsOptions,
	): Promise<TicketmasterArtistEvents> {
		const knownId = artist.attractionId?.trim();
		if (knownId !== undefined && knownId !== '') {
			const list = await events.getEventsByAttraction(knownId, options);
			return { match: null, source: 'known-id', events: list.events, truncated: list.truncated };
		}

		const match = await resolveAttraction(artist, options);
		if (match !== null) {
			const list = await events.getEventsByAttraction(match.attraction.id, options);
			return { match, source: 'attraction', events: list.events, truncated: list.truncated };
		}

		const name = artist.name.trim();
		if (options?.keywordFallback === false || name === '') {
			return { match: null, source: 'none', events: [], truncated: false };
		}

		const loaded = await loadKeywordEvents(name, options);
		let found = loaded.events;
		if (found.length > 0) {
			// Best effort here: a failing genre source degrades to "no genres" instead of
			// failing a path that is already the fallback.
			const genres =
				knownGenres(artist) ??
				(config.getArtistGenres ? await config.getArtistGenres(artist).catch(() => []) : []);
			found = found.filter((event) => !isNamesakeEvent(event, name, genres) && inScope(event, options));
		}
		const finished = events.finishEvents(found, options, loaded.fromNetwork).sort(compareEventsByStart);
		return { match: null, source: 'keyword', events: finished, truncated: false };
	}

	return { resolveAttraction, getEventsForArtist };
}

export type TicketmasterArtistApi = ReturnType<typeof createTicketmasterArtistApi>;
