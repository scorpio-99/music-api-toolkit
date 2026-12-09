import { fetchById, fetchByIds } from './ids';
import type { AppleMusicBatchOptions, AppleMusicMusicVideoOptions } from './options';
import type { Transport } from './transport';
import type { AppleMusicId, AppleMusicMusicVideoResource } from './types';

export interface MusicVideoMethods {
	/** `/music-videos/{id}`. Label, ℗ line and composer come with
	 *  `include: ['albums', 'songs']`. `null` for an unknown id (HTTP 404, remembered for
	 *  `ttl.notFoundMs`; it never throws). */
	getMusicVideo(
		id: AppleMusicId,
		options?: AppleMusicMusicVideoOptions,
	): Promise<AppleMusicMusicVideoResource | null>;
	/** `/music-videos?ids=`, in the caller's order. */
	getMusicVideos(
		ids: readonly AppleMusicId[],
		options?: AppleMusicMusicVideoOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicMusicVideoResource[]>;
}

export function createMusicVideoMethods(transport: Transport): MusicVideoMethods {
	function getMusicVideo(
		id: AppleMusicId,
		options?: AppleMusicMusicVideoOptions,
	): Promise<AppleMusicMusicVideoResource | null> {
		return fetchById<AppleMusicMusicVideoResource>(transport, id, {
			resource: 'music-videos',
			query: { include: options?.include, extend: options?.extend },
			options,
			ttlMs: transport.ttl.musicVideoMs,
		});
	}

	function getMusicVideos(
		ids: readonly AppleMusicId[],
		options?: AppleMusicMusicVideoOptions & AppleMusicBatchOptions,
	): Promise<AppleMusicMusicVideoResource[]> {
		return fetchByIds<AppleMusicMusicVideoResource>(transport, ids, {
			resource: 'music-videos',
			query: { include: options?.include, extend: options?.extend },
			options,
			ttlMs: transport.ttl.musicVideoMs,
			chunkSize: options?.chunkSize,
		});
	}

	return { getMusicVideo, getMusicVideos };
}
