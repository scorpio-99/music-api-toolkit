import { assertCallOptions } from './arguments';
import type { WikipediaArticle, WikipediaBiographyCleanupRules } from './types';

/** Opt-in rules for English articles: respelling aids and the "(born …)" clause, which the
 *  English style writes in lower case at the start of the parenthetical or of one of its `;`
 *  parts. A capitalised "(Born to Shine, 2011)" is a title and stays. */
export const WIKIPEDIA_EN_BIOGRAPHY_CLEANUP: Readonly<WikipediaBiographyCleanupRules> = Object.freeze({
	pronunciationWords: Object.freeze(['pronunciation']),
	parentheticalPrefixes: Object.freeze(['born']),
});

/** Opt-in rules for German articles: "Aussprache" aids, the "(* 4. April 1998 in …)" birth
 *  convention and the clauses that open with the birth or legal name ("geboren", "geb.",
 *  "bürgerlich"), each at the start of the parenthetical or of one of its `;` parts. */
export const WIKIPEDIA_DE_BIOGRAPHY_CLEANUP: Readonly<WikipediaBiographyCleanupRules> = Object.freeze({
	pronunciationWords: Object.freeze(['Aussprache']),
	parentheticalPrefixes: Object.freeze(['*', 'geboren', 'geb.', 'bürgerlich']),
});

/** The fields of a rule object that are word lists. */
export const LIST_FIELDS = ['pronunciationWords', 'parentheticalWords', 'parentheticalPrefixes'] as const;
/** Every field a rule object may carry. */
export const RULE_FIELDS: readonly string[] = [...LIST_FIELDS, 'transform'];

/** The merge without the field check: for rules a client has already checked. */
export function mergeRules(
	rules: readonly (WikipediaBiographyCleanupRules | null | undefined)[],
): WikipediaBiographyCleanupRules {
	const lists: Record<(typeof LIST_FIELDS)[number], string[]> = {
		pronunciationWords: [],
		parentheticalWords: [],
		parentheticalPrefixes: [],
	};
	const transforms: ((text: string, article: WikipediaArticle) => string)[] = [];
	for (const rule of rules) {
		if (rule === undefined || rule === null) continue;
		for (const field of LIST_FIELDS) {
			const list: unknown = rule[field];
			if (list === undefined) continue;
			if (!Array.isArray(list)) {
				throw new TypeError(`wikipedia: \`${field}\` must be an array of strings.`);
			}
			lists[field].push(...(list as string[]));
		}
		if (typeof rule.transform === 'function') transforms.push(rule.transform);
	}
	const merged: {
		-readonly [Field in keyof WikipediaBiographyCleanupRules]: WikipediaBiographyCleanupRules[Field];
	} = {};
	for (const field of LIST_FIELDS) {
		if (lists[field].length > 0) merged[field] = lists[field];
	}
	if (transforms.length > 0) {
		merged.transform = function runTransforms(text, article) {
			let result = text;
			for (const transform of transforms) result = transform(result, article);
			return result;
		};
	}
	return merged;
}

/** Concatenates rule lists; `transform`s run in argument order. `undefined` and `null`
 *  arguments are skipped. Throws `TypeError` for a rule list that is not an array (a string
 *  would be spread into one-letter rules) and for a field no rule object has. */
export function mergeWikipediaCleanupRules(
	...rules: readonly (WikipediaBiographyCleanupRules | undefined)[]
): WikipediaBiographyCleanupRules {
	for (const rule of rules) {
		if (rule !== null) assertCallOptions('rules', rule, RULE_FIELDS);
	}
	return mergeRules(rules);
}
