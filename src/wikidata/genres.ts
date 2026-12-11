import { cachedRead, partOptions, type WikidataContext } from './context';
import { getClaims, wikidataItemIdOf } from './claims';
import { getLabels } from './entities';
import { assertLanguage, assertQid } from './ids';
import { genresKey } from './keys';
import type { WikidataEntityLabel, WikidataGenresOptions } from './types';

const GENRE_PROPERTY = 'P136';
const DEFAULT_GENRE_LIMIT = 8;

export async function getGenres(
	context: WikidataContext,
	qid: string,
	options: WikidataGenresOptions,
): Promise<readonly WikidataEntityLabel[]> {
	assertQid(qid);
	if (!Array.isArray(options?.languages) || options.languages.length === 0) {
		throw new TypeError('wikidata: `languages` must be a non-empty array of language codes.');
	}
	for (const language of options.languages) assertLanguage(language);
	const languages = options.languages as readonly string[];
	// `null` is not "left out": only a missing value takes the default.
	const limit = options.limit === undefined ? DEFAULT_GENRE_LIMIT : options.limit;
	if (!Number.isInteger(limit) || limit < 1)
		throw new RangeError('wikidata: `limit` must be a positive integer.');
	// A refresh reaches the claims: the assembled list is only as new as what it is built from.
	// The labels of the genre items stay cached reads; a label is not what a refresh is after.
	const { priority, refresh, ticket, maxQueueMs } = options;

	return cachedRead<readonly WikidataEntityLabel[]>(
		context,
		'genres',
		genresKey(languages, limit, qid),
		async () => {
			const claims = await getClaims(
				context,
				qid,
				GENRE_PROPERTY,
				partOptions({ priority, refresh, ticket, maxQueueMs }),
			);
			const genreIds: string[] = [];
			for (const claim of claims) {
				const id = wikidataItemIdOf(claim.value);
				if (id !== null && !genreIds.includes(id)) genreIds.push(id);
			}
			const kept = genreIds.slice(0, limit);
			if (kept.length === 0) return [];
			const labels = await getLabels(context, kept, {
				...partOptions({ priority, ticket, maxQueueMs }),
				languages,
			});
			const genres: WikidataEntityLabel[] = [];
			for (const id of kept) {
				const label = labels[id];
				if (typeof label === 'string') genres.push({ qid: id, label });
			}
			return genres;
		},
		options,
	);
}
