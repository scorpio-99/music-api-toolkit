import type { WikipediaArticle, WikipediaBiographyCleanupRules } from './types';

/** Opt-in rules for English articles: respelling aids and the "(born …)" clause. */
export const wikipediaEnBiographyCleanup: WikipediaBiographyCleanupRules = Object.freeze({
	pronunciationWords: Object.freeze(['pronunciation']),
	parentheticalWords: Object.freeze(['born']),
});

/** Opt-in rules for German articles: "Aussprache" aids, the "(* 4. April 1998 in …)" birth
 *  convention and the legal-name clauses. */
export const wikipediaDeBiographyCleanup: WikipediaBiographyCleanupRules = Object.freeze({
	pronunciationWords: Object.freeze(['Aussprache']),
	parentheticalWords: Object.freeze(['geboren', 'geb.', 'bürgerlich', 'eigentlich']),
	parentheticalPrefixes: Object.freeze(['*']),
});

/** Concatenates rule lists; `transform`s run in argument order. */
export function mergeWikipediaCleanupRules(
	...rules: readonly (WikipediaBiographyCleanupRules | undefined)[]
): WikipediaBiographyCleanupRules {
	const pronunciationWords: string[] = [];
	const parentheticalWords: string[] = [];
	const parentheticalPrefixes: string[] = [];
	const transforms: ((text: string, article: WikipediaArticle) => string)[] = [];
	for (const rule of rules) {
		if (rule === undefined || rule === null) continue;
		pronunciationWords.push(...(rule.pronunciationWords ?? []));
		parentheticalWords.push(...(rule.parentheticalWords ?? []));
		parentheticalPrefixes.push(...(rule.parentheticalPrefixes ?? []));
		if (typeof rule.transform === 'function') transforms.push(rule.transform);
	}
	const merged: WikipediaBiographyCleanupRules = {};
	if (pronunciationWords.length > 0) merged.pronunciationWords = pronunciationWords;
	if (parentheticalWords.length > 0) merged.parentheticalWords = parentheticalWords;
	if (parentheticalPrefixes.length > 0) merged.parentheticalPrefixes = parentheticalPrefixes;
	if (transforms.length > 0) {
		merged.transform = function runTransforms(text, article) {
			let result = text;
			for (const transform of transforms) result = transform(result, article);
			return result;
		};
	}
	return merged;
}
