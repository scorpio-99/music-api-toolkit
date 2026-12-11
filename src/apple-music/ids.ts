import {
	APPLE_MUSIC_DEFAULT_CHUNK_SIZES,
	APPLE_MUSIC_ID_CAPS,
	type AppleMusicBatchOptions,
	type AppleMusicBatchResource,
	type AppleMusicReadOptions,
} from './options';
import { stampList } from './paging';
import { idSegment, idText, type Query, type Transport } from './transport';
import type { AppleMusicId } from './types';

interface ByIdRequest {
	resource: AppleMusicBatchResource;
	query?: Query;
	options?: AppleMusicReadOptions;
	ttlMs: number;
}

/**
 * One resource by id. `null` for a 404 (remembered for `ttl.notFoundMs`) and for an ok answer
 * without an entry: an id missing from a storefront is not an error state of the id.
 */
export async function fetchById<T extends { id: string; type: string }>(
	transport: Transport,
	id: AppleMusicId,
	request: ByIdRequest,
): Promise<T | null> {
	const envelope = await transport.get({
		path: `/${request.resource}/${idSegment(id)}`,
		query: request.query,
		options: request.options,
		ttlMs: request.ttlMs,
		miss: 'resource',
		expect: 'data',
	});
	const entries = stampList<T>(
		(envelope as { data?: unknown } | null)?.data,
		request.resource,
		transport.logger,
	);
	return entries[0] ?? null;
}

/**
 * Resources by a list of ids. The ids are de-duplicated and SORTED before they are cut into
 * chunks, so the cache entries do not depend on the caller's order; the result is put back
 * into the caller's order (first occurrence), without the ids Apple did not return and without
 * entries under an id that was not asked for.
 *
 * One failed chunk rejects the whole call: a partial list must never pass as the answer for
 * the full id set. The chunks that succeeded stay cached, so the repeat is cheap.
 */
export async function fetchByIds<T extends { id: string; type: string }>(
	transport: Transport,
	ids: readonly AppleMusicId[],
	request: ByIdRequest & { chunkSize?: AppleMusicBatchOptions['chunkSize'] },
): Promise<T[]> {
	const { resource } = request;
	const cap = APPLE_MUSIC_ID_CAPS[resource];
	const chunkSize = request.chunkSize ?? APPLE_MUSIC_DEFAULT_CHUNK_SIZES[resource];
	if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > cap) {
		throw new RangeError(
			`apple-music: \`chunkSize\` for ${resource} must be an integer from 1 to ${cap}, got ${String(chunkSize)}.`,
		);
	}
	if (!Array.isArray(ids)) throw new TypeError('apple-music: `ids` must be an array.');

	const ordered: string[] = [];
	const seen = new Set<string>();
	for (const id of ids as readonly AppleMusicId[]) {
		// Validated like a path segment, sent as a query value.
		const text = idText(id);
		if (text.includes(','))
			throw new TypeError(`apple-music: an id cannot contain a comma: ${JSON.stringify(id)}.`);
		if (seen.has(text)) continue;
		seen.add(text);
		ordered.push(text);
	}
	if (ordered.length === 0) return [];
	// Validated before any request, like the ids.
	transport.storefrontOf(request.options);

	const sorted = [...ordered].sort();
	const chunks: string[][] = [];
	for (let start = 0; start < sorted.length; start += chunkSize) {
		chunks.push(sorted.slice(start, start + chunkSize));
	}
	// In parallel; the client's semaphore is what bounds the requests.
	const envelopes = await Promise.all(
		chunks.map((chunk) =>
			transport.get({
				path: `/${resource}`,
				query: { ...request.query, ids: chunk },
				options: request.options,
				ttlMs: request.ttlMs,
				expect: 'data',
			}),
		),
	);

	const byId = new Map<string, T>();
	for (const envelope of envelopes) {
		const entries = stampList<T>(
			(envelope as { data?: unknown } | null)?.data,
			resource,
			transport.logger,
		);
		for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
	}
	const result: T[] = [];
	for (const id of ordered) {
		const entry = byId.get(id);
		if (entry !== undefined) result.push(entry);
	}
	// The result holds only what was asked for. An entry under another id (Apple answering an
	// id with its replacement; unverified against the live API) is left out, not silently.
	if (byId.size > result.length) {
		transport.logger.debug('apple-music: entries under ids that were not requested', {
			resource,
			count: byId.size - result.length,
		});
	}
	return result;
}
