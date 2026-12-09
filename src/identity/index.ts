// The `identity` module: the id-first bridge from an Apple Music artist id to Wikidata, MusicBrainz and Wikipedia.
export { createIdentityBridge } from './bridge';
export { disambiguateIdentitySameNameWith } from './disambiguation';
export { DEFAULT_IDENTITY_APPLE_STOREFRONTS } from './apple-urls';
export { DEFAULT_IDENTITY_HOME_WIKI_BY_COUNTRY } from './home-wiki';
export { IdentityResponseError, type IdentityResponseErrorOptions } from './errors';
export type {
	IdentityArticleTitles,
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
