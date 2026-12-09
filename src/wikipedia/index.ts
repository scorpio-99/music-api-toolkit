// The `wikipedia` module: biography extracts with their attribution data, article URLs,
// pageviews per article and across language editions, and the spike measure.
export { createWikipediaClient } from './client';
export { wikipediaArticleUrl } from './article';
export { cleanWikipediaBiographyExtract, type WikipediaCleanExtractOptions } from './extract-cleanup';
export {
	mergeWikipediaCleanupRules,
	wikipediaDeBiographyCleanup,
	wikipediaEnBiographyCleanup,
} from './cleanup-presets';
export { WIKIPEDIA_PAGEVIEWS_FIRST_DAY, resolveWikipediaPageviewWindow } from './pageview-window';
export { measureWikipediaPageviewSpike } from './spike';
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
	WikipediaReadOptions,
	WikipediaRequestPriority,
	WikipediaResolvedPageviewWindow,
	WikipediaTtlConfig,
} from './types';
