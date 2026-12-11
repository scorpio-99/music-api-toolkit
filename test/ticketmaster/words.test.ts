import { describe, expect, it } from 'vitest';
import { foldName, wordIndexOf } from '../../src/core/internal';
import {
	TICKETMASTER_TRIBUTE_PATTERN,
	collapseTicketmasterUpsells,
	isTicketmasterTributeAct,
	ticketmasterGenresConflict,
} from '../../src/ticketmaster/index';
import type {
	TicketmasterArtistRef,
	TicketmasterAttraction,
	TicketmasterAttractionMatch,
} from '../../src/ticketmaster/index';
import { matchTicketmasterAttraction as matchWithArtistGenres } from '../../src/ticketmaster/artist-match';
import { hasTicketmasterDiscriminativeGenre } from '../../src/ticketmaster/genre-conflict';
import type { GenreRulesInput } from '../../src/ticketmaster/genre-conflict';
import type { TicketmasterRawAttraction } from '../../src/ticketmaster/raw';
import { toTicketmasterAttraction, toTicketmasterEvent } from '../../src/ticketmaster/transform';
import { rawAttraction, rawEvent } from './fixtures';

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

function found(haystack: string, needle: string): number {
	return wordIndexOf(foldName(haystack), foldName(needle));
}

function candidates(...names: string[]): TicketmasterAttraction[] {
	return names.map((name, index) =>
		toTicketmasterAttraction(
			rawAttraction({ id: `A${String(index)}`, name, upcomingEvents: { _total: 0 } }),
		),
	);
}

describe('wordIndexOf', () => {
	it('finds a name only as whole words in Latin script, diacritics folded', () => {
		expect(found('Tide Pool Orchestra', 'Tide')).toBe(0);
		expect(found('Tidewell', 'Tide')).toBe(-1);
		expect(found('Riptides', 'Tide')).toBe(-1);
		expect(found('Boardwalk Revue', 'Oar')).toBe(-1);
		expect(found('The Oar Show', 'Oar')).toBe(4);
		expect(found('Café Morvela en vivo', 'Cafe Morvela')).toBe(0);
		expect(found('Hjalrún Live', 'Hjalrun')).toBe(0);
		expect(found('Hjalrúnarson', 'Hjalrun')).toBe(-1);
	});

	it('takes punctuation and other separators as word edges', () => {
		expect(found('Nova Lark: Live', 'Nova Lark')).toBe(0);
		expect(found('(Nova Lark)', 'Nova Lark')).toBe(1);
		expect(found('Nova Lark/Harbor Lights', 'Harbor Lights')).toBe(10);
		expect(found('Nova Lark', 'Lark')).toBe(5);
	});

	it('finds a name only as whole words in Cyrillic and Greek', () => {
		expect(found('Пример в концерте', 'Пример')).toBe(0);
		expect(found('Примерка', 'Пример')).toBe(-1);
		expect(found('Ночь Пример', 'пример')).toBe(5);
		expect(found('Άλφα Βήτα', 'Βήτα')).toBe(5);
		expect(found('Αλφαβήτα', 'Βήτα')).toBe(-1);
	});

	it('finds a name inside a run of letters of a script written without spaces', () => {
		expect(found('星野ライブ2027', '星野')).toBe(0);
		expect(found('東京星野ツアー', '星野')).toBe(2);
		expect(found('ร้องเพลงสด', 'เพลง')).toBe(4);
	});

	it('keeps Hangul, which is written with spaces, to whole words', () => {
		expect(found('하늘 콘서트', '하늘')).toBe(0);
		expect(found('하늘빛', '하늘')).toBe(-1);
	});

	it('never finds an empty needle', () => {
		expect(wordIndexOf('nova lark', '')).toBe(-1);
	});

	it('looks past an occurrence inside a word for a later whole-word one', () => {
		expect(found('Tidelands Tide', 'Tide')).toBe(10);
	});
});

describe('the name tiers of matchTicketmasterAttraction', () => {
	it('never takes an artist name found inside another word', () => {
		expect(
			matchTicketmasterAttraction(candidates('Riptides', 'Tidewell'), { name: 'Tide' }, []),
		).toBeNull();
		expect(matchTicketmasterAttraction(candidates('Boardwalk Revue'), { name: 'Oar' }, [])).toBeNull();
		expect(matchTicketmasterAttraction(candidates('Embertown Kids'), { name: 'Ember' }, [])).toBeNull();
	});

	it('still takes the name as whole words at the start and inside', () => {
		expect(
			matchTicketmasterAttraction(candidates('Tide and the Larks'), { name: 'Tide' }, [])?.matchedBy,
		).toBe('name-prefix');
		expect(
			matchTicketmasterAttraction(candidates('An Evening with Tide'), { name: 'Tide' }, [])?.matchedBy,
		).toBe('name-contains');
	});

	it('works the same for Cyrillic, CJK and accented names', () => {
		expect(matchTicketmasterAttraction(candidates('Примерка'), { name: 'Пример' }, [])).toBeNull();
		expect(
			matchTicketmasterAttraction(candidates('Пример и друзья'), { name: 'Пример' }, [])?.matchedBy,
		).toBe('name-prefix');
		expect(matchTicketmasterAttraction(candidates('星野バンド'), { name: '星野' }, [])?.matchedBy).toBe(
			'name-prefix',
		);
		expect(
			matchTicketmasterAttraction(candidates('Hjalrún Ensemble'), { name: 'Hjalrun' }, [])?.matchedBy,
		).toBe('name-prefix');
		expect(matchTicketmasterAttraction(candidates('Hjalrúnarson'), { name: 'Hjalrún' }, [])).toBeNull();
	});

	it('answers null for an empty or blank artist name', () => {
		const all = candidates('Nova Lark', 'Nova');
		expect(matchTicketmasterAttraction(all, { name: '' }, [])).toBeNull();
		expect(matchTicketmasterAttraction(all, { name: '   ' }, [])).toBeNull();
	});
});

