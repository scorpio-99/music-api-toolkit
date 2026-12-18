import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../../src/core/index';
import {
	TICKETMASTER_DEFAULT_GENRE_RULES,
	isSameTicketmasterArtistName,
	isTicketmasterNamesakeEvent,
	isTicketmasterTributeAct,
} from '../../src/ticketmaster/index';
import type {
	TicketmasterArtistEventsOptions,
	TicketmasterArtistRef,
	TicketmasterAttraction,
	TicketmasterAttractionMatch,
} from '../../src/ticketmaster/index';
import { matchTicketmasterAttraction as matchWithArtistGenres } from '../../src/ticketmaster/artist-match';
import type { GenreRulesInput } from '../../src/ticketmaster/genre-conflict';
import type { TicketmasterRawAttraction } from '../../src/ticketmaster/raw';
import { toTicketmasterAttraction, toTicketmasterEvent } from '../../src/ticketmaster/transform';
import {
	MBID,
	NOW,
	OTHER_MBID,
	attractionsBody,
	event,
	eventsBody,
	pagelessEventsBody,
	rawAttraction,
	rawEvent,
	rawVenue,
	recordingCache,
	respond,
	settle,
	testClient,
} from './fixtures';
import type { Router } from './fixtures';

/** The matcher with the artist's genres as an argument of their own: the cases below were
 *  written against that form; the matcher reads them from `artist.genres`. */
function matchTicketmasterAttraction(
	candidates: readonly TicketmasterAttraction[],
	artist: TicketmasterArtistRef,
	genres: readonly string[],
	rules?: GenreRulesInput,
	tributePattern?: RegExp | null,
): TicketmasterAttractionMatch | null {
	return matchWithArtistGenres(candidates, { ...artist, genres }, rules, tributePattern);
}

const DAY = 24 * 60 * 60 * 1000;

function genre(name: string, subGenre = name): TicketmasterRawAttraction['classifications'] {
	return [{ primary: true, segment: { name: 'Music' }, genre: { name }, subGenre: { name: subGenre } }];
}

function candidate(
	id: string,
	name: string,
	overrides: Partial<TicketmasterRawAttraction> = {},
): TicketmasterRawAttraction {
	return rawAttraction({ id, name, upcomingEvents: { _total: 0 }, ...overrides });
}

function attractions(...raw: TicketmasterRawAttraction[]): TicketmasterAttraction[] {
	return raw.map((entry) => toTicketmasterAttraction(entry));
}

