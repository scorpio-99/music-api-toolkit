import { describe, expect, it } from 'vitest';
import { TICKETMASTER_DEFAULT_GENRE_RULES, ticketmasterGenresConflict } from '../../src/ticketmaster/index';
import { hasTicketmasterDiscriminativeGenre } from '../../src/ticketmaster/genre-conflict';

describe('ticketmasterGenresConflict', () => {
	it('rejects a J-Pop artist against a Hip-Hop/Rap attraction', () => {
		expect(ticketmasterGenresConflict(['J-Pop'], ['Hip-Hop/Rap', 'Urban'])).toBe(true);
	});

	it('accepts a rapper against a Hip-Hop/Rap attraction', () => {
		expect(ticketmasterGenresConflict(['Hip-Hop/Rap'], ['Hip-Hop/Rap', 'French Rap'])).toBe(false);
		expect(ticketmasterGenresConflict(['Rap'], ['Hip-Hop/Rap'])).toBe(false);
	});

	it('bridges split families through tokens and aliases', () => {
		expect(ticketmasterGenresConflict(['Hip-Hop'], ['Rap'])).toBe(false);
		expect(ticketmasterGenresConflict(['Dance'], ['Electronic'])).toBe(false);
		expect(ticketmasterGenresConflict(['Techno'], ['Dance/Electronic'])).toBe(false);
		expect(ticketmasterGenresConflict(['Latin'], ['Reggaeton'])).toBe(false);
		expect(ticketmasterGenresConflict(['Metal'], ['Hardcore'])).toBe(false);
	});

	it.each([
		['R&B', 'Funk'],
		['Singer/Songwriter', 'Folk'],
	])('bridges %s and %s by their alias group alone', (artist, theirs) => {
		// A marker of its own lets the umbrella genre reject, so the group is what decides.
		const rules = { discriminativeMarkers: [artist] };
		expect(ticketmasterGenresConflict([artist], [theirs], rules)).toBe(false);
		expect(ticketmasterGenresConflict([artist], [theirs], { ...rules, aliasGroups: [] })).toBe(true);
	});

	it('never conflicts on missing data', () => {
		expect(ticketmasterGenresConflict([], ['Hip-Hop/Rap'])).toBe(false);
		expect(ticketmasterGenresConflict(undefined, ['Hip-Hop/Rap'])).toBe(false);
		expect(ticketmasterGenresConflict(['Jazz'], [])).toBe(false);
		expect(ticketmasterGenresConflict(['Jazz'], undefined)).toBe(false);
		expect(ticketmasterGenresConflict(['Jazz'], [undefined, null, '  '])).toBe(false);
		expect(ticketmasterGenresConflict(['', '   '], ['Rock'])).toBe(false);
	});

	it('rejects genuinely disjoint families', () => {
		expect(ticketmasterGenresConflict(['Jazz'], ['Rock', 'Pop'])).toBe(true);
		expect(ticketmasterGenresConflict(['Classical'], ['Hip-Hop/Rap'])).toBe(true);
		expect(ticketmasterGenresConflict(['Country'], ['Dance/Electronic'])).toBe(true);
	});

	it('passes on one overlapping label among several', () => {
		expect(ticketmasterGenresConflict(['Jazz', 'Pop'], ['Rock', 'Pop'])).toBe(false);
		expect(ticketmasterGenresConflict(['Metal', 'Rock'], ['Rock', 'Alternative Rock'])).toBe(false);
	});

	it('never rejects from umbrella genres, even with no overlap', () => {
		expect(ticketmasterGenresConflict(['Singer/Songwriter'], ['Rock', 'Pop'])).toBe(false);
		expect(ticketmasterGenresConflict(['Pop'], ['Hip-Hop/Rap'])).toBe(false);
		expect(ticketmasterGenresConflict(['Alternative', 'Indie'], ['Theatre', 'Miscellaneous'])).toBe(
			false,
		);
		expect(ticketmasterGenresConflict(['Folk'], ['Rock'])).toBe(false);
		expect(ticketmasterGenresConflict(['Rock'], ['Jazz'])).toBe(false);
	});

	it('rejects a rapper against a reggae namesake', () => {
		expect(ticketmasterGenresConflict(['Hip-Hop/Rap'], ['Reggae', 'Reggae'])).toBe(true);
		expect(ticketmasterGenresConflict(['Reggae'], ['Hip-Hop/Rap'])).toBe(true);
	});

	it('lets J-Pop and K-Pop pass Rock/Pop through the `pop` token', () => {
		expect(ticketmasterGenresConflict(['J-Pop'], ['Rock', 'Pop'])).toBe(false);
		expect(ticketmasterGenresConflict(['K-Pop'], ['Pop'])).toBe(false);
		expect(ticketmasterGenresConflict(['K-Pop'], ['Hip-Hop/Rap'])).toBe(true);
	});

	it('never rejects from the catch-all "Music" alone', () => {
		expect(ticketmasterGenresConflict(['Music'], ['Hip-Hop/Rap'])).toBe(false);
		expect(ticketmasterGenresConflict(['Music', 'Pop'], ['Jazz'])).toBe(false);
		// As a stop word it is no overlap either: a real conflict next to it still counts.
		expect(ticketmasterGenresConflict(['Music', 'Jazz'], ['Music', 'Rock'])).toBe(true);
	});

	it('never counts a single letter as a shared token', () => {
		// "K-Pop" and "K-Rock" share only the `k`: no overlap, and `k-pop` is a marker.
		expect(ticketmasterGenresConflict(['K-Pop'], ['K-Rock'])).toBe(true);
	});

	it.each(['and', 'the', 'de', 'la'])(
		'never counts the default stop word `%s` as a shared token',
		(word) => {
			expect(ticketmasterGenresConflict([`Jazz ${word} Blues`], [`Rock ${word} Roll`])).toBe(true);
		},
	);
});

