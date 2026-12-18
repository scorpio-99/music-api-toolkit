import { describe, expect, it } from 'vitest';
import {
	assertBaseUrl,
	assertUserAgent,
	decodeHtmlEntities,
	foldName,
	parseRetryAfter,
	redactText,
	redactUrl,
} from '../../src/core/internal';
import { isMusicBrainzId, parseArtistUrlRelations } from '../../src/musicbrainz/parse';
import { assertExternalIdValue, assertLanguage, isWikidataQid } from '../../src/wikidata/ids';
import { editionOfSiteId } from '../../src/wikimedia/editions';
import { isWikimediaHost, parseWikimediaUrl } from '../../src/wikimedia/classify';

/**
 * Every pattern that reads outside input, on 100 kB built to make a backtracking pattern retry
 * each position. A linear pattern takes a few milliseconds on these; a quadratic one takes
 * seconds (the pattern `/\/+$/` took 6 s on the slash run below). The bound is loose so a slow
 * CI machine does not fail it.
 */
const N = 100_000;
const BOUND_MS = 1_000;

function timed(run: () => unknown): number {
	const started = performance.now();
	try {
		run();
	} catch {
		// A refusal is a fine answer; only the time counts.
	}
	return performance.now() - started;
}

const ADVERSARIAL: readonly string[] = [
	'?'.repeat(N),
	'?a'.repeat(N / 2),
	`?${'a'.repeat(N)}`,
	'?a=&'.repeat(N / 4),
	'a:'.repeat(N / 2),
	`${'a'.repeat(N)}:`,
	'/'.repeat(N),
	`${'/'.repeat(N)}x`,
	'\\'.repeat(N),
	'authorization '.repeat(N / 14),
	`authorization${' '.repeat(N)}`,
	`Bearer${' '.repeat(N)}x`,
	'Bearer '.repeat(N / 7),
	'"'.repeat(N),
	`"${'a'.repeat(N)}`,
	'&#'.repeat(N / 2),
	`&#${'1'.repeat(N)}`,
	`&#x${'f'.repeat(N)}`,
	'a.'.repeat(N / 2),
	`${'a.'.repeat(N / 2)}!`,
	`${'a-'.repeat(N / 2)}!`,
	`${'a'.repeat(N)}@`,
	`@${'a'.repeat(N)}`,
	'@'.repeat(N),
	`https://${'a'.repeat(N)}`,
	`https://${'a.'.repeat(N / 2)}`,
	`https://example.org/${'/'.repeat(N)}x`,
	`https://example.org${'/a'.repeat(N / 2)}?`,
	`${'wiki'.repeat(N / 4)}x`,
	`a${'_'.repeat(N)}wik`,
	`${'1'.repeat(N)}.`,
	'+-'.repeat(N / 2),
];

describe('patterns on adversarial input', () => {
	it.each([
		['redactText', (text: string) => redactText(text)],
		[
			'redactText with a URL and secrets',
			(text: string) => redactText(text, `https://h/x?${text}`, ['secret-1']),
		],
		['redactUrl', (text: string) => redactUrl(text)],
		['assertUserAgent', (text: string) => assertUserAgent(`app/1.0 (${text})`)],
		[
			'assertUserAgent contact as an address',
			(text: string) => assertUserAgent(`app/1.0 (${text}@${text})`),
		],
		['assertBaseUrl', (text: string) => assertBaseUrl(text, { provider: 'p' })],
		[
			'assertBaseUrl path',
			(text: string) => assertBaseUrl(`https://example.org/a${text}`, { provider: 'p' }),
		],
		['decodeHtmlEntities', (text: string) => decodeHtmlEntities(text)],
		['foldName', (text: string) => foldName(text)],
		['parseRetryAfter', (text: string) => parseRetryAfter(text)],
		['isWikimediaHost', (text: string) => isWikimediaHost(text)],
		['parseWikimediaUrl', (text: string) => parseWikimediaUrl(text)],
		['parseWikimediaUrl path', (text: string) => parseWikimediaUrl(`https://en.wikipedia.org/${text}`)],
		['isWikidataQid', (text: string) => isWikidataQid(`Q${text}`)],
		['assertExternalIdValue', (text: string) => assertExternalIdValue(text)],
		['assertLanguage', (text: string) => assertLanguage(text)],
		['editionOfSiteId', (text: string) => editionOfSiteId(text)],
		['isMusicBrainzId', (text: string) => isMusicBrainzId(text)],
		[
			'parseArtistUrlRelations',
			(text: string) =>
				parseArtistUrlRelations({
					id: '11111111-1111-4111-8111-111111111111',
					relations: [
						{ type: 'wikidata', url: { resource: `https://www.wikidata.org/wiki/${text}` } },
					],
				}),
		],
	] as const)('%s stays linear', (_name, run) => {
		let worst = 0;
		for (const input of ADVERSARIAL)
			worst = Math.max(
				worst,
				timed(() => run(input)),
			);
		expect(worst).toBeLessThan(BOUND_MS);
	});

	it('the trailing slashes of a base URL are still dropped', () => {
		expect(assertBaseUrl(`https://example.org/api${'/'.repeat(N)}`, { provider: 'p' })).toBe(
			'https://example.org/api',
		);
	});
});