/** Answers `/attractions.json` with the candidates and `/events.json` with the events. */
function router(candidates: TicketmasterRawAttraction[], events: ReturnType<typeof rawEvent>[] = []): Router {
	return ({ path }) =>
		path === '/attractions.json'
			? respond(200, attractionsBody(candidates))
			: respond(200, eventsBody(events));
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('name rules', () => {
	it('treats a leading "the" on either side, case and diacritics as the same name', () => {
		expect(isSameTicketmasterArtistName('Nova Lark', 'nova lark ')).toBe(true);
		expect(isSameTicketmasterArtistName('The Harbor Lights', 'Harbor Lights')).toBe(true);
		expect(isSameTicketmasterArtistName('Harbor Lights', 'The Harbor Lights')).toBe(true);
		expect(isSameTicketmasterArtistName('Nová Lark', 'Nova Lark')).toBe(true);
		expect(isSameTicketmasterArtistName('Nova Lark Trio', 'Nova Lark')).toBe(false);
		expect(isSameTicketmasterArtistName('', '')).toBe(false);
	});

	it('recognises tribute and cover acts, unless the artist is one itself', () => {
		for (const name of [
			'Nova Lark Tribute',
			'A Tribute to Nova Lark',
			'Hommage an Nova Lark',
			'Nova Lark Coverband',
			'The Music of Nova Lark',
			'Celebrating Nova Lark',
			'Salute to Nova Lark',
			'The Nova Lark Experience',
			'Homage to Nova Lark',
			'A Celebration of Nova Lark',
			'Songs in the Style of Nova Lark',
			'Nova Lark Cover Band',
			'Nova Lark Tributes',
		]) {
			expect(isTicketmasterTributeAct(name, 'Nova Lark'), name).toBe(true);
		}
		expect(isTicketmasterTributeAct('Nova Lark', 'Nova Lark')).toBe(false);
		expect(isTicketmasterTributeAct('The Vexa Lumen Experience', 'The Vexa Lumen Experience')).toBe(
			false,
		);
	});
});

describe('matchTicketmasterAttraction', () => {
	it('picks the original behind eleven tribute-named acts with more upcoming events', () => {
		const tributes = Array.from({ length: 11 }, (_, index) =>
			candidate(`T${String(index)}`, `Nova Lark Tribute Show ${String(index)}`, {
				upcomingEvents: { _total: 40 + index },
			}),
		);
		const original = candidate('A1', 'Nova Lark', { upcomingEvents: { _total: 2 } });
		expect(
			matchTicketmasterAttraction(attractions(...tributes, original), { name: 'Nova Lark' }, []),
		).toMatchObject({
			attraction: { id: 'A1' },
			matchedBy: 'exact-name',
		});
	});

	it('never resolves to a tribute when the original is missing', () => {
		const tributes = attractions(
			candidate('T1', 'Nova Lark Tribute', { upcomingEvents: { _total: 30 } }),
			candidate('T2', 'Nova Lark - The Experience'),
			candidate('T3', 'The Music of Nova Lark'),
		);
		expect(matchTicketmasterAttraction(tributes, { name: 'Nova Lark' }, [])).toBeNull();
	});

	it('resolves an act whose own name carries a tribute marker to itself', () => {
		const list = attractions(candidate('X1', 'The Vexa Lumen Experience'), candidate('X2', 'Vexa Lumen'));
		expect(matchTicketmasterAttraction(list, { name: 'The Vexa Lumen Experience' }, [])).toMatchObject({
			attraction: { id: 'X1' },
			matchedBy: 'exact-name',
		});
	});

	it('matches by MusicBrainz id before any name tier', () => {
		const list = attractions(
			candidate('N1', 'Nova Lark', { upcomingEvents: { _total: 90 } }),
			candidate('N2', 'Nova Lark', {
				upcomingEvents: { _total: 1 },
				externalLinks: { musicbrainz: [{ id: MBID }] },
			}),
		);
		expect(matchTicketmasterAttraction(list, { name: 'Nova Lark', mbid: MBID }, [])).toMatchObject({
			attraction: { id: 'N2' },
			matchedBy: 'musicbrainz',
		});
		// Without the id the name tier takes the busier namesake: the case the id exists for.
		expect(matchTicketmasterAttraction(list, { name: 'Nova Lark' }, [])?.attraction.id).toBe('N1');
	});

	it('reads the id from the url, case-insensitively, and beats even a genre conflict', () => {
		const list = attractions(
			candidate('N2', 'Nova Lark (official)', {
				classifications: genre('Reggae'),
				externalLinks: {
					musicbrainz: [{ url: `https://musicbrainz.org/artist/${MBID.toUpperCase()}` }],
				},
			}),
		);
		expect(
			matchTicketmasterAttraction(list, { name: 'Nova Lark', mbid: MBID.toUpperCase() }, [
				'Hip-Hop/Rap',
			]),
		).toMatchObject({
			attraction: { id: 'N2' },
			matchedBy: 'musicbrainz',
		});
	});

	it('ignores a malformed mbid instead of failing', () => {
		const list = attractions(
			candidate('N1', 'Nova Lark', { externalLinks: { musicbrainz: [{ id: MBID }] } }),
		);
		expect(matchTicketmasterAttraction(list, { name: 'Nova Lark', mbid: 'not-an-id' }, [])).toMatchObject(
			{
				attraction: { id: 'N1' },
				matchedBy: 'exact-name',
			},
		);
	});

	it('prefers exact over prefix over contains', () => {
		const exact = candidate('C1', 'Nova Lark');
		const prefix = candidate('C2', 'Nova Lark & The Quay Band', { upcomingEvents: { _total: 50 } });
		const contains = candidate('C3', 'DJ Nova Lark', { upcomingEvents: { _total: 80 } });
		expect(
			matchTicketmasterAttraction(attractions(contains, prefix, exact), { name: 'Nova Lark' }, []),
		).toMatchObject({
			attraction: { id: 'C1' },
			matchedBy: 'exact-name',
		});
		expect(
			matchTicketmasterAttraction(attractions(contains, prefix), { name: 'Nova Lark' }, []),
		).toMatchObject({
			attraction: { id: 'C2' },
			matchedBy: 'name-prefix',
		});
		expect(matchTicketmasterAttraction(attractions(contains), { name: 'Nova Lark' }, [])).toMatchObject({
			attraction: { id: 'C3' },
			matchedBy: 'name-contains',
		});
	});

	it('counts a "the" prefix on either side as exact', () => {
		expect(
			matchTicketmasterAttraction(
				attractions(candidate('H1', 'The Harbor Lights')),
				{ name: 'Harbor Lights' },
				[],
			)?.matchedBy,
		).toBe('exact-name');
		expect(
			matchTicketmasterAttraction(
				attractions(candidate('H1', 'Harbor Lights')),
				{ name: 'The Harbor Lights' },
				[],
			)?.matchedBy,
		).toBe('exact-name');
	});

	it('breaks a tie inside a tier by the most upcoming events', () => {
		const list = attractions(
			candidate('N1', 'Nova Lark', { upcomingEvents: { _total: 1 } }),
			candidate('N2', 'Nova Lark', { upcomingEvents: { _total: 7 } }),
			candidate('N3', 'Nova Lark', { upcomingEvents: undefined }),
		);
		expect(matchTicketmasterAttraction(list, { name: 'Nova Lark' }, [])?.attraction.id).toBe('N2');
	});

	it('keeps the first of equal upcoming counts: the API answers in relevance order', () => {
		const list = attractions(
			candidate('N1', 'Nova Lark', { upcomingEvents: { _total: 7 } }),
			candidate('N2', 'Nova Lark', { upcomingEvents: { _total: 7 } }),
			candidate('N3', 'Nova Lark', { upcomingEvents: { _total: 7 } }),
		);
		expect(matchTicketmasterAttraction(list, { name: 'Nova Lark' }, [])?.attraction.id).toBe('N1');
		const unknown = attractions(
			candidate('U1', 'Nova Lark', { upcomingEvents: undefined }),
			candidate('U2', 'Nova Lark', { upcomingEvents: { _total: 0 } }),
		);
		expect(matchTicketmasterAttraction(unknown, { name: 'Nova Lark' }, [])?.attraction.id).toBe('U1');
	});

	it('returns null without a tier, never the first candidate', () => {
		const list = attractions(
			candidate('Z1', 'Eastmoor Choir', { upcomingEvents: { _total: 99 } }),
			candidate('Z2', 'Quay Quartet'),
		);
		expect(matchTicketmasterAttraction(list, { name: 'Nova Lark' }, [])).toBeNull();
		expect(matchTicketmasterAttraction([], { name: 'Nova Lark' }, [])).toBeNull();
	});

	it('rejects a same-name candidate with a conflicting classification and keeps one without', () => {
		const rapper = candidate('J1', 'Vexa Lumen', {
			classifications: genre('Hip-Hop/Rap', 'Urban'),
			upcomingEvents: { _total: 20 },
		});
		const unclassified = candidate('J2', 'Vexa Lumen', {
			classifications: undefined,
			upcomingEvents: { _total: 1 },
		});
		expect(
			matchTicketmasterAttraction(attractions(rapper), { name: 'Vexa Lumen' }, ['J-Pop']),
		).toBeNull();
		expect(
			matchTicketmasterAttraction(attractions(rapper, unclassified), { name: 'Vexa Lumen' }, ['J-Pop'])
				?.attraction.id,
		).toBe('J2');
		expect(
			matchTicketmasterAttraction(attractions(rapper, unclassified), { name: 'Vexa Lumen' }, [
				'Hip-Hop/Rap',
			])?.attraction.id,
		).toBe('J1');
		// Umbrella genres and missing genres never reject.
		expect(
			matchTicketmasterAttraction(attractions(rapper), { name: 'Vexa Lumen' }, ['Pop'])?.attraction.id,
		).toBe('J1');
		expect(
			matchTicketmasterAttraction(attractions(rapper), { name: 'Vexa Lumen' }, [])?.attraction.id,
		).toBe('J1');
	});

	it('excludes a candidate that carries a different MusicBrainz id', () => {
		const namesake = candidate('L1', 'Nova Lark', {
			upcomingEvents: { _total: 40 },
			externalLinks: { musicbrainz: [{ id: OTHER_MBID }] },
		});
		const unlinked = candidate('L2', 'Nova Lark', { upcomingEvents: { _total: 2 } });
		expect(
			matchTicketmasterAttraction(attractions(namesake), { name: 'Nova Lark', mbid: MBID }, []),
		).toBeNull();
		expect(
			matchTicketmasterAttraction(
				attractions(namesake, unlinked),
				{ name: 'Nova Lark', mbid: MBID },
				[],
			),
		).toMatchObject({
			attraction: { id: 'L2' },
			matchedBy: 'exact-name',
		});
		// Without an id of the artist's own there is nothing to prove.
		expect(
			matchTicketmasterAttraction(attractions(namesake, unlinked), { name: 'Nova Lark' }, [])
				?.attraction.id,
		).toBe('L1');
	});
});

describe('resolveAttraction', () => {
	it('asks for 50 candidates of the trimmed name, pinned to the segment', async () => {
		const { client, calls } = testClient(router([candidate('A1', 'Nova Lark')]));
		const match = await settle(client.resolveAttraction({ name: '  Nova Lark ' }));
		expect(match?.attraction.id).toBe('A1');
		expect(calls).toHaveLength(1);
		expect(calls[0]?.path).toBe('/attractions.json');
		expect(calls[0]?.params.get('size')).toBe('50');
		expect(calls[0]?.params.get('keyword')).toBe('Nova Lark');
		expect(calls[0]?.params.has('segmentId')).toBe(true);
	});

	it('answers an empty name with null and no request', async () => {
		const { client, calls } = testClient(router([]));
		expect(await settle(client.resolveAttraction({ name: '   ' }))).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it('skips getArtistGenres when the artist brings genres', async () => {
		const getArtistGenres = vi.fn(async () => ['Hip-Hop/Rap']);
		const { client } = testClient(
			router([candidate('J1', 'Vexa Lumen', { classifications: genre('Hip-Hop/Rap') })]),
			{ getArtistGenres },
		);
		expect(await settle(client.resolveAttraction({ name: 'Vexa Lumen', genres: ['J-Pop'] }))).toBeNull();
		expect(getArtistGenres).not.toHaveBeenCalled();
	});

	it('never asks for genres when the identity match answers', async () => {
		const getArtistGenres = vi.fn(async () => ['Jazz']);
		const { client } = testClient(
			router([
				candidate('N1', 'Nova Lark', {
					classifications: genre('Rock'),
					externalLinks: { musicbrainz: [{ id: MBID }] },
				}),
			]),
			{ getArtistGenres },
		);
		const match = await settle(client.resolveAttraction({ name: 'Nova Lark', mbid: MBID }));
		expect(match?.matchedBy).toBe('musicbrainz');
		expect(getArtistGenres).not.toHaveBeenCalled();
	});

	it('never asks for genres when no candidate could match by name', async () => {
		const getArtistGenres = vi.fn(async () => ['Jazz']);
		const { client } = testClient(
			router([candidate('T1', 'Nova Lark Tribute'), candidate('Z1', 'Eastmoor Choir')]),
			{ getArtistGenres },
		);
		expect(await settle(client.resolveAttraction({ name: 'Nova Lark' }))).toBeNull();
		expect(getArtistGenres).not.toHaveBeenCalled();
	});

	it('hands the whole artist reference to getArtistGenres', async () => {
		const getArtistGenres = vi.fn(async () => ['Pop']);
		const { client } = testClient(router([candidate('A1', 'Nova Lark')]), { getArtistGenres });
		const artist = { name: 'Nova Lark', ids: { catalog: '4711' } };
		await settle(client.resolveAttraction(artist));
		expect(getArtistGenres).toHaveBeenCalledWith(artist);
	});

	it('rejects when getArtistGenres rejects, and stores no verdict', async () => {
		const outage = new Error('genre source down');
		const getArtistGenres = vi.fn(async () => ['J-Pop']);
		getArtistGenres.mockRejectedValueOnce(outage);
		const { client, calls } = testClient(
			router([candidate('J1', 'Vexa Lumen', { classifications: genre('Hip-Hop/Rap') })]),
			{ getArtistGenres },
		);
		await expect(settle(client.resolveAttraction({ name: 'Vexa Lumen' }))).rejects.toBe(outage);

		// The next call decides again (with the guard this time) from the stored candidates.
		expect(await settle(client.resolveAttraction({ name: 'Vexa Lumen' }))).toBeNull();
		expect(getArtistGenres).toHaveBeenCalledTimes(2);
		expect(calls).toHaveLength(1);
	});

	it('degrades to name-only when getArtistGenres has nothing', async () => {
		const { client } = testClient(
			router([candidate('J1', 'Vexa Lumen', { classifications: genre('Hip-Hop/Rap') })]),
			{
				getArtistGenres: async () => [],
			},
		);
		expect((await settle(client.resolveAttraction({ name: 'Vexa Lumen' })))?.attraction.id).toBe('J1');
	});

	it('gives two artists with one name ONE candidate request and different matches', async () => {
		const { client, calls } = testClient(
			router([
				candidate('J1', 'Vexa Lumen', {
					classifications: genre('Hip-Hop/Rap'),
					upcomingEvents: { _total: 20 },
				}),
				candidate('J2', 'VEXA LUMEN', {
					classifications: genre('Pop', 'J-Pop'),
					upcomingEvents: { _total: 3 },
				}),
			]),
		);
		const [rapper, singer] = await settle(
			Promise.all([
				client.resolveAttraction({ name: 'Vexa Lumen', genres: ['Hip-Hop/Rap'] }),
				client.resolveAttraction({ name: 'vexa lumen', genres: ['J-Pop'] }),
			]),
		);
		expect(rapper?.attraction.id).toBe('J1');
		expect(singer?.attraction.id).toBe('J2');
		expect(
			await settle(client.resolveAttraction({ name: 'VEXA LUMEN ', genres: ['J-Pop'] })),
		).toMatchObject({
			attraction: { id: 'J2' },
		});
		expect(calls).toHaveLength(1);
	});

	it('stores the candidates without their images', async () => {
		const { client } = testClient(
			router([
				candidate('A1', 'Nova Lark', { images: [{ url: 'https://img.example/a.jpg', width: 2048 }] }),
			]),
		);
		expect((await settle(client.resolveAttraction({ name: 'Nova Lark' })))?.attraction.images).toEqual(
			[],
		);
	});

	it('keeps a non-empty candidate list for 7 days', async () => {
		const { client, calls } = testClient(router([candidate('A1', 'Nova Lark')]));
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		vi.setSystemTime(NOW + 7 * DAY - 1000);
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(1);
		vi.setSystemTime(NOW + 7 * DAY + 1000);
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(2);
	});

	it('keeps an empty candidate list for the miss TTL only', async () => {
		const { client, calls } = testClient(router([]));
		expect(await settle(client.resolveAttraction({ name: 'Nova Lark' }))).toBeNull();
		vi.setSystemTime(NOW + DAY - 1000);
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(1);
		vi.setSystemTime(NOW + DAY + 1000);
		await settle(client.resolveAttraction({ name: 'Nova Lark' }));
		expect(calls).toHaveLength(2);
	});

	it('throws when the candidates cannot be loaded, instead of answering "no match"', async () => {
		const { client } = testClient(() => respond(401, {}));
		await expect(settle(client.resolveAttraction({ name: 'Nova Lark' }))).rejects.toMatchObject({
			status: 401,
		});
	});

	it('keys the candidates by name, never by identity or verdict', async () => {
		const recorded = recordingCache();
		const { client } = testClient(router([candidate('A1', 'Nova Lark')]), { cache: recorded.cache });
		await settle(client.resolveAttraction({ name: 'Nova Lark', mbid: MBID, genres: ['Jazz'] }));
		await settle(client.resolveAttraction({ name: 'nova lark' }));
		expect(new Set(recorded.keys).size).toBe(1);
		expect(recorded.keys[0]).not.toContain(MBID);
		expect(recorded.keys[0]?.toLowerCase()).not.toContain('jazz');
	});
});

describe('isTicketmasterNamesakeEvent', () => {
	const rapShow = event({
		attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Hip-Hop/Rap', 'Urban') })],
	});

	it('is true when every lineup entry with the name conflicts', () => {
		expect(isTicketmasterNamesakeEvent(rapShow, 'Vexa Lumen', ['J-Pop'])).toBe(true);
	});

	it('is false for unknown or umbrella genres, and without a lineup', () => {
		expect(isTicketmasterNamesakeEvent(rapShow, 'Vexa Lumen', [])).toBe(false);
		expect(isTicketmasterNamesakeEvent(rapShow, 'Vexa Lumen', ['Pop'])).toBe(false);
		expect(isTicketmasterNamesakeEvent(rapShow, 'Vexa Lumen', ['Hip-Hop/Rap'])).toBe(false);
		expect(
			isTicketmasterNamesakeEvent(
				event({ attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: undefined })] }),
				'Vexa Lumen',
				['J-Pop'],
			),
		).toBe(false);
		expect(isTicketmasterNamesakeEvent(event({ attractions: [] }), 'Vexa Lumen', ['J-Pop'])).toBe(false);
	});

	it('is false when one entry with the name does not conflict', () => {
		const mixed = event({
			attractions: [
				rawAttraction({ id: 'J1', name: 'Vexa Lumen', classifications: genre('Hip-Hop/Rap') }),
				rawAttraction({ id: 'J2', name: 'VEXA LUMEN', classifications: genre('Pop', 'J-Pop') }),
			],
		});
		expect(isTicketmasterNamesakeEvent(mixed, 'Vexa Lumen', ['J-Pop'])).toBe(false);
	});
});