describe('hasTicketmasterDiscriminativeGenre', () => {
	it('is true for the discriminative families', () => {
		for (const genre of [
			'Hip-Hop/Rap',
			'hip hop',
			'Jazz',
			'Classical',
			'Opera',
			'K-Pop',
			'J-Pop',
			'Latin',
			'Reggaeton',
			'Reggae',
			'Country',
			'Heavy Metal',
			'Electronic',
			'Dance',
			'EDM',
			'Deep House',
			'Techno',
		]) {
			expect(hasTicketmasterDiscriminativeGenre([genre]), genre).toBe(true);
		}
	});

	it('is false for umbrella genres and for nothing', () => {
		expect(
			hasTicketmasterDiscriminativeGenre([
				'Pop',
				'Rock',
				'Alternative',
				'Indie',
				'Folk',
				'Singer/Songwriter',
				'Music',
			]),
		).toBe(false);
		expect(hasTicketmasterDiscriminativeGenre([])).toBe(false);
	});
});

describe('overridable genre rules', () => {
	it('exports the default lists, frozen', () => {
		expect(TICKETMASTER_DEFAULT_GENRE_RULES.discriminativeMarkers).toContain('jazz');
		expect(
			TICKETMASTER_DEFAULT_GENRE_RULES.aliasGroups.some((group) => group.includes('reggaeton')),
		).toBe(true);
		expect(TICKETMASTER_DEFAULT_GENRE_RULES.stopWords).toContain('music');
		expect(Object.isFrozen(TICKETMASTER_DEFAULT_GENRE_RULES)).toBe(true);
		expect(Object.isFrozen(TICKETMASTER_DEFAULT_GENRE_RULES.discriminativeMarkers)).toBe(true);
	});

	it('has no signal for genre names in another language until the rules name them', () => {
		expect(ticketmasterGenresConflict(['Klassik'], ['Hip-Hop/Rap'])).toBe(false);
		expect(hasTicketmasterDiscriminativeGenre(['Música clásica'])).toBe(false);

		const rules = {
			discriminativeMarkers: ['klassik', 'Música clásica'],
			aliasGroups: [
				['klassik', 'classical'],
				['clásica', 'classical'],
			],
		};
		expect(ticketmasterGenresConflict(['Klassik'], ['Hip-Hop/Rap'], rules)).toBe(true);
		expect(ticketmasterGenresConflict(['Klassik'], ['Classical'], rules)).toBe(false);
		// Diacritics and case are folded on both sides.
		expect(hasTicketmasterDiscriminativeGenre(['MUSICA CLASICA'], rules)).toBe(true);
		expect(ticketmasterGenresConflict(['Música clásica'], ['Classical'], rules)).toBe(false);
		expect(ticketmasterGenresConflict(['Música clásica'], ['Rock'], rules)).toBe(true);
	});

	it('replaces the list of a given field and keeps the default of the others', () => {
		const onlyJazz = { discriminativeMarkers: ['jazz'] };
		const onlyHipHop = { discriminativeMarkers: ['hip-hop'] };
		expect(ticketmasterGenresConflict(['Country'], ['Rock'], onlyJazz)).toBe(false);
		expect(ticketmasterGenresConflict(['Jazz'], ['Rock'], onlyJazz)).toBe(true);
		// The default alias groups still apply.
		expect(ticketmasterGenresConflict(['Hip-Hop'], ['Rap'], onlyHipHop)).toBe(false);
		// And the default markers, when only the groups are replaced.
		expect(ticketmasterGenresConflict(['Hip-Hop'], ['Rap'], { aliasGroups: [] })).toBe(true);
	});

	it('reads words of other scripts and custom stop words', () => {
		const rock = { discriminativeMarkers: ['rock'] };
		const musik = { ...rock, stopWords: ['musik'] };
		expect(ticketmasterGenresConflict(['Rock Musik'], ['Pop Musik'], musik)).toBe(true);
		expect(ticketmasterGenresConflict(['Rock Musik'], ['Pop Musik'], rock)).toBe(false);
		const cyrillic = { discriminativeMarkers: ['джаз'] };
		expect(ticketmasterGenresConflict(['Джаз'], ['джаз / блюз'], cyrillic)).toBe(false);
		expect(ticketmasterGenresConflict(['Джаз'], ['Рок'], cyrillic)).toBe(true);
	});
});
