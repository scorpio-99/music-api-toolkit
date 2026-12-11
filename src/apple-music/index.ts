// The `apple-music` module: a catalog client that needs only a developer token, the signing
// of that token on WebCrypto, and pure helpers over the resource types. Every exported name
// is unique package-wide (the root entry re-exports all modules).
export { createAppleMusicClient, type AppleMusicClient } from './client';
export type { AppleMusicAlbumMethods } from './albums';
export type { AppleMusicArtistMethods } from './artists';
export type { AppleMusicChartsMethods } from './charts';
export type { AppleMusicGenreMethods } from './genres';
export type { AppleMusicMusicVideoMethods } from './music-videos';
export type { AppleMusicPlaylistMethods } from './playlists';
export type { AppleMusicPreviewMethods } from './previews';
export type { AppleMusicSearchMethods } from './search';
export type { AppleMusicSongMethods } from './songs';
export type { AppleMusicStorefrontMethods } from './storefronts';
export {
	APPLE_MUSIC_DEFAULT_CHUNK_SIZES,
	APPLE_MUSIC_DEFAULT_RETRY,
	APPLE_MUSIC_DEFAULT_TRACK_PAGES,
	APPLE_MUSIC_DEFAULT_TTL,
	APPLE_MUSIC_ID_CAPS,
	APPLE_MUSIC_MAX_PAGES,
} from './defaults';
export type {
	AppleMusicAlbumOptions,
	AppleMusicAlbumRelationship,
	AppleMusicArtistBatchOptions,
	AppleMusicArtistOptions,
	AppleMusicArtistRelationship,
	AppleMusicArtistRelationshipOptions,
	AppleMusicBatchOptions,
	AppleMusicBatchResource,
	AppleMusicChartsOptions,
	AppleMusicChartType,
	AppleMusicClientBaseConfig,
	AppleMusicClientConfig,
	AppleMusicCollectOptions,
	AppleMusicMusicVideoOptions,
	AppleMusicMusicVideoRelationship,
	AppleMusicPageOptions,
	AppleMusicPlaylistOptions,
	AppleMusicPlaylistRelationship,
	AppleMusicQueryValue,
	AppleMusicRawRequestOptions,
	AppleMusicReadOptions,
	AppleMusicRetryConfig,
	AppleMusicSearchOptions,
	AppleMusicSearchType,
	AppleMusicSongOptions,
	AppleMusicSongRelationship,
	AppleMusicSuggestionsOptions,
	AppleMusicTokenRequest,
	AppleMusicTracksOptions,
	AppleMusicTtlConfig,
	AppleMusicUnauthorizedEvent,
} from './options';
export {
	AppleMusicError,
	AppleMusicRateLimitError,
	isAppleMusicError,
	isAppleMusicEmptyRelationship,
	isAppleMusicRateLimitError,
	type AppleMusicErrorOptions,
} from './errors';
export {
	APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS,
	decodeAppleMusicDeveloperToken,
	signAppleMusicDeveloperToken,
	type AppleMusicDeveloperTokenClaims,
	type AppleMusicDeveloperTokenOptions,
	type AppleMusicSubtleCrypto,
} from './token';
export { appleMusicArtworkUrl, type AppleMusicArtworkSize } from './artwork';
export { APPLE_MUSIC_ROOT_GENRE_ID } from './genres';
export {
	appleMusicAlbumIdFromSongUrl,
	appleMusicEditorialText,
	flattenAppleMusicSong,
	isAppleMusicMusicVideoTrack,
	parseAppleMusicReleaseDate,
	appleMusicPreviewOf,
	type AppleMusicSongSummary,
} from './helpers';
export type {
	AppleMusicAlbumAttributes,
	AppleMusicAlbumResource,
	AppleMusicArtistAttributes,
	AppleMusicArtistResource,
	AppleMusicArtistViewBucket,
	AppleMusicArtistViewItem,
	AppleMusicArtistViewName,
	AppleMusicArtistViewResources,
	AppleMusicArtistViews,
	AppleMusicArtwork,
	AppleMusicCatalogResource,
	AppleMusicChart,
	AppleMusicChartResults,
	AppleMusicContentRating,
	AppleMusicEditorialNotes,
	AppleMusicGenreResource,
	AppleMusicId,
	AppleMusicMusicVideoAttributes,
	AppleMusicMusicVideoResource,
	AppleMusicNested,
	AppleMusicPage,
	AppleMusicPlayParameters,
	AppleMusicPlaylistAttributes,
	AppleMusicPlaylistResource,
	AppleMusicPreview,
	AppleMusicPreviewAsset,
	AppleMusicRelated,
	AppleMusicRelationship,
	AppleMusicRelationshipPage,
	AppleMusicSearchResults,
	AppleMusicSearchSuggestion,
	AppleMusicSongAttributes,
	AppleMusicSongResource,
	AppleMusicStorefrontResource,
	AppleMusicTrackList,
	AppleMusicTrackResource,
} from './types';
