import { fetchById, fetchByIds } from './ids';
import type {
	AppleMusicArtistBatchOptions,
	AppleMusicArtistOptions,
	AppleMusicArtistRelationshipOptions,
	AppleMusicCollectOptions,
	AppleMusicRequestOptions,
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
	/** `/artists/{id}`, with `views` when named. `null` for an unknown id. */
	getArtist(id: AppleMusicId, options?: AppleMusicArtistOptions): Promise<AppleMusicArtistResource | null>;
	/** `/artists?ids=`. Has no `views` option on purpose: the multi-id endpoint does not
	 *  reliably fill the `views` bucket — most artists come back without it. Views need one
	 *  `getArtist` per artist. */
	getArtists(
		ids: readonly AppleMusicId[],
		options?: AppleMusicArtistBatchOptions,
	): Promise<AppleMusicArtistResource[]>;
	/** One view as its own paged route, `/artists/{id}/view/{view}`. An artist without
	 *  entries answers an empty page. */
	getArtistView<V extends AppleMusicArtistViewName>(
		id: AppleMusicId,
		view: V,
		options?: AppleMusicCollectOptions & AppleMusicRequestOptions,
	): Promise<AppleMusicPage<AppleMusicArtistViewItem<V>>>;
	/** The raw `albums` relationship: EVERY edition — deluxe, regional and pre-order variants,
	 *  the same release under several ids, roughly ten times the `full-albums` view. The source
	 *  for "newest releases" (with `sort: '-releaseDate'`); for "their albums" use the views. */
	getArtistAlbums(
		id: AppleMusicId,
		options?: AppleMusicArtistRelationshipOptions,
	): Promise<AppleMusicPage<AppleMusicAlbumResource>>;
	/** The `music-videos` relationship. An artist without videos answers an empty page. */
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
			ttlMs: withViews ? transport.ttl.artistViews : transport.ttl.artist,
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
			ttlMs: transport.ttl.artist,
			chunkSize: options?.chunkSize,
		});
	}

	async function getArtistView<V extends AppleMusicArtistViewName>(
		id: AppleMusicId,
		view: V,
		options?: AppleMusicCollectOptions & AppleMusicRequestOptions,
	): Promise<AppleMusicPage<AppleMusicArtistViewItem<V>>> {
		const type = VIEW_TYPES[view];
		if (type === undefined)
			throw new TypeError(`apple-music: unknown artist view ${JSON.stringify(view)}.`);
		const page = await collectPages<{ type: string }>(transport, {
			path: `/artists/${idSegment(id)}/view/${view}`,
			options,
			ttlMs: transport.ttl.artistRelationship,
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
			ttlMs: transport.ttl.artistRelationship,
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
			ttlMs: transport.ttl.artistRelationship,
			type: 'music-videos',
		});
	}

	return { getArtist, getArtists, getArtistView, getArtistAlbums, getArtistMusicVideos };
}
