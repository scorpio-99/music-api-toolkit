import { describe, expect, it } from 'vitest';
import { ParseError, createMemoryCache } from '../../src/core/internal';
import {
	bestWikidataClaim,
	wikidataItemIdOf,
	wikidataStringOf,
	wikidataYearOf,
	type WikidataClaim,
} from '../../src/wikidata/index';
import { claimsKey } from '../../src/wikidata/keys';
import { WikimediaApiError } from '../../src/wikimedia/index';
import { claims, createHarness, errorBody, rankedClaim, rejectionOf } from './helpers';

const MBID_A = '00000000-0000-4000-8000-00000000000a';
const MBID_B = '00000000-0000-4000-8000-00000000000b';

function claim(value: unknown, rank: WikidataClaim['rank'] = 'normal'): WikidataClaim {
	return { rank, value };
}

/** What `getClaims` makes of a raw statement list, read through the client. */
function rankedClaims(statements: unknown): Promise<readonly WikidataClaim[]> {
	const body = { claims: statements === undefined ? {} : { P434: statements } };
	return createHarness(() => ({ body })).wikidata.getClaims('Q9000001', 'P434');
}

describe('bestWikidataClaim', () => {
	it('prefers a preferred statement over an earlier normal one', () => {
		expect(bestWikidataClaim([claim(MBID_A), claim(MBID_B, 'preferred')], wikidataStringOf)).toBe(MBID_B);
	});

	it('takes the first usable normal statement otherwise', () => {
		expect(
			bestWikidataClaim(
				[claim({ id: 'not-an-item' }), claim({ id: 'Q9000001' }), claim({ id: 'Q9000002' })],
				wikidataItemIdOf,
			),
		).toBe('Q9000001');
	});

	it('skips a value the reader rejects, a preferred one included', () => {
		expect(bestWikidataClaim([claim(MBID_A), claim(42, 'preferred')], wikidataStringOf)).toBe(MBID_A);
		expect(bestWikidataClaim([claim(42, 'preferred')], wikidataStringOf)).toBeNull();
		expect(bestWikidataClaim([], wikidataStringOf)).toBeNull();
	});

	it('never returns a deprecated statement, even alone', async () => {
		const deprecated = { rank: 'deprecated', value: MBID_A } as unknown as WikidataClaim;
		expect(bestWikidataClaim([deprecated], wikidataStringOf)).toBeNull();
		expect(await rankedClaims([rankedClaim(MBID_A, 'deprecated')])).toEqual([]);
	});
});

describe('the statements of a claims answer', () => {
	it('puts preferred statements first, keeps the order inside a rank, drops deprecated and valueless ones', async () => {
		expect(
			await rankedClaims([
				rankedClaim('n1'),
				rankedClaim('gone', 'deprecated'),
				rankedClaim('p1', 'preferred'),
				{ mainsnak: { snaktype: 'somevalue' }, rank: 'normal' },
				rankedClaim('n2'),
				rankedClaim('p2', 'preferred'),
				null,
			]),
		).toEqual([claim('p1', 'preferred'), claim('p2', 'preferred'), claim('n1'), claim('n2')]);
		expect(await rankedClaims(undefined)).toEqual([]);
	});
});

