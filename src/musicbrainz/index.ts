// The `musicbrainz` module: the minimal lookups the identity bridge needs, one request per second.
export { createMusicBrainzClient } from './client';
export { isMbid, wikidataIdFromRelations } from './parse';
export type { MusicBrainzArtistUrlRelation, MusicBrainzClient, MusicBrainzClientConfig } from './types';
