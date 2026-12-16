// The `identity` module: the id-first bridge from an Apple Music artist id to Wikidata, MusicBrainz and Wikipedia.
export { createIdentityBridge } from './bridge';
export { disambiguateIdentitySameNameWith } from './disambiguation';
export { IDENTITY_DEFAULT_APPLE_STOREFRONTS } from './apple-urls';
export { IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY } from './home-wiki';
export type {
	IdentityArticleTitles,
	IdentityArticleTitlesOptions,
	IdentityArticleTitlesPrefetch,
	IdentityArtistLinks,
	IdentityArtistLinksResult,
	IdentityBridge,
	IdentityBridgeConfig,
	IdentityMatchedBy,
	IdentityMusicBrainzMode,
	IdentityReadOptions,
	IdentityResolveOptions,
	IdentityTtlConfig,
	IdentitySameNameCandidate,
	IdentitySameNameOptions,
} from './types';