describe('value readers', () => {
	it('reads the year of a time value, with either sign', () => {
		expect(wikidataYearOf({ time: '+1998-04-04T00:00:00Z' })).toBe(1998);
		expect(wikidataYearOf({ time: '-0044-03-15T00:00:00Z' })).toBe(-44);
		expect(wikidataYearOf({ time: '2001-00-00T00:00:00Z' })).toBe(2001);
		expect(wikidataYearOf({ time: 'soon' })).toBeNull();
		expect(wikidataYearOf({ time: 1998 })).toBeNull();
		expect(wikidataYearOf('+1998-04-04T00:00:00Z')).toBeNull();
		expect(wikidataYearOf(null)).toBeNull();
	});

	it('reads a year only from a date known at least to the year', () => {
		const time = '+1990-00-00T00:00:00Z';
		for (const precision of [0, 6, 7, 8]) expect(wikidataYearOf({ time, precision })).toBeNull();
		for (const precision of [9, 10, 11]) expect(wikidataYearOf({ time, precision })).toBe(1990);
		const decade = claim({ time, precision: 8 }, 'preferred');
		const day = claim({ time: '+1994-03-01T00:00:00Z', precision: 11 });
		expect(bestWikidataClaim([decade, day], wikidataYearOf)).toBe(1994);
	});

	it('reads item ids and rejects everything else', () => {
		expect(wikidataItemIdOf({ id: 'Q9000001', 'entity-type': 'item' })).toBe('Q9000001');
		for (const value of [
			{ id: 'P434' },
			{ id: 'Q0' },
			{ id: 'Q1|Q2' },
			{ id: 7 },
			'Q9000001',
			null,
			undefined,
		]) {
			expect(wikidataItemIdOf(value)).toBeNull();
		}
	});

	it('reads non-empty strings', () => {
		expect(wikidataStringOf(MBID_A)).toBe(MBID_A);
		expect(wikidataStringOf('')).toBeNull();
		expect(wikidataStringOf({ id: 'Q1' })).toBeNull();
	});
});

describe('getClaims', () => {
	it('asks for one property without references and returns the ranked statements', async () => {
		const harness = createHarness(() =>
			claims(
				'P434',
				rankedClaim(MBID_A),
				rankedClaim(MBID_B, 'preferred'),
				rankedClaim('x', 'deprecated'),
			),
		);
		expect(await harness.wikidata.getClaims('Q9000001', 'P434')).toEqual([
			claim(MBID_B, 'preferred'),
			claim(MBID_A),
		]);
		const params = harness.requests[0];
		expect(params?.get('action')).toBe('wbgetclaims');
		expect(params?.get('entity')).toBe('Q9000001');
		expect(params?.get('property')).toBe('P434');
		expect(params?.get('props')).toBe('');
	});

	it('stores an empty list for an item without the property', async () => {
		const cache = createMemoryCache();
		const harness = createHarness(() => claims('P571'), { cache });
		expect(await harness.wikidata.getClaims('Q9000001', 'P571')).toEqual([]);
		expect(await cache.peek(claimsKey('Q9000001', 'P571'))).toMatchObject({ value: [] });
		await harness.wikidata.getClaims('Q9000001', 'P571');
		expect(harness.requests).toHaveLength(1);
	});

	it('stores an empty list for an item that does not exist', async () => {
		const harness = createHarness(() => errorBody('no-such-entity'));
		expect(await harness.wikidata.getClaims('Q9000001', 'P571')).toEqual([]);
		await harness.wikidata.getClaims('Q9000001', 'P571');
		expect(harness.requests).toHaveLength(1);
	});

	it('throws on any other error body and on a body without claims, and stores nothing', async () => {
		const cache = createMemoryCache();
		const answers = [errorBody('internal_api_error_DBQueryError'), { body: {} }];
		const harness = createHarness((_params, index) => answers[index] ?? claims('P571'), { cache });
		expect(await rejectionOf(harness.wikidata.getClaims('Q9000001', 'P571'))).toBeInstanceOf(
			WikimediaApiError,
		);
		expect(await rejectionOf(harness.wikidata.getClaims('Q9000001', 'P571'))).toBeInstanceOf(ParseError);
		expect(await cache.peek(claimsKey('Q9000001', 'P571'))).toBeNull();
		expect(harness.requests).toHaveLength(2);
	});

	it('rejects malformed ids without a request', async () => {
		const harness = createHarness(() => claims('P571'));
		expect(await rejectionOf(harness.wikidata.getClaims('Q1&x=1', 'P571'))).toBeInstanceOf(TypeError);
		expect(await rejectionOf(harness.wikidata.getClaims('Q1', 'P571|P27'))).toBeInstanceOf(TypeError);
		expect(harness.requests).toHaveLength(0);
	});
});
