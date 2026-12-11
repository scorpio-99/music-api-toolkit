import { describe, expect, it } from 'vitest';
import { WikimediaApiError } from '../../src/wikimedia/index';
import { claims, createHarness, entities, errorBody, labelsOf, rankedClaim, rejectionOf } from './helpers';

function genre(n: number): string {
	return `Q${9100000 + n}`;
}

describe('getGenres', () => {
	it('puts preferred genres first, drops deprecated ones, falls back to the multilingual label and omits unlabeled ones', async () => {
		const harness = createHarness((params) => {
			if (params.get('action') === 'wbgetclaims') {
				return claims(
					'P136',
					rankedClaim({ id: genre(1) }),
					rankedClaim({ id: genre(2) }, 'deprecated'),
					rankedClaim({ id: genre(3) }, 'preferred'),
					rankedClaim({ id: genre(4) }),
					rankedClaim({ id: genre(5) }),
					rankedClaim({ id: genre(1) }),
				);
			}
			return entities({
				[genre(1)]: labelsOf({ en: 'example rock' }),
				[genre(3)]: labelsOf({ mul: 'Examplewave' }),
				[genre(4)]: labelsOf({ fr: 'exemple' }),
				[genre(5)]: labelsOf({ de: 'Beispielpop', mul: 'Example pop' }),
			});
		});

		expect(await harness.wikidata.getGenres('Q9000001', { languages: ['en', 'de'] })).toEqual([
			{ qid: genre(3), label: 'Examplewave' },
			{ qid: genre(1), label: 'example rock' },
			{ qid: genre(5), label: 'Beispielpop' },
		]);
		expect(harness.requests).toHaveLength(2);
		expect(harness.requests[0]?.get('property')).toBe('P136');
		expect(harness.requests[1]?.get('ids')).toBe([genre(3), genre(1), genre(4), genre(5)].join('|'));
		expect(harness.requests[1]?.get('languages')).toBe('en|de|mul');

		await harness.wikidata.getGenres('Q9000001', { languages: ['en', 'de'] });
		expect(harness.requests).toHaveLength(2);
	});

	it('caps the genres at the limit, 8 by default', async () => {
		const harness = createHarness((params) => {
			if (params.get('action') === 'wbgetclaims') {
				return claims(
					'P136',
					...Array.from({ length: 12 }, (_, n) => rankedClaim({ id: genre(n + 1) })),
				);
			}
			const ids = (params.get('ids') ?? '').split('|');
			return entities(Object.fromEntries(ids.map((qid) => [qid, labelsOf({ en: `genre ${qid}` })])));
		});
		expect(await harness.wikidata.getGenres('Q9000001', { languages: ['en'] })).toHaveLength(8);
		const limited = await harness.wikidata.getGenres('Q9000001', { languages: ['en'], limit: 2 });
		expect(limited.map((entry) => entry.qid)).toEqual([genre(1), genre(2)]);
		expect(
			await rejectionOf(harness.wikidata.getGenres('Q9000001', { languages: ['en'], limit: 0 })),
		).toBeInstanceOf(RangeError);
	});

	it('rejects a language list that is missing or empty without a request', async () => {
		const harness = createHarness(() => claims('P136'));
		for (const options of [{}, { languages: [] }, { languages: 'en' }]) {
			expect(
				await rejectionOf(harness.wikidata.getGenres('Q9000001', options as never)),
				JSON.stringify(options),
			).toBeInstanceOf(TypeError);
		}
		expect(harness.requests).toHaveLength(0);
	});

	it('sends no label request for an item without genres', async () => {
		const harness = createHarness(() => claims('P136'));
		expect(await harness.wikidata.getGenres('Q9000001', { languages: ['en'] })).toEqual([]);
		expect(harness.requests).toHaveLength(1);
	});

	it('rejects when the label read fails and repeats only that read', async () => {
		let labelReads = 0;
		const harness = createHarness((params) => {
			if (params.get('action') === 'wbgetclaims') return claims('P136', rankedClaim({ id: genre(1) }));
			labelReads++;
			return labelReads === 1
				? errorBody('internal_api_error')
				: entities({ [genre(1)]: labelsOf({ en: 'example rock' }) });
		});
		expect(
			await rejectionOf(harness.wikidata.getGenres('Q9000001', { languages: ['en'] })),
		).toBeInstanceOf(WikimediaApiError);
		expect(await harness.wikidata.getGenres('Q9000001', { languages: ['en'] })).toEqual([
			{ qid: genre(1), label: 'example rock' },
		]);
		expect(harness.requests.map((params) => params.get('action'))).toEqual([
			'wbgetclaims',
			'wbgetentities',
			'wbgetentities',
		]);
	});
});
