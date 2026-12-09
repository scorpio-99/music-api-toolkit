import { describe, expect, it } from 'vitest';
import { genresConflict, genresOverlap, hasDiscriminativeGenre } from '../../src/ticketmaster/index';

describe('genresConflict', () => {
	it('rejects a J-Pop artist against a Hip-Hop/Rap attraction', () => {
		expect(genresConflict(['J-Pop'], ['Hip-Hop/Rap', 'Urban'])).toBe(true);
	});

	it('accepts a rapper against a Hip-Hop/Rap attraction', () => {
		expect(genresConflict(['Hip-Hop/Rap'], ['Hip-Hop/Rap', 'French Rap'])).toBe(false);
		expect(genresConflict(['Rap'], ['Hip-Hop/Rap'])).toBe(false);
	});

	it('bridges split families through tokens and aliases', () => {
		expect(genresConflict(['Hip-Hop'], ['Rap'])).toBe(false);
		expect(genresConflict(['Dance'], ['Electronic'])).toBe(false);
		expect(genresConflict(['Techno'], ['Dance/Electronic'])).toBe(false);
		expect(genresConflict(['Latin'], ['Reggaeton'])).toBe(false);
		expect(genresConflict(['Metal'], ['Hardcore'])).toBe(false);
		expect(genresOverlap(['R&B/Soul'], ['Soul'])).toBe(true);
		expect(genresOverlap(['R&B'], ['Funk'])).toBe(true);
		expect(genresOverlap(['Singer/Songwriter'], ['Folk'])).toBe(true);
	});

	it('never conflicts on missing data', () => {
		expect(genresConflict([], ['Hip-Hop/Rap'])).toBe(false);
		expect(genresConflict(undefined, ['Hip-Hop/Rap'])).toBe(false);
		expect(genresConflict(['Jazz'], [])).toBe(false);
		expect(genresConflict(['Jazz'], undefined)).toBe(false);
		expect(genresConflict(['Jazz'], [undefined, null, '  '])).toBe(false);
		expect(genresConflict(['', '   '], ['Rock'])).toBe(false);
	});

	it('rejects genuinely disjoint families', () => {
		expect(genresConflict(['Jazz'], ['Rock', 'Pop'])).toBe(true);
		expect(genresConflict(['Classical'], ['Hip-Hop/Rap'])).toBe(true);
		expect(genresConflict(['Country'], ['Dance/Electronic'])).toBe(true);
	});

	it('passes on one overlapping label among several', () => {
		expect(genresConflict(['Jazz', 'Pop'], ['Rock', 'Pop'])).toBe(false);
		expect(genresConflict(['Metal', 'Rock'], ['Rock', 'Alternative Rock'])).toBe(false);
	});

	it('never rejects from umbrella genres, even with no overlap', () => {
		expect(genresConflict(['Singer/Songwriter'], ['Rock', 'Pop'])).toBe(false);
		expect(genresConflict(['Pop'], ['Hip-Hop/Rap'])).toBe(false);
		expect(genresConflict(['Alternative', 'Indie'], ['Theatre', 'Miscellaneous'])).toBe(false);
		expect(genresConflict(['Folk'], ['Rock'])).toBe(false);
		expect(genresConflict(['Rock'], ['Jazz'])).toBe(false);
	});

	it('rejects a rapper against a reggae namesake', () => {
		expect(genresConflict(['Hip-Hop/Rap'], ['Reggae', 'Reggae'])).toBe(true);
		expect(genresConflict(['Reggae'], ['Hip-Hop/Rap'])).toBe(true);
	});

	it('lets J-Pop and K-Pop pass Rock/Pop through the `pop` token', () => {
		expect(genresConflict(['J-Pop'], ['Rock', 'Pop'])).toBe(false);
		expect(genresConflict(['K-Pop'], ['Pop'])).toBe(false);
		expect(genresConflict(['K-Pop'], ['Hip-Hop/Rap'])).toBe(true);
	});

	it('never rejects from the catch-all "Music" alone', () => {
		expect(genresConflict(['Music'], ['Hip-Hop/Rap'])).toBe(false);
		expect(genresConflict(['Music', 'Pop'], ['Jazz'])).toBe(false);
		// As a stop word it is no overlap either: a real conflict next to it still counts.
		expect(genresConflict(['Music', 'Jazz'], ['Music', 'Rock'])).toBe(true);
	});
});

describe('genresOverlap', () => {
	it('is positive only: missing data is not a match', () => {
		expect(genresOverlap(['Rock'], ['Rock', 'Pop'])).toBe(true);
		expect(genresOverlap(['Rock'], ['Jazz'])).toBe(false);
		expect(genresOverlap([], ['Rock'])).toBe(false);
		expect(genresOverlap(['Rock'], undefined)).toBe(false);
		expect(genresOverlap(['Music'], ['Music'])).toBe(false);
	});
});

describe('hasDiscriminativeGenre', () => {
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
			expect(hasDiscriminativeGenre([genre]), genre).toBe(true);
		}
	});

	it('is false for umbrella genres and for nothing', () => {
		expect(
			hasDiscriminativeGenre([
				'Pop',
				'Rock',
				'Alternative',
				'Indie',
				'Folk',
				'Singer/Songwriter',
				'Music',
			]),
		).toBe(false);
		expect(hasDiscriminativeGenre([])).toBe(false);
	});
});
