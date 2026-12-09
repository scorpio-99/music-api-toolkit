// The `identity` module: the id-first bridge from an Apple Music artist id to Wikidata, MusicBrainz and Wikipedia.
export { createIdentityBridge } from './bridge';
export { disambiguateSameNameWith } from './disambiguation';
export { DEFAULT_APPLE_STOREFRONTS } from './apple-urls';
export { DEFAULT_HOME_WIKI_BY_COUNTRY } from './home-wiki';
export type {
	ArtistArticleTitles,
	ArtistLinks,
	ArtistLinksResult,
	IdentityBridge,
	IdentityBridgeConfig,
	IdentityMatchedBy,
	IdentityMusicBrainzMode,
	IdentityReadOptions,
	IdentityResolveOptions,
	IdentityTtlConfig,
	SameNameCandidate,
	SameNameOptions,
} from './types';