describe('getEventsForArtist', () => {
	it('goes from the MusicBrainz id to the attraction to its events', async () => {
		const { client, calls } = testClient(
			router(
				[candidate('A1', 'Nova Lark', { externalLinks: { musicbrainz: [{ id: MBID }] } })],
				[rawEvent({ id: 'E1' })],
			),
		);
		const result = await settle(client.getEventsForArtist({ name: 'Nova Lark', mbid: MBID }));
		expect(result).toMatchObject({
			source: 'attraction',
			match: { matchedBy: 'musicbrainz', attraction: { id: 'A1' } },
			truncated: false,
		});
		expect(result.events.map((entry) => entry.id)).toEqual(['E1']);
		expect(calls.map((call) => call.path)).toEqual(['/attractions.json', '/events.json']);
		expect(calls[1]?.params.get('attractionId')).toBe('A1');
		expect(calls[1]?.params.has('keyword')).toBe(false);
	});

	it('skips resolve and fallback for a known attraction id', async () => {
		const { client, calls } = testClient(router([], [rawEvent({ id: 'E1' })]));
		const result = await settle(client.getEventsForArtist({ name: 'Nova Lark', attractionId: 'K77' }));
		expect(result).toMatchObject({ source: 'known-id', match: null });
		expect(calls.map((call) => call.path)).toEqual(['/events.json']);
		expect(calls[0]?.params.get('attractionId')).toBe('K77');

		const empty = testClient(router([], []));
		expect(
			await settle(empty.client.getEventsForArtist({ name: 'Nova Lark', attractionId: 'K77' })),
		).toMatchObject({
			source: 'known-id',
			events: [],
		});
		expect(empty.calls).toHaveLength(1);
	});

	it('returns source "none" without a match when the fallback is off', async () => {
		const { client, calls } = testClient(router([], [rawEvent()]));
		expect(
			await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { keywordFallback: false })),
		).toEqual({
			match: null,
			source: 'none',
			events: [],
			truncated: false,
		});
		expect(calls.map((call) => call.path)).toEqual(['/attractions.json']);
	});

	it('runs the keyword search when only tribute acts resolve', async () => {
		const { client, calls } = testClient(
			router([candidate('T1', 'Nova Lark Tribute')], [rawEvent({ id: 'E1' })]),
		);
		const result = await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(result).toMatchObject({ source: 'keyword', match: null });
		expect(result.events.map((entry) => entry.id)).toEqual(['E1']);
		expect(calls[1]?.params.get('keyword')).toBe('Nova Lark');
		expect(calls[1]?.params.get('sort')).toBe('date,asc');
		expect(calls[1]?.params.get('size')).toBe('50');
	});

	it('keeps only keyword hits with an exact-name attraction', async () => {
		const { client } = testClient(
			router(
				[],
				[
					rawEvent({ id: 'E1', attractions: [rawAttraction({ name: 'Nova Lark' })] }),
					rawEvent({
						id: 'E2',
						name: 'A Night of Nova Lark Songs',
						attractions: [rawAttraction({ name: 'Nova Lark Tribute' })],
					}),
					rawEvent({ id: 'E3', name: 'Nova Lark Fan Meetup', attractions: [] }),
					rawEvent({
						id: 'E4',
						attractions: [
							rawAttraction({ name: 'Quay Quartet' }),
							rawAttraction({ name: 'The Nova Lark' }),
						],
					}),
				],
			),
		);
		const result = await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(result.events.map((entry) => entry.id)).toEqual(['E1', 'E4']);
	});

	it("drops a namesake's events the genre rule rejects and keeps unknown or umbrella ones", async () => {
		const events = [
			rawEvent({
				id: 'RAP',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Hip-Hop/Rap') })],
			}),
			rawEvent({
				id: 'POP',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Rock', 'Pop') })],
			}),
			rawEvent({
				id: 'UNKNOWN',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: undefined })],
			}),
		];
		const guarded = testClient(router([], events), { getArtistGenres: async () => ['J-Pop'] });
		expect(
			(await settle(guarded.client.getEventsForArtist({ name: 'Vexa Lumen' }))).events.map(
				(entry) => entry.id,
			),
		).toEqual(['POP', 'UNKNOWN']);

		const umbrella = testClient(router([], events));
		expect(
			(await settle(umbrella.client.getEventsForArtist({ name: 'Vexa Lumen', genres: ['Pop'] })))
				.events,
		).toHaveLength(3);

		const unguarded = testClient(router([], events));
		expect(
			(await settle(unguarded.client.getEventsForArtist({ name: 'Vexa Lumen' }))).events,
		).toHaveLength(3);
	});

	it('drops the events of an attraction the resolve excluded by its MusicBrainz id', async () => {
		const namesake = candidate('NAMESAKE', 'Nova Lark', {
			externalLinks: { musicbrainz: [{ id: OTHER_MBID }] },
		});
		const unknown = rawAttraction({ id: 'UNKNOWN', name: 'Nova Lark' });
		const events = [
			rawEvent({ id: 'THEIRS', attractions: [namesake] }),
			rawEvent({ id: 'OTHER_ID', attractions: [unknown] }),
			rawEvent({ id: 'BOTH', attractions: [namesake, unknown] }),
		];
		const { client } = testClient(router([namesake], events));
		const result = await settle(client.getEventsForArtist({ name: 'Nova Lark', mbid: MBID }));
		expect(result).toMatchObject({ match: null, source: 'keyword' });
		expect(result.events.map((entry) => entry.id)).toEqual(['OTHER_ID', 'BOTH']);
	});

	it('degrades to "no genres" in the fallback when the genre source fails', async () => {
		const events = [
			rawEvent({
				id: 'RAP',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Hip-Hop/Rap') })],
			}),
		];
		// No candidate could match by name, so the resolve never asks; the fallback does.
		const getArtistGenres = vi.fn(async () => {
			throw new Error('genre source down');
		});
		const { client } = testClient(router([], events), { getArtistGenres });
		const result = await settle(client.getEventsForArtist({ name: 'Vexa Lumen' }));
		expect(getArtistGenres).toHaveBeenCalledTimes(1);
		expect(result.events.map((entry) => entry.id)).toEqual(['RAP']);
	});

	it('serves every asking identity from one stored keyword payload', async () => {
		const events = [
			rawEvent({
				id: 'RAP',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Hip-Hop/Rap') })],
			}),
			rawEvent({
				id: 'JPOP',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Pop', 'J-Pop') })],
			}),
		];
		const { client, calls } = testClient(router([], events));
		const singer = await settle(client.getEventsForArtist({ name: 'Vexa Lumen', genres: ['J-Pop'] }));
		const rapper = await settle(
			client.getEventsForArtist({ name: 'Vexa Lumen', genres: ['Hip-Hop/Rap'] }),
		);
		expect(singer.events.map((entry) => entry.id)).toEqual(['JPOP']);
		expect(rapper.events.map((entry) => entry.id)).toEqual(['RAP']);
		expect(calls.map((call) => call.path)).toEqual(['/attractions.json', '/events.json']);
	});

	it('cuts the fallback to the radius and drops events without coordinates', async () => {
		const events = [
			rawEvent({
				id: 'NEAR',
				venue: rawVenue({ id: 'V1', location: { latitude: '52.52', longitude: '13.40' } }),
			}),
			rawEvent({
				id: 'FAR',
				venue: rawVenue({ id: 'V2', location: { latitude: '48.14', longitude: '11.58' } }),
			}),
			rawEvent({ id: 'NOWHERE', venue: rawVenue({ id: 'V3', location: undefined }) }),
			rawEvent({ id: 'VENUELESS', venue: null }),
		];
		const { client } = testClient(router([], events));
		const near = { latitude: 52.5, longitude: 13.4, radius: 50 };
		expect(
			(await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { near }))).events.map(
				(entry) => entry.id,
			),
		).toEqual(['NEAR']);
		// Berlin to Munich is about 504 km, or 313 miles.
		expect(
			(
				await settle(
					client.getEventsForArtist(
						{ name: 'Nova Lark' },
						{ near: { ...near, radius: 320, unit: 'miles' } },
					),
				)
			).events.map((entry) => entry.id),
		).toEqual(['NEAR', 'FAR']);
		expect(
			(
				await settle(
					client.getEventsForArtist({ name: 'Nova Lark' }, { near: { ...near, radius: 320 } }),
				)
			).events.map((entry) => entry.id),
		).toEqual(['NEAR']);
	});

	it('cuts the fallback to the country', async () => {
		const events = [
			rawEvent({ id: 'DE', venue: rawVenue({ country: { name: 'Germany', countryCode: 'DE' } }) }),
			rawEvent({ id: 'NL', venue: rawVenue({ country: { name: 'Netherlands', countryCode: 'NL' } }) }),
			rawEvent({ id: 'UNKNOWN', venue: rawVenue({ country: undefined }) }),
		];
		const { client } = testClient(router([], events));
		expect(
			(
				await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { countryCode: 'NL' }))
			).events.map((entry) => entry.id),
		).toEqual(['NL']);
		expect((await settle(client.getEventsForArtist({ name: 'Nova Lark' }))).events).toHaveLength(3);
	});

	it('keeps an empty fallback result for 6 h and a filled one for 3 h', async () => {
		const HOUR = 60 * 60 * 1000;
		const empty = testClient(router([], []));
		await settle(empty.client.getEventsForArtist({ name: 'Nova Lark' }));
		vi.setSystemTime(NOW + 5 * HOUR);
		await settle(empty.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(empty.calls.filter((call) => call.path === '/events.json')).toHaveLength(1);
		vi.setSystemTime(NOW + 7 * HOUR);
		await settle(empty.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(empty.calls.filter((call) => call.path === '/events.json')).toHaveLength(2);

		vi.setSystemTime(NOW);
		const filled = testClient(router([], [rawEvent()]));
		await settle(filled.client.getEventsForArtist({ name: 'Nova Lark' }));
		vi.setSystemTime(NOW + 4 * HOUR);
		await settle(filled.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(filled.calls.filter((call) => call.path === '/events.json')).toHaveLength(2);
	});

	it('throws when the fallback search fails, instead of reporting no events', async () => {
		const { client } = testClient(({ path }) =>
			path === '/attractions.json' ? respond(200, attractionsBody([])) : respond(403, {}),
		);
		await expect(settle(client.getEventsForArtist({ name: 'Nova Lark' }))).rejects.toMatchObject({
			status: 403,
		});
	});
});

describe('a candidate without an id', () => {
	const idless = { ...toTicketmasterAttraction(candidate('X', 'Nova Lark')), id: '' };

	it('is never the match, and blocks the lower tiers when it is the pick of its tier', () => {
		const band = attractions(candidate('BAND', 'Nova Lark & Band', { upcomingEvents: { _total: 9 } }));
		expect(matchTicketmasterAttraction([idless, ...band], { name: 'Nova Lark' }, [])).toBeNull();
		// Without the exact-name record the prefix act is the answer.
		expect(matchTicketmasterAttraction(band, { name: 'Nova Lark' }, [])?.attraction.id).toBe('BAND');
	});

	it('loses to a candidate with an id and more upcoming events in the same tier', () => {
		const touring = attractions(candidate('REAL', 'Nova Lark', { upcomingEvents: { _total: 4 } }));
		expect(matchTicketmasterAttraction([idless, ...touring], { name: 'Nova Lark' }, [])).toMatchObject({
			attraction: { id: 'REAL' },
			matchedBy: 'exact-name',
		});
	});

	it('is not an identity match', () => {
		const linked = { ...idless, mbids: [MBID] };
		expect(matchTicketmasterAttraction([linked], { name: 'Someone Else', mbid: MBID }, [])).toBeNull();
	});

	it('reaches the matcher through the client: the resolve answers null', async () => {
		// Off contract: the raw type says every record has an id.
		const withoutId = {
			...candidate('X', 'Nova Lark'),
			id: undefined,
		} as unknown as TicketmasterRawAttraction;
		const { client } = testClient(
			router([withoutId, candidate('BAND', 'Nova Lark & Band', { upcomingEvents: { _total: 9 } })]),
		);
		expect(await settle(client.resolveAttraction({ name: 'Nova Lark' }))).toBeNull();
	});
});

describe('getEventsForArtist: what a call costs', () => {
	it('does not re-fetch the candidates on refresh, while resolveAttraction does', async () => {
		const { client, calls } = testClient(router([candidate('A1', 'Nova Lark')], [rawEvent()]));
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { refresh: true }));
		expect(calls.map((call) => call.path)).toEqual(['/attractions.json', '/events.json', '/events.json']);

		await settle(client.resolveAttraction({ name: 'Nova Lark' }, { refresh: true }));
		expect(calls.filter((call) => call.path === '/attractions.json')).toHaveLength(2);
	});

	it('asks the genre source once when the resolve and the fallback both need it', async () => {
		const getArtistGenres = vi.fn(async () => ['J-Pop']);
		const namesake = candidate('RAPPER', 'Vexa Lumen', { classifications: genre('Hip-Hop/Rap') });
		const events = [
			rawEvent({
				id: 'RAP',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Hip-Hop/Rap') })],
			}),
			rawEvent({
				id: 'JPOP',
				attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Pop', 'J-Pop') })],
			}),
		];
		const { client } = testClient(router([namesake], events), { getArtistGenres });
		const result = await settle(client.getEventsForArtist({ name: 'Vexa Lumen' }));
		expect(result.source).toBe('keyword');
		expect(result.events.map((entry) => entry.id)).toEqual(['JPOP']);
		expect(getArtistGenres).toHaveBeenCalledTimes(1);
	});

	it('rejects when the genre source rejects during the resolve', async () => {
		const { client, calls } = testClient(router([candidate('A1', 'Nova Lark')], [rawEvent()]), {
			getArtistGenres: async () => {
				throw new Error('catalog down');
			},
		});
		await expect(settle(client.getEventsForArtist({ name: 'Nova Lark' }))).rejects.toThrow(
			'catalog down',
		);
		expect(calls.map((call) => call.path)).toEqual(['/attractions.json']);
	});
});

