import { chunksOf, uniqueSorted, type CachePeek } from '../core/internal';
import { APPLE_MUSIC_DEFAULT_CHUNK_SIZES, APPLE_MUSIC_ID_CAPS, type ResolvedTtl } from './defaults';
import { stampedData } from './entries';
import type { AppleMusicBatchOptions, AppleMusicBatchResource, AppleMusicReadOptions } from './options';
import { withCallTicket, type Query, type Transport, type TransportRequest } from './transport';
import type { AppleMusicId } from './types';
import { idSegment, idText } from './validate';

interface ByIdRequest {
	resource: AppleMusicBatchResource;
	query?: Query;
	options?: AppleMusicReadOptions | undefined;
	ttlMs: number;
}

/** A resource as the by-id routes answer it. */
type Resource = { readonly id: string; readonly type: string };

/** The by-id request of one resource: its cache key is what an id-list answer is noted under. */
function byIdRequest(id: AppleMusicId, request: ByIdRequest): TransportRequest {
	return {
		kind: request.resource,
		path: `/${request.resource}/${idSegment(id)}`,
		query: request.query,
		options: request.options,
		ttlMs: request.ttlMs,
		miss: 'resource',
		expect: 'data',
	};
}

/** The entry for `id` in a stored envelope, checked like any other; `undefined` without one. */
function entryIn<T extends Resource>(
	envelope: unknown,
	id: string,
	resource: AppleMusicBatchResource,
	transport: Transport,
): T | undefined {
	return stampedData<T>(envelope, resource, transport.logger).find((entry) => entry.id === id);
}

/**
 * The resource `id` as a read with these options finds it already stored and fresh, without a
 * request: under its own by-id entry, or inside the answer of an id-list request that held it
 * (a `getSongs([a, b])` answers a later `getSong(a)` and `getSongs([a])`). The id-list answer
 * is the same document per resource as the by-id one, and its lifetime is the same resource
 * family's. Of the two the newer one counts: a `refresh` of either must not be undone by the
 * other. `null`: a remembered miss is newer than the id-list answer; `undefined`: nothing
 * stored answers.
 */
async function storedEntry<T extends Resource>(
	transport: Transport,
	id: string,
	request: ByIdRequest,
	looked: Map<TransportRequest, Promise<CachePeek<unknown> | undefined>>,
): Promise<T | null | undefined> {
	const own = byIdRequest(id, request);
	const direct = await transport.storedFresh(own);
	const directEntry = entryIn<T>(direct?.value, id, request.resource, transport);
	const batch = transport.batches.find(transport.keyOf(own));
	if (batch === undefined) return directEntry;
	// The note is about where the resource was; the read decides with its own options. One look
	// per id-list answer and call, however many of its resources the call asks for.
	let held = looked.get(batch);
	if (held === undefined) {
		held = transport.storedFresh({ ...batch, options: request.options });
		looked.set(batch, held);
	}
	const listed = await held;
	if (direct !== undefined && (listed === undefined || direct.ageMs <= listed.ageMs)) {
		// Asked for again, the id could form the key of the older list, which would then answer.
		return directEntry ?? (listed === undefined ? undefined : null);
	}
	return entryIn<T>(listed?.value, id, request.resource, transport) ?? directEntry;
}

/**
 * One resource by id. `null` for a 404 (remembered for `ttl.notFoundMs`) and for an ok answer
 * without an entry: an id missing from a storefront is not an error state of the id. A fresh
 * id-list answer that holds the resource answers without a request, unless what is stored under
 * the resource's own entry is newer.
 */
export async function fetchById<T extends Resource>(
	transport: Transport,
	id: AppleMusicId,
	request: ByIdRequest,
): Promise<T | null> {
	const own = byIdRequest(id, request);
	const batch = transport.batches.find(transport.keyOf(own));
	if (batch !== undefined) {
		const [direct, listed] = await Promise.all([
			transport.storedFresh(own),
			transport.storedFresh({ ...batch, options: request.options }),
		]);
		if (listed !== undefined && (direct === undefined || listed.ageMs < direct.ageMs)) {
			const held = entryIn<T>(listed.value, idText(id), request.resource, transport);
			if (held !== undefined) return held;
		}
	}
	const envelope = await transport.get(own);
	return stampedData<T>(envelope, request.resource, transport.logger)[0] ?? null;
}

