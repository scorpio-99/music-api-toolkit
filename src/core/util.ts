export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID in its 8-4-4-4-12 hex form, either letter case (a MusicBrainz id). */
export function isUuid(value: unknown): value is string {
	return typeof value === 'string' && UUID_PATTERN.test(value);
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

/** `name=value` pairs joined with `&`, both percent-encoded. */
export function queryString(params: Readonly<Record<string, string>>): string {
	return Object.entries(params)
		.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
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
