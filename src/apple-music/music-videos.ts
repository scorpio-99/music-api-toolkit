import { byIdMethods } from './ids';
import type { AppleMusicBatchOptions, AppleMusicMusicVideoOptions } from './options';
import type { Transport } from './transport';
import type { AppleMusicId, AppleMusicMusicVideoResource } from './types';

/** The music video reads of `AppleMusicClient`. */
export interface AppleMusicMusicVideoMethods {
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
	): Promise<readonly AppleMusicMusicVideoResource[]>;
}

export function createMusicVideoMethods(transport: Transport): AppleMusicMusicVideoMethods {
	const videos = byIdMethods<AppleMusicMusicVideoResource, AppleMusicMusicVideoOptions>(
		transport,
		'music-videos',
	);
	return { getMusicVideo: videos.one, getMusicVideos: videos.many };
}
