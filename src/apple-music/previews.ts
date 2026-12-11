import { appleMusicPreviewOf } from './helpers';
import { fetchById } from './ids';
import type { AppleMusicReadOptions } from './options';
import type { Transport } from './transport';
import type {
	AppleMusicId,
	AppleMusicMusicVideoResource,
	AppleMusicPreview,
	AppleMusicSongResource,
} from './types';

function toPreview(
	resource: AppleMusicSongResource | AppleMusicMusicVideoResource | null,
): AppleMusicPreview | null {
	const asset = appleMusicPreviewOf(resource);
	if (!resource || !asset) return null;
	const { attributes } = resource;
	return {
		id: resource.id,
		type: resource.type,
		url: asset.url,
		...(typeof asset.hlsUrl === 'string' && asset.hlsUrl !== '' ? { hlsUrl: asset.hlsUrl } : {}),
		...(attributes.url === undefined ? {} : { appleMusicUrl: attributes.url }),
		name: attributes.name,
		artistName: attributes.artistName ?? '',
		...(attributes.artwork === undefined ? {} : { artwork: attributes.artwork }),
	};
}

/** The preview reads of `AppleMusicClient`. */
export interface AppleMusicPreviewMethods {
	/** The 30 s audio preview of a song, with the link to the item on Apple Music that Apple's
	 *  App Review Guidelines (5.2.5 / 4.5.2, as read on 2026-12-09; they govern App Store
	 *  submissions) ask to show beside a preview. `null` when the song is unknown or has no
	 *  preview in this storefront. Shares the cache entry of `getSong(id)`. */
	getSongPreview(id: AppleMusicId, options?: AppleMusicReadOptions): Promise<AppleMusicPreview | null>;
	/** The video preview of a music video (`hlsUrl` when Apple supplies a stream). Shares the
	 *  cache entry of `getMusicVideo(id)`. */
	getMusicVideoPreview(
		id: AppleMusicId,
		options?: AppleMusicReadOptions,
	): Promise<AppleMusicPreview | null>;
}

// Through the transport, not through the song and video methods: no fetcher file imports
// another one.
export function createPreviewMethods(transport: Transport): AppleMusicPreviewMethods {
	async function getSongPreview(
		id: AppleMusicId,
		options?: AppleMusicReadOptions,
	): Promise<AppleMusicPreview | null> {
		const song = await fetchById<AppleMusicSongResource>(transport, id, {
			resource: 'songs',
			options,
			ttlMs: transport.ttl.songMs,
		});
		return toPreview(song);
	}

	async function getMusicVideoPreview(
		id: AppleMusicId,
		options?: AppleMusicReadOptions,
	): Promise<AppleMusicPreview | null> {
		const video = await fetchById<AppleMusicMusicVideoResource>(transport, id, {
			resource: 'music-videos',
			options,
			ttlMs: transport.ttl.musicVideoMs,
		});
		return toPreview(video);
	}

	return { getSongPreview, getMusicVideoPreview };
}
