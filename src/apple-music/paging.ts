import type { Logger } from '../core/index';
import { APPLE_MUSIC_TRACK_PAGE_CAP } from './options';
import type { AppleMusicCollectOptions, AppleMusicRequestOptions, AppleMusicTracksOptions } from './options';
import type { Query, Transport } from './transport';
import type { AppleMusicPage, AppleMusicTrackList, AppleMusicTrackResource } from './types';

export interface ParsedHref {
	/** `catalog`: `path` follows `/v1/catalog/{storefront}`. `global`: it follows `/v1`. */
	root: 'catalog' | 'global';
	/** Without the query. */
	path: string;
	query: Record<string, string>;
}

function decodeComponent(text: string): string {
	try {
		return decodeURIComponent(text.replace(/\+/g, ' '));
	} catch {
		return text;
	}
}

/** Splits `path?query` into its parts. */
export function splitPathAndQuery(pathWithQuery: string): Omit<ParsedHref, 'root'> {
	const fragment = pathWithQuery.indexOf('#');
	const text = fragment === -1 ? pathWithQuery : pathWithQuery.slice(0, fragment);
	const mark = text.indexOf('?');
	const path = mark === -1 ? text : text.slice(0, mark);
	const query: Record<string, string> = {};
	if (mark !== -1) {
		for (const pair of text.slice(mark + 1).split('&')) {
			if (pair === '') continue;
			const equals = pair.indexOf('=');
			const name = decodeComponent(equals === -1 ? pair : pair.slice(0, equals));
			query[name] = equals === -1 ? '' : decodeComponent(pair.slice(equals + 1));
		}
	}
	return { path, query };
}

/**
 * A path as the transport wants it, from any form a caller holds: the path after the
 * storefront (`/albums/123`), a `next` href exactly as Apple returned it
 * (`/v1/catalog/de/artists/1/albums?offset=25`), or a route outside the catalog written from
 * the API root (`/v1/storefronts`). A catalog href is server-relative and names its
 * storefront; one that names ANOTHER storefront than the request's throws, because following
 * it would file one country's page under another's cache key. A path that starts with `/v1/`
 * and is not a catalog href is sent as it stands, never appended to the storefront.
 */
