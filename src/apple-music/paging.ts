import { redactUrl, type Logger } from '../core/internal';
import { APPLE_MUSIC_DEFAULT_TRACK_PAGES, APPLE_MUSIC_MAX_PAGES } from './options';
import type { AppleMusicCollectOptions, AppleMusicReadOptions, AppleMusicTracksOptions } from './options';
import { withCallTicket, type Query, type Transport } from './transport';
import type { AppleMusicPage, AppleMusicTrackList, AppleMusicTrackResource } from './types';

interface ParsedHref {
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
function splitPathAndQuery(pathWithQuery: string): Omit<ParsedHref, 'root'> {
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
 * A path as the transport wants it, from any server-relative form a caller holds: the path
 * after the storefront (`/albums/123`), a `next` href exactly as Apple returned it
 * (`/v1/catalog/de/artists/1/albums?offset=25`), or a route outside the catalog written from
 * the API root (`/v1/storefronts`). A catalog href names its storefront; one that names
 * ANOTHER storefront than the request's throws, because following it would file one
 * country's page under another's cache key. A path that starts with `/v1/` and is not a
 * catalog href is sent as it stands, never appended to the storefront. A `.` or `..` segment
 * throws: a fetch resolves it, and the request would go to another route than the one named.
 */
export function parseCatalogHref(href: string, storefront: string): ParsedHref {
	if (typeof href !== 'string' || href === '') {
		throw new TypeError('apple-music: a path or `next` href must be a non-empty string.');
	}
	const relative = href;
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
	const parts = splitPathAndQuery(rest);
	if (hasDotSegment(parts.path)) {
		throw new TypeError(`apple-music: a path has no '.' or '..' segment, got ${JSON.stringify(href)}.`);
	}
	return { root, ...parts };
}

/** A `.` or `..` segment, spelt out or percent-encoded. */
function hasDotSegment(path: string): boolean {
	for (const segment of path.split('/')) {
		const plain = segment.replace(/%2e/gi, '.');
		if (plain === '.' || plain === '..') return true;
	}
	return false;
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

export function assertCount(name: string, value: number | undefined, minimum: number): void {
	if (value !== undefined && (!Number.isInteger(value) || value < minimum)) {
		throw new RangeError(
			`apple-music: \`${name}\` must be an integer >= ${minimum}, got ${String(value)}.`,
		);
	}
}

function assertMaxPages(maxPages: number): void {
	if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > APPLE_MUSIC_MAX_PAGES) {
		throw new RangeError(
			`apple-music: \`maxPages\` must be an integer from 1 to ${APPLE_MUSIC_MAX_PAGES}, got ${String(maxPages)}.`,
		);
	}
}

/** Anything a URL parser treats as a line break, a space or a control character. */
// eslint-disable-next-line no-control-regex
const UNSAFE_IN_HREF = /[\u0000-\u0020\u007f\\]/;

/**
 * A `next` as the path it names on the client's own host, or `null` when it must not be
 * followed. `next` is the server's text, and the request that follows it carries the developer
 * token: it is followed only as a path under `/v1/` of `baseUrl`. An absolute URL has to spell
 * `baseUrl` itself in front of that path (another host, another port, userinfo: `null`), and a
 * path with a `.` or `..` segment could leave `/v1/` once a fetch resolves it.
 */
function ownPathOf(next: string, baseUrl: string): string | null {
	if (UNSAFE_IN_HREF.test(next)) return null;
	const rest = withoutOwnOrigin(next, baseUrl);
	if (rest === null || !rest.startsWith('/v1/')) return null;
	const end = rest.search(/[?#]/);
	if (hasDotSegment(end === -1 ? rest : rest.slice(0, end))) return null;
	return rest;
}

/**
 * What follows `baseUrl` in an absolute URL (`https://…`, `//…`), the text itself for a path,
 * and `null` for an absolute URL anywhere else: another host, port, scheme or userinfo, or
 * the right host without the path prefix `baseUrl` carries.
 */
export function withoutOwnOrigin(href: string, baseUrl: string): string | null {
	if (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//')) return href;
	if (href.slice(0, baseUrl.length).toLowerCase() !== baseUrl.toLowerCase()) return null;
	const rest = href.slice(baseUrl.length);
	// `https://api.music.apple.com.evil.example/…` starts with the base URL too.
	return rest === '' || /^[/?#]/.test(rest) ? rest : null;
}

/** One spelling per request, so that a `next` which lists its parameters in another order is
 *  still recognised as the page it already was. */
function visitKey(root: string, path: string, query: Query): string {
	const pairs = Object.keys(query)
		.filter((name) => query[name] !== undefined && query[name] !== null)
		.sort()
		.map((name) => `${name}=${String(query[name])}`);
	return `${root} ${path}?${pairs.join('&')}`;
}

interface CollectRequest<T extends { type: string }> {
	path: string;
	query?: Query;
	options?: AppleMusicReadOptions & AppleMusicCollectOptions;
	ttlMs: number;
	/** The resource type the route lists. */
	type: T['type'];
}

interface FollowRequest<T> {
	options?: AppleMusicReadOptions;
	ttlMs: number;
	/** Pages in the result at most, the one handed in included. */
	maxPages: number;
	/** What the first page was asked with and every follow-up has to repeat. */
	carried?: Query;
	/** The request the first page came from, when it was one: a `next` that leads back to it
	 *  is a cycle like any other. */
	first?: { path: string; query: Query };
	/** The checked entries of one page's `data`. */
	entriesOf: (data: unknown) => T[];
}

/**
 * THE `next` loop: from a page already held (`{ data, next }`, an answer or a relationship
 * inside one), through `next` until `maxPages` pages are in the result. Stops at a missing
 * `next`, at an empty page, at a `next` that was already followed (a page that points to
 * itself, a cycle), at a `next` that is not a path under `/v1/` of the client's own host or
 * names another storefront, and at a follow-up page that answers 404. The returned `next` is
 * the href that was NOT followed, or the one whose page was not found. Entries are kept as the pages
 * list them, repeats included: a playlist may hold one song twice. Each followed page is a
 * cache entry of its own.
 */
async function followPages<T>(
	transport: Transport,
	request: FollowRequest<T>,
	firstPage: unknown,
): Promise<AppleMusicPage<T>> {
	const { options, maxPages } = request;
	assertMaxPages(maxPages);
	const storefront = transport.storefrontOf(options);
	const data: T[] = [];
	const visited = new Set<string>();
	if (request.first) visited.add(visitKey('catalog', request.first.path, request.first.query));
	let page = firstPage;
	/** The href the current page was read from; `undefined` for the page handed in. */
	let followed: string | undefined;
	for (let fetched = 1; ; fetched++) {
		// A follow-up page that answered 404: the list goes on somewhere, and is not whole.
		if (page === null && followed !== undefined) {
			transport.logger.warn('apple-music: a `next` page was not found; the list ends early', {
				next: redactUrl(followed),
			});
			return { data, next: followed };
		}
		const raw = (page as { data?: unknown } | null)?.data;
		data.push(...request.entriesOf(raw));
		const next = nextOf(page);
		const rawCount = Array.isArray(raw) ? raw.length : 0;
		if (next === undefined || fetched >= maxPages || rawCount === 0) {
			return next === undefined ? { data } : { data, next };
		}
		const own = ownPathOf(next, transport.baseUrl);
		if (own === null) {
			transport.logger.warn('apple-music: a `next` outside the API was not followed', {
				next: redactUrl(next),
			});
			return { data, next };
		}
		let href: ParsedHref;
		try {
			href = parseCatalogHref(own, storefront);
		} catch {
			// Another storefront's page, or a path with nothing after the storefront: the pages
			// already read are the answer, as for any `next` the walk refuses.
			transport.logger.warn('apple-music: a `next` the walk cannot follow was not followed', {
				next: redactUrl(next),
			});
			return { data, next };
		}
		// Apple's `next` drops the `limit` the first page was asked with (and may drop `l`,
		// which the transport re-appends): without it the follow-up falls back to the default
		// page size. Whether it keeps `sort` is unverified against the live API, and a page
		// from another ordering means duplicates and holes. So everything the first page was
		// asked with travels along unless `next` names it; a query is a record, so no
		// parameter can appear twice. `offset` is the one parameter only `next` decides.
		const query: Query = { ...request.carried, ...href.query };
		const visit = visitKey(href.root, href.path, query);
		if (visited.has(visit)) {
			// Followed again it would answer from the cache, and the walk would spin without a
			// request or a timer ever getting a turn.
			transport.logger.warn('apple-music: a `next` that was already followed ends the walk', {
				next: redactUrl(next),
			});
			return { data, next };
		}
		visited.add(visit);
		followed = next;
		page = await transport.get({
			options,
			ttlMs: request.ttlMs,
			// 404 + 40403 is how the API says "none": an answer, and worth remembering as one.
			miss: 'relationship',
			expect: 'data',
			root: href.root,
			path: href.path,
			query,
		});
	}
}

/**
 * A relationship or view route, followed through `next` for up to `maxPages` pages (default
 * 1). Stops where `followPages` does. The returned `next` is the href that was NOT followed,
 * if any. Each page is a cache entry of its own.
 */
export async function collectPages<T extends { type: string }>(
	transport: Transport,
	request: CollectRequest<T>,
): Promise<AppleMusicPage<T>> {
	const limit = request.options?.limit;
	const maxPages = request.options?.maxPages ?? 1;
	assertCount('limit', limit, 1);
	assertCount('offset', request.options?.offset, 0);
	assertMaxPages(maxPages);
	// Every page carries the call's ticket: a walk keeps its place in the queue.
	const options = withCallTicket(request.options);
	transport.storefrontOf(options);

	const carried: Query = { ...request.query, limit };
	const firstQuery: Query = { ...carried, offset: options?.offset };
	const first = await transport.get({
		options,
		ttlMs: request.ttlMs,
		miss: 'relationship',
		expect: 'data',
		path: request.path,
		query: firstQuery,
	});
	// `null` is the transport's word for a 404 other than code 40403: no such parent here.
	if (first === null) return { data: [], missing: true };
	return followPages<T>(
		transport,
		{
			options,
			ttlMs: request.ttlMs,
			maxPages,
			carried,
			first: { path: request.path, query: firstQuery },
			entriesOf: (data) => stampList<T>(data, request.type, transport.logger),
		},
		first,
	);
}

/** The mixed `tracks` entries of an album or a playlist as returned: `type` comes from the
 *  wire here (it is the discriminator), an entry without one reads as a song, and an entry of
 *  any other type (a library song, a number) is dropped: the types promise one of the two. */
function keepTracks(entries: unknown, logger: Logger): AppleMusicTrackResource[] {
	const tracks: AppleMusicTrackResource[] = [];
	for (const track of keepNamed<Record<string, unknown>>(entries, logger)) {
		if (track.type === undefined) {
			tracks.push({ ...track, type: 'songs' } as unknown as AppleMusicTrackResource);
		} else if (track.type === 'songs' || track.type === 'music-videos') {
			tracks.push(track as unknown as AppleMusicTrackResource);
		} else {
			logger.debug('apple-music: dropped a track of another type', { id: track.id });
		}
	}
	return tracks;
}

interface TracksRequest {
	options?: AppleMusicTracksOptions;
	ttlMs: number;
}

/**
 * The whole `tracks` relationship of the album or playlist `load` answers with: what that
 * answer carries, then the relationship's own `next` for up to `maxPages` pages. That a long album or playlist
 * pages its included `tracks` this way (a `next` on `relationships.tracks`, in the href form
 * of every other `next`) is per Apple documentation and unverified against the live API.
 */
export async function collectTracks(
	transport: Transport,
	load: (options: AppleMusicTracksOptions) => Promise<{ relationships?: { tracks?: unknown } } | null>,
	request: TracksRequest,
): Promise<AppleMusicTrackList> {
	const maxPages = request.options?.maxPages ?? APPLE_MUSIC_DEFAULT_TRACK_PAGES;
	// Before the album or playlist is asked for: a call that cannot be answered costs nothing.
	assertMaxPages(maxPages);
	// The album or playlist and every page of its tracks: one call, one place in the queue.
	const options = withCallTicket(request.options);
	const resource = await load(options);
	if (resource === null) return { data: [], truncated: false, missing: true };
	const page = await followPages<AppleMusicTrackResource>(
		transport,
		{
			options,
			ttlMs: request.ttlMs,
			maxPages,
			entriesOf: (data) => keepTracks(data, transport.logger),
		},
		resource.relationships?.tracks ?? null,
	);
	// A `next` left over is the cap's doing, a page that came back empty, a page that was not
	// found or a `next` the walk refused: either way the list is not known to be whole.
	return { ...page, truncated: page.next !== undefined };
}