/** The ids of a call as it means them: validated, trimmed, without repeats, in its order. */
function orderedIds(ids: readonly AppleMusicId[]): string[] {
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
	return ordered;
}

function chunkSizeOf(resource: AppleMusicBatchResource, chunkSize: number | undefined): number {
	const cap = APPLE_MUSIC_ID_CAPS[resource];
	const size = chunkSize ?? APPLE_MUSIC_DEFAULT_CHUNK_SIZES[resource];
	if (!Number.isInteger(size) || size < 1 || size > cap) {
		throw new RangeError(
			`apple-music: \`chunkSize\` for ${resource} must be an integer from 1 to ${cap}, got ${String(size)}.`,
		);
	}
	return size;
}

function chunkHas(batch: TransportRequest, id: string): boolean {
	const ids = batch.query?.ids;
	return Array.isArray(ids) && ids.includes(id);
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
export async function fetchByIds<T extends Resource>(
	transport: Transport,
	ids: readonly AppleMusicId[],
	request: ByIdRequest & { chunkSize?: number | undefined },
): Promise<T[]> {
	const { resource } = request;
	const chunkSize = chunkSizeOf(resource, request.chunkSize);
	const ordered = orderedIds(ids);
	if (ordered.length === 0) return [];
	// Validated before any request, like the ids. Every chunk carries the call's ticket: the
	// chunks of one call are served together, not behind every call that started after it.
	const options = withCallTicket(request.options);
	const read: ByIdRequest = { ...request, options };
	transport.storefrontOf(options);

	const byId = new Map<string, T>();
	// What a read with these options already holds fresh is not asked for again.
	const looked = new Map<TransportRequest, Promise<CachePeek<unknown> | undefined>>();
	const stored = await Promise.all(ordered.map((id) => storedEntry<T>(transport, id, read, looked)));
	const lacking: string[] = [];
	ordered.forEach((id, index) => {
		const entry = stored[index];
		if (entry === undefined) lacking.push(id);
		else if (entry !== null) byId.set(id, entry);
	});

	// In parallel; the client's semaphore is what bounds the requests.
	const answers = await Promise.all(
		chunksOf(uniqueSorted(lacking), chunkSize).map(async (chunk) => {
			const batch: TransportRequest = {
				kind: resource,
				path: `/${resource}`,
				query: { ...request.query, ids: chunk },
				options,
				ttlMs: request.ttlMs,
				expect: 'data',
				emptyIsMiss: true,
			};
			return { batch, envelope: await transport.get(batch) };
		}),
	);

	for (const { batch, envelope } of answers) {
		for (const entry of stampedData<T>(envelope, resource, transport.logger)) {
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

/** The time-to-live field of each resource family read by id. */
const TTL_FIELDS = {
	songs: 'songMs',
	albums: 'albumMs',
	'music-videos': 'musicVideoMs',
	artists: 'artistMs',
	playlists: 'playlistMs',
} as const satisfies Readonly<Record<AppleMusicBatchResource, keyof ResolvedTtl>>;

/** The options a by-id read of a resource takes: `include` and `extend` go to the query. */
interface ByIdOptions extends AppleMusicReadOptions {
	include?: readonly string[] | undefined;
	extend?: readonly string[] | undefined;
}

/** The two reads every resource family has: one by id (`null` when unknown) and a list of
 *  ids (in the caller's order), with `include`/`extend` and the family's time to live. */
export interface ByIdMethods<T, O extends ByIdOptions> {
	readonly one: (id: AppleMusicId, options?: O) => Promise<T | null>;
	readonly many: (ids: readonly AppleMusicId[], options?: O & AppleMusicBatchOptions) => Promise<T[]>;
}

export function byIdMethods<T extends Resource, O extends ByIdOptions>(
	transport: Transport,
	resource: AppleMusicBatchResource,
): ByIdMethods<T, O> {
	const ttlMs = transport.ttl[TTL_FIELDS[resource]];
	return {
		one: (id, options) =>
			fetchById<T>(transport, id, {
				resource,
				query: { include: options?.include, extend: options?.extend },
				options,
				ttlMs,
			}),
		many: (ids, options) =>
			fetchByIds<T>(transport, ids, {
				resource,
				query: { include: options?.include, extend: options?.extend },
				options,
				ttlMs,
				chunkSize: options?.chunkSize,
			}),
	};
}
