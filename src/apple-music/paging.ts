import { redactUrl } from '../core/internal';
import { APPLE_MUSIC_DEFAULT_TRACK_PAGES } from './defaults';
import { keepTracks, stampList } from './entries';
import { ownPathOf, parseCatalogHref, type ParsedHref } from './href';
import type { AppleMusicCollectOptions, AppleMusicTracksOptions } from './options';
import { withCallTicket, type Query, type ReadKind, type Transport } from './transport';
import type { AppleMusicRelationshipPage, AppleMusicTrackList, AppleMusicTrackResource } from './types';
import { assertCount, assertMaxPages } from './validate';

function nextOf(envelope: unknown): string | undefined {
	const next = (envelope as { next?: unknown } | null)?.next;
	return typeof next === 'string' && next !== '' ? next : undefined;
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

interface CollectRequest<T extends { readonly type: string }> {
	/** The resource family of the parent, for the stale signal. */
	kind: ReadKind;
	path: string;
	query?: Query;
	options?: AppleMusicCollectOptions | undefined;
	ttlMs: number;
	/** The resource type the route lists. */
	type: T['type'];
}

interface FollowRequest<T> {
	kind: ReadKind;
	options?: AppleMusicCollectOptions | AppleMusicTracksOptions | undefined;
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
): Promise<AppleMusicRelationshipPage<T>> {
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
			kind: request.kind,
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
export async function collectPages<T extends { readonly type: string }>(
	transport: Transport,
	request: CollectRequest<T>,
): Promise<AppleMusicRelationshipPage<T>> {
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
		kind: request.kind,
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
			kind: request.kind,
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

interface TracksRequest {
	kind: 'albums' | 'playlists';
	options?: AppleMusicTracksOptions | undefined;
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
	load: (
		options: AppleMusicTracksOptions,
	) => Promise<{ readonly relationships?: { readonly tracks?: unknown } } | null>,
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
			kind: request.kind,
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