export function parseCatalogHref(href: string, storefront: string): ParsedHref {
	if (typeof href !== 'string' || href === '') {
		throw new TypeError('apple-music: a path or `next` href must be a non-empty string.');
	}
	// Tolerates an absolute URL: only what follows the host matters.
	const relative = href.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '');
	const prefixed = /^\/v1\/catalog\/([^/?#]+)(.*)$/.exec(relative);
	let rest = relative;
	let root: ParsedHref['root'] = 'catalog';
	if (prefixed) {
		if (prefixed[1] !== storefront) {
			throw new TypeError(
				`apple-music: the href belongs to storefront '${String(prefixed[1])}', the request to '${storefront}'.`,
			);
		}
		rest = prefixed[2] as string;
	} else if (/^\/v1\/[^/?#]/.test(relative)) {
		root = 'global';
		rest = relative.slice('/v1'.length);
	}
	if (!rest.startsWith('/')) {
		throw new TypeError(`apple-music: a path starts with '/', got ${JSON.stringify(href)}.`);
	}
	return { root, ...splitPathAndQuery(rest) };
}

/** The top-level entries the types can promise something about: an `attributes` object with a
 *  string `name`. A nameless record does occur in the catalog; kept, it would break the one
 *  guarantee the types make for as long as the answer stays cached. */
export function keepNamed<T>(entries: unknown, logger: Logger): T[] {
	if (!Array.isArray(entries)) return [];
	const kept: T[] = [];
	for (const entry of entries as unknown[]) {
		const attributes = (entry as { attributes?: { name?: unknown } } | null)?.attributes;
		const id = (entry as { id?: unknown } | null)?.id;
		if (typeof id === 'string' && typeof attributes?.name === 'string') kept.push(entry as T);
		else
			logger.debug('apple-music: dropped a malformed entry', {
				id: typeof id === 'string' ? id : undefined,
			});
	}
	return kept;
}

/** `keepNamed`, with `type` set to the resource the endpoint was asked for: the wire leaves it
 *  out in places. Copies, because a cached envelope is shared between callers. */
export function stampList<T extends { type: string }>(
	entries: unknown,
	type: T['type'],
	logger: Logger,
): T[] {
	return keepNamed<T>(entries, logger).map((entry) => ({ ...entry, type }));
}

function nextOf(envelope: unknown): string | undefined {
	const next = (envelope as { next?: unknown } | null)?.next;
	return typeof next === 'string' && next !== '' ? next : undefined;
}

function assertCount(name: string, value: number | undefined, minimum: number): void {
	if (value !== undefined && (!Number.isInteger(value) || value < minimum)) {
		throw new RangeError(
			`apple-music: \`${name}\` must be an integer >= ${minimum}, got ${String(value)}.`,
		);
	}
}

export interface CollectRequest<T extends { type: string }> {
	path: string;
	query?: Query;
	options?: AppleMusicRequestOptions & AppleMusicCollectOptions;
	ttlMs: number;
	/** The resource type the route lists. */
	type: T['type'];
}

export interface FollowRequest<T> {
	options?: AppleMusicRequestOptions;
	ttlMs: number;
	/** Pages in the result at most, the one handed in included. */
	maxPages: number;
	/** What the first page was asked with and every follow-up has to repeat. */
	carried?: Query;
	/** The checked entries of one page's `data`. */
	entriesOf: (data: unknown) => T[];
}

/**
 * THE `next` loop: from a page already held (`{ data, next }`, an answer or a relationship
 * inside one), through `next` until `maxPages` pages are in the result. Stops at a missing
 * `next` and at an empty page. The returned `next` is the href that was NOT followed, if any.
 * Each followed page is a cache entry of its own.
 */
export async function followPages<T>(
	transport: Transport,
	request: FollowRequest<T>,
	firstPage: unknown,
): Promise<AppleMusicPage<T>> {
	const { options, maxPages } = request;
	assertCount('maxPages', maxPages, 1);
	const storefront = transport.storefrontOf(options);
	const data: T[] = [];
	let page = firstPage;
	for (let fetched = 1; ; fetched++) {
		data.push(...request.entriesOf((page as { data?: unknown } | null)?.data));
		const next = nextOf(page);
		const raw = (page as { data?: unknown } | null)?.data;
		const rawCount = Array.isArray(raw) ? raw.length : 0;
		if (next === undefined || fetched >= maxPages || rawCount === 0) {
			return next === undefined ? { data } : { data, next };
		}
		const href = parseCatalogHref(next, storefront);
		// Apple's `next` drops the `limit` the first page was asked with (and may drop `l`,
		// which the transport re-appends): without it the follow-up falls back to the default
		// page size. Whether it keeps `sort` is unverified against the live API, and a page
		// from another ordering means duplicates and holes. So everything the first page was
		// asked with travels along unless `next` names it; a query is a record, so no
		// parameter can appear twice. `offset` is the one parameter only `next` decides.
		page = await transport.get({
			options,
			ttlMs: request.ttlMs,
			// 404 + 40403 is how the API says "none": an answer, and worth remembering as one.
			miss: 'relationship',
			root: href.root,
			path: href.path,
			query: { ...request.carried, ...href.query },
		});
	}
}

/**
 * A relationship or view route, followed through `next` for up to `maxPages` pages (default
 * 1). Stops at a missing `next` and at an empty page. The returned `next` is the href that was
 * NOT followed, if any. Each page is a cache entry of its own.
 */
export async function collectPages<T extends { type: string }>(
	transport: Transport,
	request: CollectRequest<T>,
): Promise<AppleMusicPage<T>> {
	const { options } = request;
	const limit = options?.limit;
	const maxPages = options?.maxPages ?? 1;
	assertCount('limit', limit, 1);
	assertCount('offset', options?.offset, 0);
	assertCount('maxPages', maxPages, 1);
	transport.storefrontOf(options);

	const carried: Query = { ...request.query, limit };
	const first = await transport.get({
		options,
		ttlMs: request.ttlMs,
		miss: 'relationship',
		path: request.path,
		query: { ...carried, offset: options?.offset },
	});
	return followPages<T>(
		transport,
		{
			options,
			ttlMs: request.ttlMs,
			maxPages,
			carried,
			entriesOf: (data) => stampList<T>(data, request.type, transport.logger),
		},
		first,
	);
}

/** The mixed `tracks` entries of an album or a playlist as returned: `type` comes from the
 *  wire here (it is the discriminator), and an entry without one reads as a song. */
export function keepTracks(entries: unknown, logger: Logger): AppleMusicTrackResource[] {
	return keepNamed<Record<string, unknown>>(entries, logger).map(
		(track) =>
			(track.type === undefined
				? { ...track, type: 'songs' }
				: track) as unknown as AppleMusicTrackResource,
	);
}

export interface TracksRequest {
	options?: AppleMusicTracksOptions;
	ttlMs: number;
}

/**
 * The whole `tracks` relationship of an album or playlist answer: what the answer carries,
 * then the relationship's own `next` for up to the page cap. That a long album or playlist
 * pages its included `tracks` this way (a `next` on `relationships.tracks`, in the href form
 * of every other `next`) is per Apple documentation and unverified against the live API.
 */
export async function collectTracks(
	transport: Transport,
	resource: { relationships?: { tracks?: unknown } } | null,
	request: TracksRequest,
): Promise<AppleMusicTrackList> {
	const page = await followPages<AppleMusicTrackResource>(
		transport,
		{
			options: request.options,
			ttlMs: request.ttlMs,
			maxPages: request.options?.maxPages ?? APPLE_MUSIC_TRACK_PAGE_CAP,
			entriesOf: (data) => keepTracks(data, transport.logger),
		},
		resource?.relationships?.tracks ?? null,
	);
	// A `next` left over is the cap's doing (or a page that came back empty): either way the
	// list is not known to be whole.
	return { ...page, truncated: page.next !== undefined };
}
