import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParseError, createMemoryCache } from '../../src/core/internal';
import { externalIdKey } from '../../src/wikidata/keys';
import { WikimediaApiError } from '../../src/wikimedia/index';
import { expectNoUnhandledRejection } from '../core/helpers';
import { createHarness, errorBody, rejectionOf, searchHit, searchNone } from './helpers';

const APPLE_ID = '1000000001';
const MBID = '00000000-0000-4000-8000-00000000000a';

afterEach(() => {
	vi.useRealTimers();
});

/** What the statement search makes of one answer body, read through the client. */
function statementSearch(body: unknown): Promise<unknown> {
	return createHarness(() => ({ body })).wikidata.findEntityByExternalId('P2850', APPLE_ID);
}

describe('the statement search answer', () => {
	it('reads the item id and the sitelink count from one answer', async () => {
		expect(await statementSearch(searchHit('Q9000001', 42).body)).toEqual({
			qid: 'Q9000001',
			sitelinkCount: 42,
		});
	});

	it('reports the count as unknown (null) without the page prop or with an unusable one', async () => {
		// Absent is "not known", not "no articles": a caller deciding on articles reads the sitelinks.
		expect(await statementSearch(searchHit('Q9000001').body)).toEqual({
			qid: 'Q9000001',
			sitelinkCount: null,
		});
		for (const raw of ['x', '-3', '1.5', '', null, { n: 1 }, '9'.repeat(20)]) {
			expect(
				await statementSearch({
					query: { pages: { '1': { title: 'Q9000001', pageprops: { 'wb-sitelinks': raw } } } },
				}),
			).toEqual({ qid: 'Q9000001', sitelinkCount: null });
		}
	});

	it('reads a count of 0 as 0, and a count sent as a number or with spaces as that count', async () => {
		for (const [raw, count] of [
			['0', 0],
			[0, 0],
			[' 7 ', 7],
			[12, 12],
		] as const) {
			expect(
				await statementSearch({
					query: { pages: { '1': { title: 'Q9000001', pageprops: { 'wb-sitelinks': raw } } } },
				}),
			).toEqual({ qid: 'Q9000001', sitelinkCount: count });
		}
	});

	it('takes the first page whose title is an item id', async () => {
		expect(
			await statementSearch({
				batchcomplete: '',
				query: { pages: { '1': { title: 'Property:P434' }, '2': { title: 'Q9000002' } } },
			}),
		).toMatchObject({ qid: 'Q9000002' });
	});

	it('reads a finished answer without pages as a miss', async () => {
		expect(await statementSearch({ batchcomplete: '' })).toBeNull();
		expect(await statementSearch({ batchcomplete: true, query: { pages: {} } })).toBeNull();
	});

	it.each([
		['an empty object', {}],
		['a null body', null],
		[
			'a finished answer with warnings',
			{ batchcomplete: '', warnings: { search: { '*': 'cut short' } } },
		],
		['an unfinished continuation', { continue: { gsroffset: 1 } }],
	])('rejects for %s', async (_name, body) => {
		expect(await rejectionOf(statementSearch(body))).toBeInstanceOf(ParseError);
	});
});

