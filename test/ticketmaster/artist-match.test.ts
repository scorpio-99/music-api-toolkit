import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	isNamesakeEvent,
	isSameArtistName,
	isTributeAct,
	matchAttraction,
	toTicketmasterAttraction,
} from '../../src/ticketmaster/index';
import type { TicketmasterAttraction, TicketmasterRawAttraction } from '../../src/ticketmaster/index';
import {
	MBID,
	NOW,
	OTHER_MBID,
	attractionsBody,
	event,
	eventsBody,
	rawAttraction,
	rawEvent,
	rawVenue,
	recordingCache,
	respond,
	settle,
	testClient,
} from './fixtures';
import type { Router } from './fixtures';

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
		expect(isSameArtistName('Nova Lark', 'nova lark ')).toBe(true);
		expect(isSameArtistName('The Harbor Lights', 'Harbor Lights')).toBe(true);
		expect(isSameArtistName('Harbor Lights', 'The Harbor Lights')).toBe(true);
		expect(isSameArtistName('Nová Lark', 'Nova Lark')).toBe(true);
		expect(isSameArtistName('Nova Lark Trio', 'Nova Lark')).toBe(false);
		expect(isSameArtistName('', '')).toBe(false);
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
		]) {
			expect(isTributeAct(name, 'Nova Lark'), name).toBe(true);
		}
		expect(isTributeAct('Nova Lark', 'Nova Lark')).toBe(false);
		expect(isTributeAct('The Jimi Hendrix Experience', 'The Jimi Hendrix Experience')).toBe(false);
	});
});