describe('the deciding name tier', () => {
	function classified(name: string, genre: string | undefined): TicketmasterRawAttraction {
		return rawAttraction({
			id: name,
			name,
			upcomingEvents: { _total: 0 },
			classifications:
				genre === undefined
					? []
					: [{ primary: true, genre: { name: genre }, subGenre: { name: genre } }],
		});
	}

	it('ends the search when the genre rule empties it, instead of taking a looser tier', () => {
		const all = [classified('Nova', 'Metal'), classified('Nova Scotia Pipe Band', undefined)].map((raw) =>
			toTicketmasterAttraction(raw),
		);
		expect(matchTicketmasterAttraction(all, { name: 'Nova' }, ['Jazz'])).toBeNull();
	});

	it('still picks the namesake inside the deciding tier that passes the genre rule', () => {
		const all = [
			classified('Nova', 'Metal'),
			classified('Nova', 'Jazz'),
			classified('Nova Band', 'Jazz'),
		].map((raw) => toTicketmasterAttraction(raw));
		expect(matchTicketmasterAttraction(all, { name: 'Nova' }, ['Jazz'])).toMatchObject({
			matchedBy: 'exact-name',
			attraction: { classification: { genre: 'Jazz' }, name: 'Nova' },
		});
	});
});

describe('the tribute pattern', () => {
	it('is exported and is the default of both matcher functions', () => {
		expect(TICKETMASTER_TRIBUTE_PATTERN.test('A Tribute to Nova Lark')).toBe(true);
		expect(isTicketmasterTributeAct('Nova Lark Experience', 'Nova Lark')).toBe(true);
	});

	it('can be replaced: a Portuguese billing, or none at all', () => {
		const cover = /\b(?:cover|tributo)\b/i;
		expect(isTicketmasterTributeAct('Nova Lark Cover', 'Nova Lark')).toBe(false);
		expect(isTicketmasterTributeAct('Nova Lark Cover', 'Nova Lark', cover)).toBe(true);
		expect(isTicketmasterTributeAct('A Tribute to Nova Lark', 'Nova Lark', null)).toBe(false);

		const all = candidates('Nova Lark Live Experience');
		expect(matchTicketmasterAttraction(all, { name: 'Nova Lark' }, [])).toBeNull();
		expect(
			matchTicketmasterAttraction(all, { name: 'Nova Lark' }, [], undefined, null)?.attraction.name,
		).toBe('Nova Lark Live Experience');
		expect(
			matchTicketmasterAttraction(
				candidates('Nova Lark Cover'),
				{ name: 'Nova Lark' },
				[],
				undefined,
				cover,
			),
		).toBeNull();
	});

	it('works with a pattern that carries the global flag, call after call', () => {
		const global = /tributo/gi;
		for (let call = 0; call < 3; call++) {
			expect(isTicketmasterTributeAct('Tributo a Nova Lark', 'Nova Lark', global)).toBe(true);
		}
	});
});

describe('discriminative genre markers', () => {
	it('match as whole words, not inside another word', () => {
		expect(hasTicketmasterDiscriminativeGenre(['Music Therapy'])).toBe(false);
		expect(ticketmasterGenresConflict(['Music Therapy'], ['Rock'])).toBe(false);
		expect(hasTicketmasterDiscriminativeGenre(['Trap'])).toBe(false);
		expect(hasTicketmasterDiscriminativeGenre(['Hip-Hop/Rap'])).toBe(true);
		expect(hasTicketmasterDiscriminativeGenre(['Deep House'])).toBe(true);
		expect(hasTicketmasterDiscriminativeGenre(['K-Pop'])).toBe(true);
	});

	it('know the one-word spelling hiphop', () => {
		expect(hasTicketmasterDiscriminativeGenre(['Hiphop'])).toBe(true);
		expect(ticketmasterGenresConflict(['Hiphop'], ['Country'])).toBe(true);
		expect(ticketmasterGenresConflict(['Hiphop'], ['Hip-Hop/Rap'])).toBe(false);
	});

	it('match a caller marker in a script written without spaces', () => {
		const rules = { discriminativeMarkers: ['ジャズ'] };
		expect(hasTicketmasterDiscriminativeGenre(['モダンジャズ'], rules)).toBe(true);
		expect(hasTicketmasterDiscriminativeGenre(['ロック'], rules)).toBe(false);
	});
});

describe('the upsell collapse, whole words', () => {
	it('does not fold a listing onto a standard whose headliner is only part of a word in it', () => {
		const standard = toTicketmasterEvent(
			rawEvent({ id: 'S', name: 'Oar', attractions: [rawAttraction({ id: 'OAR', name: 'Oar' })] }),
		);
		const upsell = toTicketmasterEvent(
			rawEvent({
				id: 'U',
				name: 'Boardwalk Night | VIP Packages',
				attractions: [rawAttraction({ id: 'FG', name: 'Boardwalk Night' })],
			}),
		);
		const collapsed = collapseTicketmasterUpsells([standard, upsell]);
		expect(collapsed.map((entry) => entry.id)).toEqual(['S', 'U']);
		expect(collapsed[1]?.isPackageListing).toBe(true);
	});
});
