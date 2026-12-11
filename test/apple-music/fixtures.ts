import { createAppleMusicClient } from '../../src/apple-music/index';
import type {
	AppleMusicAlbumResource,
	AppleMusicArtistResource,
	AppleMusicClient,
	AppleMusicClientBaseConfig,
	AppleMusicClientConfig,
	AppleMusicMusicVideoResource,
	AppleMusicPlaylistResource,
	AppleMusicSongResource,
	AppleMusicTokenRequest,
} from '../../src/apple-music/index';
import type { FetchInitLike, FetchLike } from '../../src/core/index';
import { fakeResponse } from '../core/helpers';

// Everything here is invented: ids, names, hosts. Nothing is a recorded answer.

export const BASE = 'https://api.music.apple.com/v1/catalog';
export const ARTWORK = { url: 'https://img.example.test/a/{w}x{h}bb.jpg', width: 3000, height: 3000 };

export interface FakeStep {
	/** A substring of the URL, a pattern, or a predicate. Without it the step fits any call. */
	match?: string | RegExp | ((url: string) => boolean);
	status?: number;
	body?: unknown;
	text?: string;
	headers?: Record<string, string>;
	/** Rejects the fetch instead of answering. */
	error?: Error;
	/** Answers every fitting call instead of only the first. */
	repeat?: boolean;
}

export interface FakeCall {
	url: string;
	headers: Record<string, string>;
	signal: AbortSignal | undefined;
}

export interface FakeFetch {
	fetch: FetchLike;
	calls: FakeCall[];
	/** The URLs so far, with the host and `/v1/catalog` cut off. */
	paths(): string[];
}

function fits(step: FakeStep, url: string): boolean {
	const { match } = step;
	if (match === undefined) return true;
	if (typeof match === 'string') return url.includes(match);
	if (match instanceof RegExp) return match.test(url);
	return match(url);
}

/** A fetch answering from a script: each call takes the first unused step that fits its URL. */
export function fakeFetch(script: FakeStep[]): FakeFetch {
	const steps = script.map((step) => ({ step, used: false }));
	const calls: FakeCall[] = [];
	const fetch: FetchLike = async (url: string, init?: FetchInitLike) => {
		calls.push({ url, headers: { ...init?.headers }, signal: init?.signal });
		const entry = steps.find(
			(candidate) => (!candidate.used || candidate.step.repeat) && fits(candidate.step, url),
		);
		if (!entry) throw new Error(`fakeFetch: no step left for ${url}`);
		entry.used = true;
		if (entry.step.error !== undefined) throw entry.step.error;
		return fakeResponse(entry.step);
	};
	return { fetch, calls, paths: () => calls.map((call) => call.url.replace(BASE, '')) };
}

/** Any field of either token branch, so that a test can also pass a combination the type refuses. */
export type TestClientConfig = Partial<AppleMusicClientBaseConfig> & {
	token?: string | undefined;
	getToken?: ((request: AppleMusicTokenRequest) => string | Promise<string>) | undefined;
	tokenFreshness?: 'expiry' | 'supplier' | undefined;
};

/** A client with a static token and no jitter, so delays are exact. */
export function testClient(fetch: FetchLike, config: TestClientConfig = {}): AppleMusicClient {
	const { retry, ...rest } = config;
	const credentials =
		rest.getToken === undefined && rest.token === undefined ? { token: 'token-static' } : {};
	return createAppleMusicClient({
		fetch,
		...credentials,
		...rest,
		retry: { jitterMs: 0, ...retry },
	} as AppleMusicClientConfig);
}

export function song(
	overrides: { id?: string; type?: string } & Partial<AppleMusicSongResource['attributes']> = {},
): AppleMusicSongResource {
	const { id = '1001', type = 'songs', ...attributes } = overrides;
	return {
		id,
		type,
		attributes: {
			name: 'Test Song A',
			artistName: 'Test Artist',
			albumName: 'Test Album',
			durationInMillis: 180_000,
			previews: [{ url: `https://audio.example.test/${id}.m4a` }],
			artwork: ARTWORK,
			releaseDate: '2026-03-14',
			url: `https://music.example.test/us/album/test-album/5001?i=${id}`,
			...attributes,
		},
	} as AppleMusicSongResource;
}

export function album(
	overrides: { id?: string } & Partial<AppleMusicAlbumResource['attributes']> = {},
): AppleMusicAlbumResource {
	const { id = '5001', ...attributes } = overrides;
	return {
		id,
		type: 'albums',
		attributes: {
			name: 'Test Album',
			artistName: 'Test Artist',
			artwork: ARTWORK,
			releaseDate: '2026-03-14',
			trackCount: 10,
			isSingle: false,
			url: `https://music.example.test/us/album/test-album/${id}`,
			...attributes,
		},
	};
}

export function artist(
	overrides: { id?: string } & Partial<AppleMusicArtistResource['attributes']> = {},
): AppleMusicArtistResource {
	const { id = '9001', ...attributes } = overrides;
	return {
		id,
		type: 'artists',
		attributes: { name: 'Test Artist', genreNames: ['Pop', 'Music'], artwork: ARTWORK, ...attributes },
	};
}

export function playlist(
	overrides: { id?: string } & Partial<AppleMusicPlaylistResource['attributes']> = {},
): AppleMusicPlaylistResource {
	const { id = 'pl.test0001', ...attributes } = overrides;
	return {
		id,
		type: 'playlists',
		attributes: {
			name: 'Test Playlist',
			curatorName: 'Test Curator',
			lastModifiedDate: '2026-03-14T08:00:00Z',
			...attributes,
		},
	};
}

export function musicVideo(
	overrides: { id?: string } & Partial<AppleMusicMusicVideoResource['attributes']> = {},
): AppleMusicMusicVideoResource {
	const { id = '7001', ...attributes } = overrides;
	return {
		id,
		type: 'music-videos',
		attributes: {
			name: 'Test Video',
			artistName: 'Test Artist',
			durationInMillis: 200_000,
			artwork: { url: 'https://img.example.test/v/{w}x{h}mv.jpg', width: 1920, height: 1080 },
			previews: [
				{
					url: `https://video.example.test/${id}.m4v`,
					hlsUrl: `https://video.example.test/${id}.m3u8`,
				},
			],
			url: `https://music.example.test/us/music-video/test-video/${id}`,
			...attributes,
		},
	};
}

/** A `{ data, next? }` envelope. */
export function page<T>(data: T[], next?: string): { data: T[]; next?: string } {
	return next === undefined ? { data } : { data, next };
}

export function chart<T>(
	data: T[],
	name = 'Top Songs',
	chartId = 'most-played',
): { chart: string; name: string; data: T[] } {
	return { chart: chartId, name, data };
}

/** Apple's error body. */
export function errorBody(
	code: string,
	title: string,
	detail = `${title} (detail)`,
	status = '404',
): unknown {
	return { errors: [{ id: 'TESTERRORID', title, detail, status, code }] };
}

export const NO_RELATED = errorBody('40403', 'No related resources');

/** An unsigned token whose payload decodes: enough for everything that only reads `exp`. */
export function unsignedToken(payload: Record<string, unknown>, label = 'sig'): string {
	const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
	return `${encode({ alg: 'ES256', kid: 'TESTKEY001', typ: 'JWT' })}.${encode(payload)}.${label}`;
}

/** A copy without `type`: the wire leaves it out in places. */
export function withoutType<T extends { type: string }>(resource: T): Omit<T, 'type'> {
	const copy: Partial<T> = { ...resource };
	delete copy.type;
	return copy as Omit<T, 'type'>;
}
