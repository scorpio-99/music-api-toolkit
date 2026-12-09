const QID_PATTERN = /^Q[1-9]\d*$/;
const PROPERTY_PATTERN = /^P[1-9]\d*$/;
const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
const LANGUAGE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** A Wikidata item id: `Q` and a positive number without leading zeros. */
export function isWikidataQid(value: unknown): value is string {
	return typeof value === 'string' && QID_PATTERN.test(value);
}

export function assertQid(value: unknown): asserts value is string {
	if (!isWikidataQid(value)) throw new TypeError('wikidata: expected a Wikidata item id such as "Q42".');
}

export function assertProperty(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !PROPERTY_PATTERN.test(value)) {
		throw new TypeError('wikidata: expected a Wikidata property id such as "P434".');
	}
}

/** The value of an external-id statement becomes part of a search query: only characters
 *  that cannot end the term or start another one pass. */
export function assertExternalIdValue(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !EXTERNAL_ID_PATTERN.test(value)) {
		throw new TypeError(
			'wikidata: an external id may only contain letters, digits, ".", "_", ":" and "-".',
		);
	}
}

export function assertLanguage(value: unknown): asserts value is string {
	if (typeof value !== 'string' || !LANGUAGE_PATTERN.test(value)) {
		throw new TypeError('wikidata: expected a lower-case language code such as "en" or "zh-min-nan".');
	}
}
