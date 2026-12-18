export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** How long a stored copy may answer a failure of its source by default, on every cache and
 *  client that keeps one: 30 days. */
export const DEFAULT_MAX_STALE_MS = 30 * DAY_MS;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID in its 8-4-4-4-12 hex form, either letter case (a MusicBrainz id). */
export function isUuid(value: unknown): value is string {
	return typeof value === 'string' && UUID_PATTERN.test(value);
}

const STOREFRONT_PATTERN = /^[a-z]{2}$/;

/** An Apple Music storefront code: two lower-case letters (`us`, `gb`). */
export function isStorefrontCode(value: unknown): value is string {
	return typeof value === 'string' && STOREFRONT_PATTERN.test(value);
}

/** `items` cut into runs of at most `size` (a positive integer), in order. */
export function chunksOf<T>(items: readonly T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
	return chunks;
}

/** `items` without repeats, sorted by code unit: one id set, one request and one cache key,
 *  whatever order the caller listed it in. */
export function uniqueSorted(items: readonly string[]): string[] {
	return [...new Set(items)].sort();
}

/** `encodeURIComponent` for caller text: half of a surrogate pair has no UTF-8 form, and the raw
 *  `URIError` would not be the `TypeError` of an invalid argument. The text is not quoted: it may
 *  be a search term. */
export function encodeText(text: string): string {
	try {
		return encodeURIComponent(text);
	} catch {
		throw new TypeError('A request value must be well-formed text (it holds a lone surrogate).');
	}
}

/** `name=value` pairs joined with `&`, both percent-encoded. */
export function queryString(params: Readonly<Record<string, string>>): string {
	return Object.entries(params)
		.map(([name, value]) => `${encodeText(name)}=${encodeText(value)}`)
		.join('&');
}

/** The message of a thrown value for a log line: an `Error`'s `message`, else the value as
 *  text. */
export function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	try {
		return String(error);
	} catch {
		return typeof error;
	}
}

/** `value` when it is a finite number, else `undefined`. */
export function finiteNumberOf(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `true` when `key` is an own property of `object`: a lookup by a caller's or a provider's
 *  key must not reach `constructor` or `__proto__` through the prototype. */
export function hasOwn(object: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(object, key);
}

/** The own entry of `table` under `key`, else `undefined` (see `hasOwn`). */
export function ownValueOf<V>(table: Readonly<Record<string, V>>, key: string): V | undefined {
	return hasOwn(table, key) ? table[key] : undefined;
}