describe('matchAttraction', () => {
	it('picks the original behind eleven tribute-named acts with more upcoming events', () => {
		const tributes = Array.from({ length: 11 }, (_, index) =>
			candidate(`T${String(index)}`, `Nova Lark Tribute Show ${String(index)}`, {
				upcomingEvents: { _total: 40 + index },
			}),
		);
		const original = candidate('A1', 'Nova Lark', { upcomingEvents: { _total: 2 } });
		expect(matchAttraction(attractions(...tributes, original), { name: 'Nova Lark' }, [])).toMatchObject({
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
		expect(matchAttraction(tributes, { name: 'Nova Lark' }, [])).toBeNull();
	});

	it('resolves an act whose own name carries a tribute marker to itself', () => {
		const list = attractions(
			candidate('X1', 'The Jimi Hendrix Experience'),
			candidate('X2', 'Jimi Hendrix'),
		);
		expect(matchAttraction(list, { name: 'The Jimi Hendrix Experience' }, [])).toMatchObject({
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
		expect(matchAttraction(list, { name: 'Nova Lark', mbid: MBID }, [])).toMatchObject({
			attraction: { id: 'N2' },
			matchedBy: 'musicbrainz',
		});
		// Without the id the name tier takes the busier namesake: the case the id exists for.
		expect(matchAttraction(list, { name: 'Nova Lark' }, [])?.attraction.id).toBe('N1');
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
			matchAttraction(list, { name: 'Nova Lark', mbid: MBID.toUpperCase() }, ['Hip-Hop/Rap']),
		).toMatchObject({
			attraction: { id: 'N2' },
			matchedBy: 'musicbrainz',
		});
	});

	it('ignores a malformed mbid instead of failing', () => {
		const list = attractions(
			candidate('N1', 'Nova Lark', { externalLinks: { musicbrainz: [{ id: MBID }] } }),
		);
		expect(matchAttraction(list, { name: 'Nova Lark', mbid: 'not-an-id' }, [])).toMatchObject({
			attraction: { id: 'N1' },
			matchedBy: 'exact-name',
		});
	});

	it('prefers exact over prefix over contains', () => {
		const exact = candidate('C1', 'Nova Lark');
		const prefix = candidate('C2', 'Nova Lark & The Quay Band', { upcomingEvents: { _total: 50 } });
		const contains = candidate('C3', 'DJ Nova Lark', { upcomingEvents: { _total: 80 } });
		expect(
			matchAttraction(attractions(contains, prefix, exact), { name: 'Nova Lark' }, []),
		).toMatchObject({
			attraction: { id: 'C1' },
			matchedBy: 'exact-name',
		});
		expect(matchAttraction(attractions(contains, prefix), { name: 'Nova Lark' }, [])).toMatchObject({
			attraction: { id: 'C2' },
			matchedBy: 'name-prefix',
		});
		expect(matchAttraction(attractions(contains), { name: 'Nova Lark' }, [])).toMatchObject({
			attraction: { id: 'C3' },
			matchedBy: 'name-contains',
		});
	});

	it('counts a "the" prefix on either side as exact', () => {
		expect(
			matchAttraction(attractions(candidate('H1', 'The Harbor Lights')), { name: 'Harbor Lights' }, [])
				?.matchedBy,
		).toBe('exact-name');
		expect(
			matchAttraction(attractions(candidate('H1', 'Harbor Lights')), { name: 'The Harbor Lights' }, [])
				?.matchedBy,
		).toBe('exact-name');
	});

	it('breaks a tie inside a tier by the most upcoming events', () => {
		const list = attractions(
			candidate('N1', 'Nova Lark', { upcomingEvents: { _total: 1 } }),
			candidate('N2', 'Nova Lark', { upcomingEvents: { _total: 7 } }),
			candidate('N3', 'Nova Lark', { upcomingEvents: undefined }),
		);
		expect(matchAttraction(list, { name: 'Nova Lark' }, [])?.attraction.id).toBe('N2');
	});

	it('returns null without a tier, never the first candidate', () => {
		const list = attractions(
			candidate('Z1', 'Eastmoor Choir', { upcomingEvents: { _total: 99 } }),
			candidate('Z2', 'Quay Quartet'),
		);
		expect(matchAttraction(list, { name: 'Nova Lark' }, [])).toBeNull();
		expect(matchAttraction([], { name: 'Nova Lark' }, [])).toBeNull();
	});

	it('rejects a same-name candidate with a conflicting classification and keeps one without', () => {
		const rapper = candidate('J1', 'Juju', {
			classifications: genre('Hip-Hop/Rap', 'Urban'),
			upcomingEvents: { _total: 20 },
		});
		const unclassified = candidate('J2', 'Juju', {
			classifications: undefined,
			upcomingEvents: { _total: 1 },
		});
		expect(matchAttraction(attractions(rapper), { name: 'Juju' }, ['J-Pop'])).toBeNull();
		expect(
			matchAttraction(attractions(rapper, unclassified), { name: 'Juju' }, ['J-Pop'])?.attraction.id,
		).toBe('J2');
		expect(
			matchAttraction(attractions(rapper, unclassified), { name: 'Juju' }, ['Hip-Hop/Rap'])?.attraction
				.id,
		).toBe('J1');
		// Umbrella genres and missing genres never reject.
		expect(matchAttraction(attractions(rapper), { name: 'Juju' }, ['Pop'])?.attraction.id).toBe('J1');
		expect(matchAttraction(attractions(rapper), { name: 'Juju' }, [])?.attraction.id).toBe('J1');
	});

	it('excludes a candidate that carries a different MusicBrainz id', () => {
		const namesake = candidate('L1', 'Nova Lark', {
			upcomingEvents: { _total: 40 },
			externalLinks: { musicbrainz: [{ id: OTHER_MBID }] },
		});
		const unlinked = candidate('L2', 'Nova Lark', { upcomingEvents: { _total: 2 } });
		expect(matchAttraction(attractions(namesake), { name: 'Nova Lark', mbid: MBID }, [])).toBeNull();
		expect(
			matchAttraction(attractions(namesake, unlinked), { name: 'Nova Lark', mbid: MBID }, []),
		).toMatchObject({
			attraction: { id: 'L2' },
			matchedBy: 'exact-name',
		});
		// Without an id of the artist's own there is nothing to prove.
		expect(
			matchAttraction(attractions(namesake, unlinked), { name: 'Nova Lark' }, [])?.attraction.id,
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
			router([candidate('J1', 'Juju', { classifications: genre('Hip-Hop/Rap') })]),
			{ getArtistGenres },
		);
		expect(await settle(client.resolveAttraction({ name: 'Juju', genres: ['J-Pop'] }))).toBeNull();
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
			router([candidate('J1', 'Juju', { classifications: genre('Hip-Hop/Rap') })]),
			{ getArtistGenres },
		);
		await expect(settle(client.resolveAttraction({ name: 'Juju' }))).rejects.toBe(outage);

		// The next call decides again (with the guard this time) from the stored candidates.
		expect(await settle(client.resolveAttraction({ name: 'Juju' }))).toBeNull();
		expect(getArtistGenres).toHaveBeenCalledTimes(2);
		expect(calls).toHaveLength(1);
	});

	it('degrades to name-only when getArtistGenres has nothing', async () => {
		const { client } = testClient(
			router([candidate('J1', 'Juju', { classifications: genre('Hip-Hop/Rap') })]),
			{
				getArtistGenres: async () => [],
			},
		);
		expect((await settle(client.resolveAttraction({ name: 'Juju' })))?.attraction.id).toBe('J1');
	});

	it('gives two artists with one name ONE candidate request and different matches', async () => {
		const { client, calls } = testClient(
			router([
				candidate('J1', 'Juju', {
					classifications: genre('Hip-Hop/Rap'),
					upcomingEvents: { _total: 20 },
				}),
				candidate('J2', 'JUJU', {
					classifications: genre('Pop', 'J-Pop'),
					upcomingEvents: { _total: 3 },
				}),
			]),
		);
		const [rapper, singer] = await settle(
			Promise.all([
				client.resolveAttraction({ name: 'Juju', genres: ['Hip-Hop/Rap'] }),
				client.resolveAttraction({ name: 'juju', genres: ['J-Pop'] }),
			]),
		);
		expect(rapper?.attraction.id).toBe('J1');
		expect(singer?.attraction.id).toBe('J2');
		expect(await settle(client.resolveAttraction({ name: 'JUJU ', genres: ['J-Pop'] }))).toMatchObject({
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

describe('isNamesakeEvent', () => {
	const rapShow = event({
		attractions: [rawAttraction({ name: 'Juju', classifications: genre('Hip-Hop/Rap', 'Urban') })],
	});

	it('is true when every lineup entry with the name conflicts', () => {
		expect(isNamesakeEvent(rapShow, 'Juju', ['J-Pop'])).toBe(true);
	});

	it('is false for unknown or umbrella genres, and without a lineup', () => {
		expect(isNamesakeEvent(rapShow, 'Juju', [])).toBe(false);
		expect(isNamesakeEvent(rapShow, 'Juju', ['Pop'])).toBe(false);
		expect(isNamesakeEvent(rapShow, 'Juju', ['Hip-Hop/Rap'])).toBe(false);
		expect(
			isNamesakeEvent(
				event({ attractions: [rawAttraction({ name: 'Juju', classifications: undefined })] }),
				'Juju',
				['J-Pop'],
			),
		).toBe(false);
		expect(isNamesakeEvent(event({ attractions: [] }), 'Juju', ['J-Pop'])).toBe(false);
	});

	it('is false when one entry with the name does not conflict', () => {
		const mixed = event({
			attractions: [
				rawAttraction({ id: 'J1', name: 'Juju', classifications: genre('Hip-Hop/Rap') }),
				rawAttraction({ id: 'J2', name: 'JUJU', classifications: genre('Pop', 'J-Pop') }),
			],
		});
		expect(isNamesakeEvent(mixed, 'Juju', ['J-Pop'])).toBe(false);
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
				attractions: [rawAttraction({ name: 'Juju', classifications: genre('Hip-Hop/Rap') })],
			}),
			rawEvent({
				id: 'POP',
				attractions: [rawAttraction({ name: 'Juju', classifications: genre('Rock', 'Pop') })],
			}),
			rawEvent({
				id: 'UNKNOWN',
				attractions: [rawAttraction({ name: 'Juju', classifications: undefined })],
			}),
		];
		const guarded = testClient(router([], events), { getArtistGenres: async () => ['J-Pop'] });
		expect(
			(await settle(guarded.client.getEventsForArtist({ name: 'Juju' }))).events.map(
				(entry) => entry.id,
			),
		).toEqual(['POP', 'UNKNOWN']);

		const umbrella = testClient(router([], events));
		expect(
			(await settle(umbrella.client.getEventsForArtist({ name: 'Juju', genres: ['Pop'] }))).events,
		).toHaveLength(3);

		const unguarded = testClient(router([], events));
		expect((await settle(unguarded.client.getEventsForArtist({ name: 'Juju' }))).events).toHaveLength(3);
	});

	it('degrades to "no genres" in the fallback when the genre source fails', async () => {
		const events = [
			rawEvent({
				id: 'RAP',
				attractions: [rawAttraction({ name: 'Juju', classifications: genre('Hip-Hop/Rap') })],
			}),
		];
		// No candidate could match by name, so the resolve never asks; the fallback does.
		const getArtistGenres = vi.fn(async () => {
			throw new Error('genre source down');
		});
		const { client } = testClient(router([], events), { getArtistGenres });
		const result = await settle(client.getEventsForArtist({ name: 'Juju' }));
		expect(getArtistGenres).toHaveBeenCalledTimes(1);
		expect(result.events.map((entry) => entry.id)).toEqual(['RAP']);
	});

	it('serves every asking identity from one stored keyword payload', async () => {
		const events = [
			rawEvent({
				id: 'RAP',
				attractions: [rawAttraction({ name: 'Juju', classifications: genre('Hip-Hop/Rap') })],
			}),
			rawEvent({
				id: 'JPOP',
				attractions: [rawAttraction({ name: 'Juju', classifications: genre('Pop', 'J-Pop') })],
			}),
		];
		const { client, calls } = testClient(router([], events));
		const singer = await settle(client.getEventsForArtist({ name: 'Juju', genres: ['J-Pop'] }));
		const rapper = await settle(client.getEventsForArtist({ name: 'Juju', genres: ['Hip-Hop/Rap'] }));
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