describe('findEntityByExternalId', () => {
	it('sends the statement search and reads the hit', async () => {
		const harness = createHarness(() => searchHit('Q9000001', 17));
		expect(await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID)).toEqual({
			qid: 'Q9000001',
			sitelinkCount: 17,
		});

		expect(harness.urls[0]).toContain('gsrsearch=haswbstatement%3AP2850%3D1000000001');
		const params = harness.requests[0];
		expect(params?.get('action')).toBe('query');
		expect(params?.get('generator')).toBe('search');
		expect(params?.get('gsrlimit')).toBe('1');
		expect(params?.get('gsrnamespace')).toBe('0');
		expect(params?.get('prop')).toBe('pageprops');
		expect(params?.get('ppprop')).toBe('wb-sitelinks');
		expect(params?.get('origin')).toBe('*');
		expect(harness.urls[0]?.startsWith('https://www.wikidata.org/w/api.php?')).toBe(true);
	});

	it('accepts a MusicBrainz id as the value', async () => {
		const harness = createHarness(() => searchHit('Q9000002', 3));
		await harness.wikidata.findEntityByExternalId('P434', MBID);
		expect(harness.requests[0]?.get('gsrsearch')).toBe(`haswbstatement:P434=${MBID}`);
	});

	it('asks a busy search backend again and takes the second answer', async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		const harness = createHarness((_params, index) =>
			index === 0 ? errorBody('cirrussearch-too-busy-error') : searchHit('Q9000001', 5),
		);
		const read = harness.wikidata.findEntityByExternalId('P2850', APPLE_ID);
		await vi.advanceTimersByTimeAsync(599);
		expect(harness.requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(await read).toEqual({ qid: 'Q9000001', sitelinkCount: 5 });
		expect(harness.requests).toHaveLength(2);
	});

	it('a logger that throws or rejects does not fail the read it reports on', async () => {
		vi.useFakeTimers();
		await expectNoUnhandledRejection(async () => {
			for (const debug of [
				() => {
					throw new Error('synthetic logger');
				},
				() => Promise.reject(new Error('synthetic logger')) as unknown as void,
			]) {
				const harness = createHarness(
					(_params, index) =>
						index === 0 ? errorBody('cirrussearch-too-busy-error') : searchHit('Q9000001', 5),
					{ logger: { debug, warn: debug } },
				);
				const read = harness.wikidata.findEntityByExternalId('P2850', APPLE_ID);
				await vi.advanceTimersByTimeAsync(1_000);
				expect(await read).toEqual({ qid: 'Q9000001', sitelinkCount: 5 });
			}
		});
	});

	it('gives up on a busy backend after two retries', async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const harness = createHarness(() => errorBody('cirrussearch-too-busy-error'));
		const failure = rejectionOf(harness.wikidata.findEntityByExternalId('P2850', APPLE_ID));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await failure).toMatchObject({ code: 'cirrussearch-too-busy-error' });
		expect(harness.requests).toHaveLength(3);
	});

	it('does not retry any other error code', async () => {
		vi.useFakeTimers();
		const harness = createHarness(() => errorBody('internal_api_error_DBQueryError'));
		const failure = rejectionOf(harness.wikidata.findEntityByExternalId('P2850', APPLE_ID));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await failure).toBeInstanceOf(WikimediaApiError);
		expect(harness.requests).toHaveLength(1);
	});

	// Everything the search syntax could read as an operator, a second term or a quote.
	it.each([
		'1000 0001',
		'1000"0001',
		'1000|0001',
		'a=b',
		'',
		'x y',
		'1000*',
		'1000\\0001',
		'(1000)',
		'1000~',
		'!1000',
		'+1000',
		'1000\n0001',
		'1000\t0001',
		'10\u00e900',
		"1000'0001",
		'1000&0001',
	])('rejects the value %j without a request', async (value) => {
		const harness = createHarness(() => searchNone());
		expect(await rejectionOf(harness.wikidata.findEntityByExternalId('P2850', value))).toBeInstanceOf(
			TypeError,
		);
		expect(harness.requests).toHaveLength(0);
	});

	it('rejects a property that is not a property id without a request', async () => {
		const harness = createHarness(() => searchNone());
		expect(
			await rejectionOf(harness.wikidata.findEntityByExternalId('P2850|P434', APPLE_ID)),
		).toBeInstanceOf(TypeError);
		expect(harness.requests).toHaveLength(0);
	});

	it('stores a finished miss and never an error body or a cut-short answer', async () => {
		const cache = createMemoryCache();
		const key = externalIdKey('P2850', APPLE_ID);
		const answers = [
			errorBody('internal_api_error_DBQueryError'),
			{ body: { batchcomplete: '', warnings: { search: {} } } },
			searchNone(),
		];
		const harness = createHarness((_params, index) => answers[index] ?? searchHit('Q9000009', 1), {
			cache,
		});

		await rejectionOf(harness.wikidata.findEntityByExternalId('P2850', APPLE_ID));
		expect(await cache.peek(key)).toBeNull();
		expect(await rejectionOf(harness.wikidata.findEntityByExternalId('P2850', APPLE_ID))).toBeInstanceOf(
			ParseError,
		);
		expect(await cache.peek(key)).toBeNull();

		expect(await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID)).toBeNull();
		expect(await cache.peek(key)).toMatchObject({ value: null });
		// The remembered miss answers; no fourth request.
		expect(await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID)).toBeNull();
		expect(harness.requests).toHaveLength(3);
	});

	it('stores a hit and shares one request between concurrent callers', async () => {
		const harness = createHarness(() => searchHit('Q9000001', 9));
		const [first, second] = await Promise.all([
			harness.wikidata.findEntityByExternalId('P2850', APPLE_ID),
			harness.wikidata.findEntityByExternalId('P2850', APPLE_ID),
		]);
		expect(first).toEqual(second);
		await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID);
		expect(harness.requests).toHaveLength(1);
	});

	it('asks again after the lifetime of the entry', async () => {
		vi.useFakeTimers();
		const harness = createHarness(() => searchNone(), { ttl: { readsMs: 1_000 } });
		await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID);
		await vi.advanceTimersByTimeAsync(1_001);
		await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID);
		expect(harness.requests).toHaveLength(2);
	});

	it('stores nothing with the cache switched off', async () => {
		const harness = createHarness(() => searchHit('Q9000001', 9), { cache: false });
		await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID);
		await harness.wikidata.findEntityByExternalId('P2850', APPLE_ID);
		expect(harness.requests).toHaveLength(2);
	});
});