describe('the keyword fallback: one page', () => {
	function hits(count: number): ReturnType<typeof rawEvent>[] {
		return Array.from({ length: count }, (_, index) => rawEvent({ id: `K${String(index)}` }));
	}

	/** `total` 'none': an answer without `page` (off contract). */
	function fallbackRouter(events: ReturnType<typeof rawEvent>[], total?: number | 'none'): Router {
		return ({ path }) =>
			path === '/attractions.json'
				? respond(200, attractionsBody([]))
				: respond(200, total === 'none' ? pagelessEventsBody(events) : eventsBody(events, total));
	}

	it('reports truncated for a full page and for a total beyond the page', async () => {
		const full = testClient(fallbackRouter(hits(50), 400));
		const result = await settle(full.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(result.source).toBe('keyword');
		expect(result.events).toHaveLength(50);
		expect(result.truncated).toBe(true);
		expect(full.calls.at(-1)?.params.get('size')).toBe('50');

		const fullWithoutTotal = testClient(fallbackRouter(hits(50), 'none'));
		expect(
			(await settle(fullWithoutTotal.client.getEventsForArtist({ name: 'Nova Lark' }))).truncated,
		).toBe(true);

		// Fewer records than the total says (junk dropped on the way): still more out there.
		const short = testClient(fallbackRouter(hits(49), 400));
		expect((await settle(short.client.getEventsForArtist({ name: 'Nova Lark' }))).truncated).toBe(true);
	});

	it('reports a complete list as not truncated, and remembers the flag with the list', async () => {
		const complete = testClient(fallbackRouter(hits(49), 49));
		expect((await settle(complete.client.getEventsForArtist({ name: 'Nova Lark' }))).truncated).toBe(
			false,
		);
		const bare = testClient(fallbackRouter(hits(3), 'none'));
		expect((await settle(bare.client.getEventsForArtist({ name: 'Nova Lark' }))).truncated).toBe(false);
		// A full page whose total says it is all there is.
		const exactlyFull = testClient(fallbackRouter(hits(50), 50));
		expect((await settle(exactlyFull.client.getEventsForArtist({ name: 'Nova Lark' }))).truncated).toBe(
			false,
		);

		const cached = testClient(fallbackRouter(hits(50), 400));
		await settle(cached.client.getEventsForArtist({ name: 'Nova Lark' }));
		const again = await settle(cached.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(again.truncated).toBe(true);
		expect(cached.calls.filter((call) => call.path === '/events.json')).toHaveLength(1);
	});

	it('reports truncated when the answer held more than the page that was asked for', async () => {
		const { client } = testClient(fallbackRouter(hits(5)), { keywordFallbackPageSize: 2 });
		const result = await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(result.events.map((entry) => entry.id)).toEqual(['K0', 'K1']);
		expect(result.truncated).toBe(true);
	});

	it('returns its events sorted by start whatever order the search answers in', async () => {
		const at = (id: string, dateTime: string): ReturnType<typeof rawEvent> =>
			rawEvent({ id, dates: { start: { dateTime, localDate: dateTime.slice(0, 10) } } });
		const { client } = testClient(
			fallbackRouter([
				at('JUNE', '2027-06-01T19:00:00Z'),
				at('FEBRUARY', '2027-02-01T19:00:00Z'),
				at('APRIL', '2027-04-01T19:00:00Z'),
			]),
		);
		const result = await settle(
			client.getEventsForArtist({ name: 'Nova Lark' }, { collapseUpsells: false }),
		);
		expect(result.events.map((entry) => entry.id)).toEqual(['FEBRUARY', 'APRIL', 'JUNE']);
	});

	it('does not let a keyword list read from the cache replace a fresher single-event fetch', async () => {
		const { client, calls } = testClient(({ path }) => {
			if (path === '/attractions.json') return respond(200, attractionsBody([]));
			if (path === '/events.json')
				return respond(200, eventsBody([rawEvent({ id: 'E1', name: 'Listed' })]));
			return respond(200, rawEvent({ id: 'E1', name: 'Fetched later' }));
		});
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		// Indexed by the network answer of the keyword search.
		expect((await settle(client.getEvent('E1')))?.name).toBe('Listed');
		vi.setSystemTime(NOW + 60_000);
		expect((await settle(client.getEvent('E1', { refresh: true })))?.name).toBe('Fetched later');
		vi.setSystemTime(NOW + 120_000);
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect((await settle(client.getEvent('E1')))?.name).toBe('Fetched later');
		expect(calls.map((call) => call.path)).toEqual([
			'/attractions.json',
			'/events.json',
			'/events/E1.json',
		]);
	});
});

describe('the keyword fallback: upcomingOnly and maxItems', () => {
	function dated(id: string, localDate: string): ReturnType<typeof rawEvent> {
		return rawEvent({ id, dates: { start: { localDate } } });
	}

	function fallbackRouter(events: ReturnType<typeof rawEvent>[]): Router {
		return ({ path }) =>
			path === '/attractions.json'
				? respond(200, attractionsBody([]))
				: respond(200, eventsBody(events));
	}

	it('asks for upcoming events by default, like the attraction path', async () => {
		const recorded = recordingCache();
		const { client, calls } = testClient(fallbackRouter([rawEvent({ id: 'E1' })]), {
			cache: recorded.cache,
		});
		const result = await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(result.source).toBe('keyword');
		expect(calls.at(-1)?.path).toBe('/events.json');
		expect(calls.at(-1)?.params.get('startDateTime')).toBe('2027-01-10T12:00:00Z');
		// The key holds the flag, never the instant.
		const key = recorded.keys.find((entry) => entry.includes('artist-keyword-events'));
		expect(key).toContain('~upcoming=1');
		expect(key).not.toContain('startDateTime');
	});

	it('asks for everything with upcomingOnly: false, under a key of its own', async () => {
		const { client, calls } = testClient(fallbackRouter([rawEvent({ id: 'E1' })]));
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { upcomingOnly: false }));
		expect(calls.at(-1)?.params.has('startDateTime')).toBe(false);
		// The upcoming read is another answer: it is not served from the unfiltered entry.
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(calls.filter((call) => call.path === '/events.json')).toHaveLength(2);
		await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { upcomingOnly: true }));
		expect(calls.filter((call) => call.path === '/events.json')).toHaveLength(2);
	});

	it('returns at most maxItems events, the earliest ones, and says truncated when it cut', async () => {
		const { client, calls } = testClient(
			fallbackRouter([
				dated('E3', '2027-05-03'),
				dated('E1', '2027-05-01'),
				dated('E4', '2027-05-04'),
				dated('E2', '2027-05-02'),
			]),
		);
		const cut = await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { maxItems: 2 }));
		expect(cut.events.map((entry) => entry.id)).toEqual(['E1', 'E2']);
		expect(cut.truncated).toBe(true);

		// One stored page serves every limit; a limit the list fits in cuts nothing.
		const whole = await settle(client.getEventsForArtist({ name: 'Nova Lark' }, { maxItems: 4 }));
		expect(whole.events).toHaveLength(4);
		expect(whole.truncated).toBe(false);
		expect(calls.filter((call) => call.path === '/events.json')).toHaveLength(1);
	});
});

