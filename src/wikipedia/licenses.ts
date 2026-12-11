import type { WikipediaLicenseInfo } from './types';

/** Licence of Wikipedia article text (CC BY-SA 4.0). A re-user shows a link to the article and
 *  a licence notice, and indicates modification; a shortened extract is one. */
export const WIKIPEDIA_TEXT_LICENSE: Readonly<WikipediaLicenseInfo> = Object.freeze({
	id: 'CC-BY-SA-4.0',
	name: 'Creative Commons Attribution-ShareAlike 4.0 International',
	url: 'https://creativecommons.org/licenses/by-sa/4.0/',
});

/** Licence of pageview figures: CC0. */
export const WIKIMEDIA_PAGEVIEWS_LICENSE: Readonly<WikipediaLicenseInfo> = Object.freeze({
	id: 'CC0-1.0',
	name: 'Creative Commons Zero v1.0 Universal',
	url: 'https://creativecommons.org/publicdomain/zero/1.0/',
});
