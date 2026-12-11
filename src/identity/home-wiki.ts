/**
 * The Wikipedia edition of a country, keyed by the country's Wikidata item (the value of
 * P495 / P27) so a relabel cannot break it. A STARTING SELECTION, not a list of all countries
 * or of all countries of an edition: an artist from a country that is missing here simply gets
 * no home edition. It does not depend on the `languages` a bridge is configured with.
 * Countries with several official languages and no one obvious edition are left out on
 * purpose. Replace or extend it with `IdentityBridgeConfig.homeWikiByCountry`, or switch it
 * off with `false`.
 */
export const IDENTITY_DEFAULT_HOME_WIKI_BY_COUNTRY: Readonly<Record<string, string>> = Object.freeze({
	Q17: 'ja', // Japan
	Q884: 'ko', // South Korea
	Q29: 'es', // Spain
	Q96: 'es', // Mexico
	Q1183: 'es', // Puerto Rico
	Q414: 'es', // Argentina
	Q739: 'es', // Colombia
	Q298: 'es', // Chile
	Q419: 'es', // Peru
	Q717: 'es', // Venezuela
	Q241: 'es', // Cuba
	Q142: 'fr', // France
	Q155: 'pt', // Brazil
	Q45: 'pt', // Portugal
	Q38: 'it', // Italy
	Q34: 'sv', // Sweden
	Q55: 'nl', // Netherlands
	Q36: 'pl', // Poland
	Q20: 'no', // Norway
	Q35: 'da', // Denmark
	Q33: 'fi', // Finland
	Q159: 'ru', // Russia
	Q212: 'uk', // Ukraine
	Q213: 'cs', // Czech Republic
	Q41: 'el', // Greece
	Q43: 'tr', // Turkey
	Q148: 'zh', // People's Republic of China
	Q865: 'zh', // Taiwan
	Q183: 'de', // Germany
	Q40: 'de', // Austria
	Q30: 'en', // United States
	Q145: 'en', // United Kingdom
	Q27: 'en', // Ireland
	Q16: 'en', // Canada
	Q408: 'en', // Australia
	Q664: 'en', // New Zealand
});