describe('genreRules', () => {
	const klassik = candidate('G1', 'Vexa Lumen', { classifications: genre('Hip-Hop/Rap', 'Urban') });
	const rules = {
		discriminativeMarkers: [...TICKETMASTER_DEFAULT_GENRE_RULES.discriminativeMarkers, 'Klassik'],
		aliasGroups: [...TICKETMASTER_DEFAULT_GENRE_RULES.aliasGroups, ['klassik', 'classical']],
	};

	it('are English by default: a localised genre name gives the guard no signal', () => {
		expect(
			matchTicketmasterAttraction(attractions(klassik), { name: 'Vexa Lumen' }, ['Klassik'])?.attraction
				.id,
		).toBe('G1');
	});

	it('reject a namesake once the caller names its localised genres', async () => {
		expect(
			matchTicketmasterAttraction(attractions(klassik), { name: 'Vexa Lumen' }, ['Klassik'], rules),
		).toBeNull();

		const { client } = testClient(router([klassik]), { genreRules: rules });
		expect(
			await settle(client.resolveAttraction({ name: 'Vexa Lumen', genres: ['Klassik'] })),
		).toBeNull();
		const plain = testClient(router([klassik]));
		expect(
			(await settle(plain.client.resolveAttraction({ name: 'Vexa Lumen', genres: ['Klassik'] })))
				?.attraction.id,
		).toBe('G1');
	});

	it('still accept the same family across the two languages', () => {
		const classical = candidate('G2', 'Vexa Lumen', { classifications: genre('Classical') });
		expect(
			matchTicketmasterAttraction(attractions(classical), { name: 'Vexa Lumen' }, ['Klassik'], rules)
				?.attraction.id,
		).toBe('G2');
	});

	it('reach the keyword fallback of the client and the namesake helper', async () => {
		const namesake = rawEvent({
			id: 'E1',
			attractions: [rawAttraction({ name: 'Vexa Lumen', classifications: genre('Hip-Hop/Rap') })],
		});
		expect(isTicketmasterNamesakeEvent(toTicketmasterEvent(namesake), 'Vexa Lumen', ['Klassik'])).toBe(
			false,
		);
		expect(
			isTicketmasterNamesakeEvent(toTicketmasterEvent(namesake), 'Vexa Lumen', ['Klassik'], rules),
		).toBe(true);

		const { client } = testClient(router([], [namesake]), { genreRules: rules });
		const result = await settle(client.getEventsForArtist({ name: 'Vexa Lumen', genres: ['Klassik'] }));
		expect(result).toMatchObject({ source: 'keyword', events: [] });
	});

	it('are checked when the client is created', () => {
		for (const genreRules of [
			{ discriminativeMarkers: 'rap' },
			{ aliasGroups: ['rap'] },
			{ aliasGroups: [[1, 2]] },
			{ stopWords: [null] },
			'english',
		]) {
			expect(
				() => testClient(router([]), { genreRules: genreRules as never }),
				JSON.stringify(genreRules),
			).toThrow(ConfigError);
		}
	});
});

