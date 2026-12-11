import {
	APPLE_MUSIC_DEFAULT_CHUNK_SIZES,
	APPLE_MUSIC_ID_CAPS,
	type AppleMusicBatchOptions,
	type AppleMusicBatchResource,
	type AppleMusicReadOptions,
} from './options';
import { stampList } from './paging';
import {
	idSegment,
	idText,
	withCallTicket,
	type Query,
	type Transport,
	type TransportRequest,
} from './transport';
import type { AppleMusicId } from './types';

interface ByIdRequest {
	resource: AppleMusicBatchResource;
	query?: Query;
	options?: AppleMusicReadOptions;
	ttlMs: number;
}

/** The by-id request of one resource: its cache key is what an id-list answer is noted under. */
function byIdRequest(id: AppleMusicId, request: ByIdRequest): TransportRequest {
	return {
		path: `/${request.resource}/${idSegment(id)}`,
		query: request.query,
		options: request.options,
		ttlMs: request.ttlMs,
		miss: 'resource',
		expect: 'data',
	};
}

/** The entry for `id` in a stored envelope, checked like any other; `undefined` without one. */
function entryIn<T extends { id: string; type: string }>(
	envelope: unknown,
	id: string,
	resource: AppleMusicBatchResource,
	transport: Transport,
): T | undefined {
	const data = (envelope as { data?: unknown } | null | undefined)?.data;
	const entries = stampList<T>(data, resource, transport.logger);
	return entries.find((entry) => entry.id === id);
}

/**
 * The resource `id` as a read with these options finds it already stored and fresh, without a
 * request: under its own by-id entry, or inside the answer of an id-list request that held it
 * (a `getSongs([a, b])` answers a later `getSong(a)` and `getSongs([a])`). The id-list answer
 * is the same document per resource as the by-id one, and its lifetime is the same resource
 * family's.
 */
async function storedEntry<T extends { id: string; type: string }>(
	transport: Transport,
	id: string,
	request: ByIdRequest,
	looked: Map<TransportRequest, Promise<unknown>>,
): Promise<T | undefined> {
	const own = byIdRequest(id, request);
	const direct = entryIn<T>(await transport.storedFresh(own), id, request.resource, transport);
	if (direct !== undefined) return direct;
	const batch = transport.batches.find(transport.keyOf(own));
	if (batch === undefined) return undefined;
	// The note is about where the resource was; the read decides with its own options. One look
	// per id-list answer and call, however many of its resources the call asks for.
	let held = looked.get(batch);
	if (held === undefined) {
		held = transport.storedFresh({ ...batch, options: request.options });
		looked.set(batch, held);
	}
	return entryIn<T>(await held, id, request.resource, transport);
}

/**
 * One resource by id. `null` for a 404 (remembered for `ttl.notFoundMs`) and for an ok answer
 * without an entry: an id missing from a storefront is not an error state of the id. A fresh
 * id-list answer that holds the resource answers without a request.
 */
export async function fetchById<T extends { id: string; type: string }>(
	transport: Transport,
	id: AppleMusicId,
	request: ByIdRequest,
): Promise<T | null> {
	const own = byIdRequest(id, request);
	const batch = transport.batches.find(transport.keyOf(own));
	if (batch !== undefined) {
		const held = entryIn<T>(
			await transport.storedFresh({ ...batch, options: request.options }),
			idText(id),
			request.resource,
			transport,
		);
		if (held !== undefined) return held;
	}
	const envelope = await transport.get(own);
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
	// Validated before any request, like the ids. Every chunk carries the call's ticket: the
	// chunks of one call are served together, not behind every call that started after it.
	const options = withCallTicket(request.options);
	const read: ByIdRequest = { ...request, options };
	transport.storefrontOf(options);

	const byId = new Map<string, T>();
	// What a read with these options already holds fresh is not asked for again.
	const looked = new Map<TransportRequest, Promise<unknown>>();
	const stored = await Promise.all(ordered.map((id) => storedEntry<T>(transport, id, read, looked)));
	const lacking: string[] = [];
	ordered.forEach((id, index) => {
		const entry = stored[index];
		if (entry === undefined) lacking.push(id);
		else byId.set(id, entry);
	});

	const sorted = [...lacking].sort();
	const chunks: string[][] = [];
	for (let start = 0; start < sorted.length; start += chunkSize) {
		chunks.push(sorted.slice(start, start + chunkSize));
	}
	// In parallel; the client's semaphore is what bounds the requests.
	const answers = await Promise.all(
		chunks.map(async (chunk) => {
			const batch: TransportRequest = {
				path: `/${resource}`,
				query: { ...request.query, ids: chunk },
				options,
				ttlMs: request.ttlMs,
				expect: 'data',
			};
			return { batch, envelope: await transport.get(batch) };
		}),
	);

	for (const { batch, envelope } of answers) {
		const entries = stampList<T>(
			(envelope as { data?: unknown } | null)?.data,
			resource,
			transport.logger,
		);
		for (const entry of entries) {
			if (byId.has(entry.id)) continue;
			byId.set(entry.id, entry);
			// Only an id that was asked for: the note must point where the resource really is.
			if (chunkHas(batch, entry.id)) {
				transport.batches.note(transport.keyOf(byIdRequest(entry.id, read)), batch);
			}
		}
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

function chunkHas(batch: TransportRequest, id: string): boolean {
	const ids = batch.query?.ids;
	return Array.isArray(ids) && ids.includes(id);
}
