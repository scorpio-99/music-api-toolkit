// The `wikidata` module: entity lookup by external id, claims, sitelinks and genres.
export { createWikidataClient } from './client';
export { bestClaim, itemIdOf, stringOf, yearOf } from './claims';
export { WikidataResponseError } from './errors';
export { isQid } from './ids';
export type {
	WikidataClaim,
	WikidataClaimRank,
	WikidataClient,
	WikidataClientConfig,
	WikidataEntityLabel,
	WikidataEntitySearchCandidate,
	WikidataEntitySitelinks,
	WikidataExternalIdMatch,
	WikidataReadOptions,
	WikidataTtlConfig,
} from './types';