describe('the keyword fallback: list options', () => {
	const listed = [
		rawEvent({ id: 'SHOW' }),
		rawEvent({ id: 'VIP', name: 'Nova Lark - Tidewater Tour | VIP Packages' }),
		rawEvent({ id: 'UNDATED', dates: { start: { dateTBA: true } } }),
	];

	it('folds upsells and keeps undated events unless the read says otherwise', async () => {
		const { client } = testClient(router([], listed));
		const idsWith = async (options: TicketmasterArtistEventsOptions): Promise<string[]> => {
			const result = await settle(client.getEventsForArtist({ name: 'Nova Lark' }, options));
			expect(result.source).toBe('keyword');
			return result.events.map((entry) => entry.id);
		};
		expect(await idsWith({})).toEqual(['SHOW', 'UNDATED']);
		expect(await idsWith({ includeUndated: false })).toEqual(['SHOW']);
		expect(await idsWith({ collapseUpsells: false })).toEqual(['SHOW', 'VIP', 'UNDATED']);
	});
});

describe('the keyword fallback: scope', () => {
	it('applies the radius AND the country, as the attraction path sends both', async () => {
		const events = [
			rawEvent({
				id: 'PARIS',
				venue: rawVenue({
					id: 'V1',
					location: { latitude: '48.86', longitude: '2.35' },
					country: { name: 'France', countryCode: 'FR' },
				}),
			}),
			rawEvent({
				id: 'STRASBOURG-DE-LISTED',
				venue: rawVenue({
					id: 'V2',
					location: { latitude: '48.86', longitude: '2.36' },
					country: { name: 'Germany', countryCode: 'DE' },
				}),
			}),
		];
		const { client } = testClient(router([], events));
		const near = { latitude: 48.86, longitude: 2.35, radius: 20 };
		const result = await settle(
			client.getEventsForArtist({ name: 'Nova Lark' }, { near, countryCode: 'de' }),
		);
		expect(result.events.map((entry) => entry.id)).toEqual(['STRASBOURG-DE-LISTED']);
	});
});

