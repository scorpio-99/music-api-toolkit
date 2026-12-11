import { isQueueTicket, nonNegativeInteger, nonNegativeNumber, positiveInteger } from '../core/internal';
import { APPLE_MUSIC_MAX_PAGES } from './defaults';
import { APPLE_MUSIC_PROVIDER } from './errors';

// The checks of call arguments: a wrong one is a `TypeError` (wrong kind) or a `RangeError`
// (out of range), thrown before anything is queued. The factory reports the same findings of
// its configuration as `ConfigError`.

const STOREFRONT_PATTERN = /^[a-z]{2}$/;
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** A call argument out of its range. */
export function rangeFailure(message: string): never {
	throw new RangeError(`${APPLE_MUSIC_PROVIDER}: ${message}`);
}

export function assertStorefront(storefront: unknown): asserts storefront is string {
	if (typeof storefront !== 'string' || !STOREFRONT_PATTERN.test(storefront)) {
		throw new TypeError(
			`apple-music: a storefront is two lower-case letters ('us', 'gb'), got ${JSON.stringify(storefront)}.`,
		);
	}
}

export function assertLanguage(language: unknown): asserts language is string {
	if (typeof language !== 'string' || !LANGUAGE_PATTERN.test(language)) {
		throw new TypeError(
			`apple-music: a language is a tag like 'en-GB' or 'de-DE', got ${JSON.stringify(language)}.`,
		);
	}
}

export function assertTicket(ticket: unknown): void {
	if (!isQueueTicket(ticket)) {
		throw new TypeError('apple-music: `ticket` must be a ticket from `createQueueTicket`.');
	}
}

/** `limit` (`minimum` 1) or `offset` (`minimum` 0) of a page, when given. */
export function assertCount(name: string, value: number | undefined, minimum: 0 | 1): void {
	if (value === undefined) return;
	if (minimum === 1) positiveInteger(rangeFailure, name, value);
	else nonNegativeInteger(rangeFailure, name, value);
}

export function assertMaxPages(maxPages: number): void {
	if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > APPLE_MUSIC_MAX_PAGES) {
		throw new RangeError(
			`apple-music: \`maxPages\` must be an integer from 1 to ${APPLE_MUSIC_MAX_PAGES}, got ${String(maxPages)}.`,
		);
	}
}

/** A per-call `cache: { ttlMs }`. 0 is valid: the answer is fetched and not stored. A negative
 *  or non-finite value has no meaning a cache agrees on (one stores nothing, another forever). */
export function perCallTtlMs(cache: unknown): number {
	const ttlMs = (cache as { ttlMs?: unknown } | null)?.ttlMs;
	return nonNegativeNumber(rangeFailure, 'cache.ttlMs', ttlMs);
}

/** An id as the caller means it: trimmed and validated, not yet encoded. */
export function idText(id: unknown): string {
	const text = typeof id === 'number' ? String(id) : id;
	if (typeof text !== 'string' || text.trim() === '') {
		throw new TypeError(
			`apple-music: an id must be a non-empty string or a number, got ${JSON.stringify(id)}.`,
		);
	}
	const trimmed = text.trim();
	// As a path segment a fetch resolves `.` and `..`: the request would leave the resource.
	if (trimmed === '.' || trimmed === '..') {
		throw new TypeError(`apple-music: ${JSON.stringify(trimmed)} is not an id.`);
	}
	try {
		encodeURIComponent(trimmed);
	} catch {
		// A lone surrogate has no UTF-8 form, in a path or in a query.
		throw new TypeError(`apple-music: an id must be well-formed text, got ${JSON.stringify(id)}.`);
	}
	return trimmed;
}

/** An id as a path segment. */
export function idSegment(id: unknown): string {
	return encodeURIComponent(idText(id));
}
