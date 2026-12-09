// The `wikipedia` module: biography extracts with their attribution data, article URLs,
// pageviews per article and across language editions, and the spike measure.
export { createWikipediaClient } from './client';
export { articleUrl } from './article';
export { cleanBiographyExtract } from './extract-cleanup';
export { deBiographyCleanup, enBiographyCleanup, mergeCleanupRules } from './cleanup-presets';
export { PAGEVIEWS_FIRST_DAY, resolvePageviewWindow } from './pageview-window';
export { measurePageviewSpike } from './spike';
export { WIKIMEDIA_PAGEVIEWS_LICENSE, WIKIPEDIA_TEXT_LICENSE } from './licenses';
export { WikipediaResponseError } from './errors';
export type {
	WikipediaArticle,
	WikipediaBiography,
	WikipediaBiographyCleanupRules,
	WikipediaBiographyOptions,
	WikipediaBiographyRequest,
	WikipediaClient,
	WikipediaClientConfig,
	WikipediaLicenseInfo,
	WikipediaPageviewAccess,
	WikipediaPageviewAgent,
	WikipediaPageviewDefaults,
	WikipediaPageviewOptions,
	WikipediaPageviewPoint,
	WikipediaPageviewSeries,
	WikipediaPageviewSpike,
	WikipediaPageviewSpikeOptions,
	WikipediaPageviewSpikeReadOptions,
	WikipediaPageviewTotal,
	WikipediaPageviewWindow,
	WikipediaRequestOptions,
	WikipediaRequestPriority,
	WikipediaResolvedPageviewWindow,
	WikipediaTtlConfig,
} from './types';