describe('a genre source that breaks its contract', () => {
	it('that answers synchronously with an array is used like a promise of it', async () => {
		const getArtistGenres = vi.fn(() => ['Jazz'] as unknown as Promise<string[]>);
		const { client } = testClient(
			router([candidate('A1', 'Nova', { classifications: genre('Metal') })]),
			{ getArtistGenres },
		);
		expect(await settle(client.resolveAttraction({ name: 'Nova' }))).toBeNull();
		expect(getArtistGenres).toHaveBeenCalledTimes(1);
	});

	it('that throws synchronously rejects the resolve, and is best effort in the fallback', async () => {
		const getArtistGenres = vi.fn((): Promise<string[]> => {
			throw new Error('genre source down');
		});
		const resolve = testClient(router([candidate('A1', 'Nova Lark')]), { getArtistGenres });
		await expect(settle(resolve.client.resolveAttraction({ name: 'Nova' }))).rejects.toThrow(
			'genre source down',
		);

		const fallback = testClient(router([], [rawEvent()]), { getArtistGenres });
		const result = await settle(fallback.client.getEventsForArtist({ name: 'Nova Lark' }));
		expect(result.source).toBe('keyword');
		expect(result.events).toHaveLength(1);
	});

	it('that answers something other than a list counts as no genres', async () => {
		const getArtistGenres = vi.fn(async () => 'Jazz' as unknown as string[]);
		const { client } = testClient(
			router([candidate('A1', 'Nova', { classifications: genre('Metal') })]),
			{ getArtistGenres },
		);
		expect((await settle(client.resolveAttraction({ name: 'Nova' })))?.attraction.id).toBe('A1');
	});
});

describe('MusicBrainz ids with hex letters', () => {
	it('match whatever the case the artist reference writes them in', () => {
		const all = attractions(
			candidate('A1', 'Someone Else', { externalLinks: { musicbrainz: [{ id: MBID }] } }),
			candidate('A2', 'Nova Lark', { upcomingEvents: { _total: 90 } }),
		);
		expect(
			matchTicketmasterAttraction(all, { name: 'Nova Lark', mbid: MBID.toUpperCase() }, []),
		).toMatchObject({ matchedBy: 'musicbrainz', attraction: { id: 'A1' } });
	});
});
