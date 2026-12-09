import type { WikipediaLicenseInfo } from './types';

/** Licence of Wikipedia article text. Re-use needs: a link to the article, this licence named
 *  and linked, and a note that the text was changed. */
export const WIKIPEDIA_TEXT_LICENSE: WikipediaLicenseInfo = Object.freeze({
	id: 'CC-BY-SA-4.0',
	name: 'Creative Commons Attribution-ShareAlike 4.0 International',
	url: 'https://creativecommons.org/licenses/by-sa/4.0/',
});

/** Licence of pageview figures: a public domain dedication, no attribution duty. */
export const WIKIMEDIA_PAGEVIEWS_LICENSE: WikipediaLicenseInfo = Object.freeze({
	id: 'CC0-1.0',
	name: 'Creative Commons Zero v1.0 Universal',
	url: 'https://creativecommons.org/publicdomain/zero/1.0/',
});