describe('searchEntities', () => {
	it('sends the entity search and reads the candidates', async () => {
		const harness = createHarness(() => ({
			body: {
				search: [
					{
						id: 'Q9000001',
						label: 'Example Artist',
						match: { type: 'label', language: 'en', text: 'Example Artist' },
					},
					{
						id: 'Q9000002',
						label: 'Other Name',
						aliases: ['Example Artist'],
						match: { type: 'alias', text: 'Example Artist' },
					},
					{ id: 'P434', label: 'not an item' },
					{ id: 'Q9000003' },
				],
			},
		}));
		expect(await harness.wikidata.searchEntities(' Example Artist ', { language: 'en' })).toEqual([
			{ qid: 'Q9000001', label: 'Example Artist', aliases: [], matchedText: 'Example Artist' },
			{
				qid: 'Q9000002',
				label: 'Other Name',
				aliases: ['Example Artist'],
				matchedText: 'Example Artist',
			},
			{ qid: 'Q9000003', label: null, aliases: [], matchedText: null },
		]);
		const params = harness.requests[0];
		expect(params?.get('action')).toBe('wbsearchentities');
		expect(params?.get('search')).toBe('Example Artist');
		expect(params?.get('language')).toBe('en');
		expect(params?.get('type')).toBe('item');
		expect(params?.get('limit')).toBe('7');
	});

	it('throws for an answer without a result list', async () => {
		const harness = createHarness(() => ({ body: { success: 1 } }));
		expect(
			await rejectionOf(harness.wikidata.searchEntities('Example Artist', { language: 'en' })),
		).toBeInstanceOf(ParseError);
		const empty = createHarness(() => ({ body: { search: [] } }));
		expect(await empty.wikidata.searchEntities('Example Artist', { language: 'en' })).toEqual([]);
	});

	it('shares one request between identical searches in flight, and answers frozen candidates', async () => {
		const harness = createHarness(() => ({ body: { search: [{ id: 'Q9000001', label: 'Example' }] } }));
		const [one, two, other] = await Promise.all([
			harness.wikidata.searchEntities('Example', { language: 'en' }),
			harness.wikidata.searchEntities(' Example ', { language: 'en' }),
			harness.wikidata.searchEntities('Example', { language: 'de' }),
		]);
		expect(harness.requests).toHaveLength(2);
		expect(one).toBe(two);
		expect(other).not.toBe(one);
		expect(Object.isFrozen(one)).toBe(true);
		expect(Object.isFrozen(one[0])).toBe(true);
		expect(Object.isFrozen(one[0]?.aliases)).toBe(true);
		expect(Object.isFrozen(await harness.wikidata.searchEntities('  ', { language: 'en' }))).toBe(true);
	});

	it('is not cached', async () => {
		const harness = createHarness(() => ({ body: { search: [] } }));
		await harness.wikidata.searchEntities('Example Artist', { language: 'en', limit: 3 });
		await harness.wikidata.searchEntities('Example Artist', { language: 'en', limit: 3 });
		expect(harness.requests).toHaveLength(2);
		expect(harness.requests[0]?.get('limit')).toBe('3');
	});

	it('retries a busy backend like the statement search', async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const harness = createHarness((_params, index) =>
			index === 0 ? errorBody('cirrussearch-too-busy-error') : { body: { search: [] } },
		);
		const read = harness.wikidata.searchEntities('Example Artist', { language: 'en' });
		await vi.advanceTimersByTimeAsync(300);
		expect(await read).toEqual([]);
		expect(harness.requests).toHaveLength(2);
	});

	it('answers a blank text without a request and rejects bad options', async () => {
		const harness = createHarness(() => ({ body: { search: [] } }));
		expect(await harness.wikidata.searchEntities('   ', { language: 'en' })).toEqual([]);
		expect(await rejectionOf(harness.wikidata.searchEntities('x', { language: 'EN|de' }))).toBeInstanceOf(
			TypeError,
		);
		for (const limit of [0, 51, 1.5]) {
			expect(
				await rejectionOf(harness.wikidata.searchEntities('x', { language: 'en', limit })),
				String(limit),
			).toBeInstanceOf(RangeError);
		}
		expect(
			await rejectionOf(harness.wikidata.searchEntities(42 as never, { language: 'en' })),
		).toBeInstanceOf(TypeError);
		// Half of an emoji, as a text cut to a length ends: it has no UTF-8 form.
		expect(
			await rejectionOf(harness.wikidata.searchEntities('Example \ud83d', { language: 'en' })),
		).toBeInstanceOf(TypeError);
		expect(harness.requests).toHaveLength(0);
	});

	it('asks for up to 50 candidates, the most the service gives an anonymous client', async () => {
		const harness = createHarness(() => ({ body: { search: [] } }));
		await harness.wikidata.searchEntities('x', { language: 'en', limit: 50 });
		expect(harness.requests[0]?.get('limit')).toBe('50');
	});
});
