import { describe, expect, it } from 'vitest';
import { isMusicBrainzId, wikidataIdFromMusicBrainzRelations } from '../../src/musicbrainz/index';
import { parseArtistUrlRelations, parseUrlLookup } from '../../src/musicbrainz/parse';
import { MBID_A, MBID_B, MBID_C, mbArtist, mbUrlLookup } from './helpers';

const URL_US = 'https://music.apple.com/us/artist/1000000001';
const URL_IE = 'https://music.apple.com/ie/artist/1000000001';

describe('isMusicBrainzId', () => {
	it('accepts UUIDs in either case and nothing else', () => {
		expect(isMusicBrainzId(MBID_A)).toBe(true);
		expect(isMusicBrainzId(MBID_A.toUpperCase())).toBe(true);
		for (const value of [
			'../../x?inc=',
			'------------------------------------',
			'0000000g-0000-4000-8000-00000000000a',
			`${MBID_A}/x`,
			` ${MBID_A}`,
			MBID_A.replace(/-/g, ''),
			'',
			null,
			7,
		]) {
			expect(isMusicBrainzId(value)).toBe(false);
		}
	});
});

describe('parseUrlLookup', () => {
	it('reads the list shape and the bare entry', () => {
		const several = mbUrlLookup(
			{ resource: URL_US, artistIds: [MBID_A] },
			{ resource: URL_IE, artistIds: [MBID_A] },
		);
		expect(parseUrlLookup(several.body, [URL_US, URL_IE])).toEqual([MBID_A]);
		const one = mbUrlLookup({ resource: URL_IE, artistIds: [MBID_B] });
		expect(parseUrlLookup(one.body, [URL_US, URL_IE])).toEqual([MBID_B]);
	});

	it('orders the ids by the asked URLs, not by the answer', () => {
		const answer = mbUrlLookup(
			{ resource: URL_IE, artistIds: [MBID_B] },
			{ resource: URL_US, artistIds: [MBID_A] },
		);
		expect(parseUrlLookup(answer.body, [URL_US, URL_IE])).toEqual([MBID_A, MBID_B]);
	});

	it('puts the ids of a URL the answer spells differently after those of the asked URLs', () => {
		// MusicBrainz answers with its own spelling of a URL it normalised.
		const answer = mbUrlLookup(
			{ resource: URL_IE, artistIds: [MBID_B] },
			{ resource: `${URL_US}/`, artistIds: [MBID_C] },
			{ resource: URL_US, artistIds: [MBID_A] },
		);
		expect(parseUrlLookup(answer.body, [URL_US, URL_IE])).toEqual([MBID_A, MBID_B, MBID_C]);
	});

	it('never returns an id that is not a UUID, and lower-cases the rest', () => {
		const answer = mbUrlLookup({
			resource: URL_US,
			artistIds: [
				'../../x?inc=',
				'------------------------------------',
				'0000000g-0000-4000-8000-00000000000a',
				42,
				null,
				MBID_B.toUpperCase(),
			],
		});
		expect(parseUrlLookup(answer.body, [URL_US])).toEqual([MBID_B]);
	});

	it('reads a body without relations as none', () => {
		expect(parseUrlLookup(null, [URL_US])).toEqual([]);
		expect(parseUrlLookup({}, [URL_US])).toEqual([]);
		expect(parseUrlLookup({ urls: [null, { resource: URL_US }] }, [URL_US])).toEqual([]);
	});
});

describe('parseArtistUrlRelations', () => {
	it('keeps the relation type, the target and the ended flag only', () => {
		const answer = mbArtist(
			{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001' },
			{ type: 'official homepage', url: 'https://example.org/', ended: true },
		);
		expect(parseArtistUrlRelations(answer.body)).toEqual([
			{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001', ended: false },
			{ type: 'official homepage', url: 'https://example.org/', ended: true },
		]);
		expect(
			parseArtistUrlRelations({
				relations: [null, { type: 'wikidata' }, { url: { resource: 'https://example.org/' } }],
			}),
		).toEqual([]);
		expect(parseArtistUrlRelations({})).toEqual([]);
	});
});

describe('wikidataIdFromMusicBrainzRelations', () => {
	it('reads the item id of the wikidata relation', () => {
		expect(
			wikidataIdFromMusicBrainzRelations([
				{ type: 'official homepage', url: 'https://example.org/', ended: false },
				{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001', ended: false },
				{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000002', ended: false },
			]),
		).toBe('Q9000001');
	});

	it('ignores an ended relation', () => {
		expect(
			wikidataIdFromMusicBrainzRelations([
				{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001', ended: true },
				{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000002', ended: false },
			]),
		).toBe('Q9000002');
		expect(
			wikidataIdFromMusicBrainzRelations([
				{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001', ended: true },
			]),
		).toBeNull();
	});

	it('ignores another relation type whose URL merely contains an item path', () => {
		expect(
			wikidataIdFromMusicBrainzRelations([
				{ type: 'other databases', url: 'https://www.wikidata.org/wiki/Q9000003', ended: false },
				{
					type: 'official homepage',
					url: 'https://example.org/?from=wikidata.org/wiki/Q9000004',
					ended: false,
				},
			]),
		).toBeNull();
	});

	it('ignores a wikidata relation whose target is not an item page', () => {
		expect(
			wikidataIdFromMusicBrainzRelations([
				{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Property:P434', ended: false },
				{ type: 'wikidata', url: 'https://www.wikidata.org/wiki/Q9000001?action=edit', ended: false },
			]),
		).toBeNull();
		expect(wikidataIdFromMusicBrainzRelations([])).toBeNull();
	});
});
