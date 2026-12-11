// The `wikidata` module: entity lookup by external id, claims, sitelinks and genres.
export { createWikidataClient } from './client';
export { bestWikidataClaim, wikidataItemIdOf, wikidataStringOf, wikidataYearOf } from './claims';
export { isWikidataQid } from './ids';
export type {
	WikidataClaim,
	WikidataClaimRank,
	WikidataClient,
	WikidataClientConfig,
	WikidataEntityLabel,
	WikidataEntitySearchCandidate,
	WikidataEntitySearchOptions,
	WikidataEntitySitelinks,
	WikidataExternalIdMatch,
	WikidataGenresOptions,
	WikidataLabelsOptions,
	WikidataReadOptions,
	WikidataSitelinksOptions,
	WikidataTtlConfig,
} from './types';
