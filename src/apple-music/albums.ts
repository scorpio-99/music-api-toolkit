import { fetchById, fetchByIds } from './ids';
import type { AppleMusicAlbumOptions, AppleMusicBatchOptions, AppleMusicRequestOptions } from './options';
import { keepNamed } from './paging';
import type { Transport } from './transport';
import type { AppleMusicAlbumResource, AppleMusicId, AppleMusicTrackResource } from './types';

export interface AlbumMethods {
	/** `/albums/{id}`. `null` for an id this storefront does not carry. */
	getAlbum(id: AppleMusicId, options?: AppleMusicAlbumOptions): Promise<AppleMusicAlbumResource | null>;
	/** `/albums?ids=`, in the caller's order, without the ids Apple did not return. */
	getAlbums(
		ids: readonly AppleMusicId[],
		options?: AppleMusicAlbumOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicAlbumResource[]>;
	/** The album's `tracks` relationship: songs AND music videos, told apart by `type`, each
	 *  entry checked (a name, a `type`). `[]` for an unknown album. Shares the cache entry of
	 *  `getAlbum(id, { include: ['tracks'] })`. Only what the album answer carries: a `next`
	 *  of the relationship (an album of several hundred tracks) is not followed. */
	getAlbumTracks(id: AppleMusicId, options?: AppleMusicRequestOptions): Promise<AppleMusicTrackResource[]>;
}

/** The mixed `tracks` array as returned: `type` comes from the wire here (it is the
 *  discriminator), and an entry without one reads as a song. */
export function tracksOf(
	resource: { relationships?: { tracks?: { data?: unknown } } } | null,
	transport: Transport,
): AppleMusicTrackResource[] {
	const tracks = keepNamed<Record<string, unknown>>(
		resource?.relationships?.tracks?.data,
		transport.logger,
	);
	return tracks.map(
		(track) =>
			(track.type === undefined
				? { ...track, type: 'songs' }
				: track) as unknown as AppleMusicTrackResource,
	);
}

export function createAlbumMethods(transport: Transport): AlbumMethods {
	function getAlbum(
		id: AppleMusicId,
		options?: AppleMusicAlbumOptions,
	): Promise<AppleMusicAlbumResource | null> {
		return fetchById<AppleMusicAlbumResource>(transport, id, {
			resource: 'albums',
			query: { include: options?.include, extend: options?.extend },
			options,
			ttlMs: transport.ttl.albumMs,
		});
	}

	function getAlbums(
		ids: readonly AppleMusicId[],
		options?: AppleMusicAlbumOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicAlbumResource[]> {
		return fetchByIds<AppleMusicAlbumResource>(transport, ids, {
			resource: 'albums',
			query: { include: options?.include, extend: options?.extend },
			options,
			ttlMs: transport.ttl.albumMs,
			chunkSize: options?.chunkSize,
		});
	}

	async function getAlbumTracks(
		id: AppleMusicId,
		options?: AppleMusicRequestOptions,
	): Promise<AppleMusicTrackResource[]> {
		const album = await fetchById<AppleMusicAlbumResource>(transport, id, {
			resource: 'albums',
			query: { include: ['tracks'] },
			options,
			ttlMs: transport.ttl.albumMs,
		});
		return tracksOf(album, transport);
	}

	return { getAlbum, getAlbums, getAlbumTracks };
}
