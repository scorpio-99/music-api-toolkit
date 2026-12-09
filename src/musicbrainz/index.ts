// The `musicbrainz` module: the two lookups an identity bridge needs (artist ids by URL, the
// URL relations of an artist), one request at a time and at most one a second. Depends on
// `core` only. Every exported name is unique package-wide (the root entry re-exports all
// modules).
export { createMusicBrainzClient } from './client';
export { isMusicBrainzId, wikidataIdFromMusicBrainzRelations } from './parse';
export type {
	MusicBrainzArtistUrlRelation,
	MusicBrainzClient,
	MusicBrainzClientConfig,
	MusicBrainzReadOptions,
	MusicBrainzRequestPriority,
} from './types';
