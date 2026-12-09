// The `wikidata` module: entity lookup by external id, claims, sitelinks and genres.
export { createWikidataClient } from './client';
export { bestWikidataClaim, wikidataItemIdOf, wikidataStringOf, wikidataYearOf } from './claims';
export { wikipediaEditionLanguage, wikipediaEditionSubdomain } from './editions';
export { WikidataResponseError } from './errors';
export { isWikidataQid } from './ids';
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
