import { fetchById, fetchByIds } from './ids';
import type {
	AppleMusicArtistBatchOptions,
	AppleMusicArtistOptions,
	AppleMusicArtistRelationshipOptions,
	AppleMusicCollectOptions,
	AppleMusicReadOptions,
} from './options';
import { collectPages } from './paging';
import { idSegment, type Transport } from './transport';
import type {
	AppleMusicAlbumResource,
	AppleMusicArtistResource,
	AppleMusicArtistViewItem,
	AppleMusicArtistViewName,
	AppleMusicId,
	AppleMusicMusicVideoResource,
	AppleMusicPage,
} from './types';

/** What each view lists. */
const VIEW_TYPES: Readonly<
	Record<AppleMusicArtistViewName, AppleMusicArtistViewItem<AppleMusicArtistViewName>['type']>
> = {
	'top-songs': 'songs',
	'similar-artists': 'artists',
	'full-albums': 'albums',
	singles: 'albums',
	'latest-release': 'albums',
	'featured-playlists': 'playlists',
	'top-music-videos': 'music-videos',
	'appears-on-albums': 'albums',
	'compilation-albums': 'albums',
	'live-albums': 'albums',
	'featured-albums': 'albums',
};

export interface ArtistMethods {
	/** `/artists/{id}`, with `views` when named. `null` for an id this storefront does not
	 *  carry (HTTP 404, remembered for `ttl.notFoundMs`; it never throws). The entries inside
	 *  `views` are passed through unchecked (`AppleMusicNested`). */
	getArtist(id: AppleMusicId, options?: AppleMusicArtistOptions): Promise<AppleMusicArtistResource | null>;
	/** `/artists?ids=`. Has no `views` option on purpose: the multi-id endpoint does not
	 *  reliably fill the `views` bucket — most artists come back without it. Views need one
	 *  `getArtist` per artist. */
	getArtists(
		ids: readonly AppleMusicId[],
		options?: AppleMusicArtistBatchOptions,
	): Promise<AppleMusicArtistResource[]>;
	/** One view as its own paged route, `/artists/{id}/view/{view}`, entries checked. An
	 *  artist without entries answers an empty page, and so does an artist id the storefront
	 *  does not carry (any 404 of the route but code 40403; remembered for `ttl.notFoundMs`),
	 *  whose page says so with `missing: true`. */
	getArtistView<V extends AppleMusicArtistViewName>(
		id: AppleMusicId,
		view: V,
		options?: AppleMusicCollectOptions & AppleMusicReadOptions,
	): Promise<AppleMusicPage<AppleMusicArtistViewItem<V>>>;
	/** The raw `albums` relationship: EVERY edition — deluxe, regional and pre-order variants,
	 *  the same release under several ids, roughly ten times the `full-albums` view. The source
	 *  for "newest releases" (with `sort: '-releaseDate'`); for "their albums" use the views.
	 *  An artist without albums answers an empty page (404 with code 40403, remembered like
	 *  any page), and so does an artist id the storefront does not carry (any other 404,
	 *  remembered for `ttl.notFoundMs`), whose page carries `missing: true`: a 404 of this
	 *  route never throws, and the result tells the two apart. */
	getArtistAlbums(
		id: AppleMusicId,
		options?: AppleMusicArtistRelationshipOptions,
	): Promise<AppleMusicPage<AppleMusicAlbumResource>>;
	/** The `music-videos` relationship. An artist without videos answers an empty page; a 404
	 *  is treated as on `getArtistAlbums`. */
	getArtistMusicVideos(
		id: AppleMusicId,
		options?: AppleMusicArtistRelationshipOptions,
	): Promise<AppleMusicPage<AppleMusicMusicVideoResource>>;
}

export function createArtistMethods(transport: Transport): ArtistMethods {
	function getArtist(
		id: AppleMusicId,
		options?: AppleMusicArtistOptions,
	): Promise<AppleMusicArtistResource | null> {
		const withViews = options?.views !== undefined && options.views.length > 0;
		return fetchById<AppleMusicArtistResource>(transport, id, {
			resource: 'artists',
			query: { views: options?.views, include: options?.include, extend: options?.extend },
			options,
			ttlMs: withViews ? transport.ttl.artistViewsMs : transport.ttl.artistMs,
		});
	}

	function getArtists(
		ids: readonly AppleMusicId[],
		options?: AppleMusicArtistBatchOptions,
	): Promise<AppleMusicArtistResource[]> {
		return fetchByIds<AppleMusicArtistResource>(transport, ids, {
			resource: 'artists',
			query: { include: options?.include, extend: options?.extend },
			options,
			ttlMs: transport.ttl.artistMs,
			chunkSize: options?.chunkSize,
		});
	}

	async function getArtistView<V extends AppleMusicArtistViewName>(
		id: AppleMusicId,
		view: V,
		options?: AppleMusicCollectOptions & AppleMusicReadOptions,
	): Promise<AppleMusicPage<AppleMusicArtistViewItem<V>>> {
		// An own property only: `toString` or `__proto__` would find what every object inherits.
		const type = Object.prototype.hasOwnProperty.call(VIEW_TYPES, view) ? VIEW_TYPES[view] : undefined;
		if (type === undefined)
			throw new TypeError(`apple-music: unknown artist view ${JSON.stringify(view)}.`);
		const page = await collectPages<{ type: string }>(transport, {
			path: `/artists/${idSegment(id)}/view/${view}`,
			options,
			ttlMs: transport.ttl.artistRelationshipMs,
			type,
		});
		return page as AppleMusicPage<AppleMusicArtistViewItem<V>>;
	}

	async function getArtistAlbums(
		id: AppleMusicId,
		options?: AppleMusicArtistRelationshipOptions,
	): Promise<AppleMusicPage<AppleMusicAlbumResource>> {
		return await collectPages<AppleMusicAlbumResource>(transport, {
			path: `/artists/${idSegment(id)}/albums`,
			query: { sort: options?.sort },
			options,
			ttlMs: transport.ttl.artistRelationshipMs,
			type: 'albums',
		});
	}

	async function getArtistMusicVideos(
		id: AppleMusicId,
		options?: AppleMusicArtistRelationshipOptions,
	): Promise<AppleMusicPage<AppleMusicMusicVideoResource>> {
		return await collectPages<AppleMusicMusicVideoResource>(transport, {
			path: `/artists/${idSegment(id)}/music-videos`,
			query: { sort: options?.sort },
			options,
			ttlMs: transport.ttl.artistRelationshipMs,
			type: 'music-videos',
		});
	}

	return { getArtist, getArtists, getArtistView, getArtistAlbums, getArtistMusicVideos };
}
