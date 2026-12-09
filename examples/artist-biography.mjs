// Apple Music artist id -> Wikipedia biography with its credit line, and the pageview total.
// Needs no API key: Wikidata and Wikipedia only ask for a User-Agent with a contact.
//
//   node examples/artist-biography.mjs <apple-artist-id> <contact-url-or-email> [languages]
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';
import { createWikipediaClient, wikipediaEnBiographyCleanup } from 'music-api-toolkit/wikipedia';

const [appleArtistId, contact, languageList = 'en'] = process.argv.slice(2);

if (!appleArtistId || !contact) {
	console.error(
		[
			'Usage: node examples/artist-biography.mjs <apple-artist-id> <contact-url-or-email> [languages]',
			'',
			'  apple-artist-id        the numeric id from an Apple Music artist URL',
			'  contact-url-or-email   how the API operators reach you; sent in the User-Agent',
			'  languages              Wikipedia editions in preference order, comma-separated (default: en)',
		].join('\n'),
	);
	process.exit(2);
}

try {
	const languages = languageList.split(',').map((language) => language.trim());
	const userAgent = { name: 'music-api-toolkit-example', version: '0.1.0', contact };
	// ONE Wikimedia client for both modules: its limits are counted per instance.
	const wikimedia = createWikimediaClient({ userAgent });
	const identity = createIdentityBridge({ wikidata: createWikidataClient({ wikimedia }), languages });
	const wikipedia = createWikipediaClient({
		wikimedia,
		languages,
		biography: { cleanup: { en: wikipediaEnBiographyCleanup } },
	});

	const found = await identity.getArticleTitles(appleArtistId, { priority: 'high' });
	if (found === null) {
		console.log('No Wikipedia article is linked to this Apple Music artist id.');
		process.exit(0);
	}

	const biography = await wikipedia.getBiography({ titles: found.titles }, { priority: 'high' });
	if (biography === null) {
		console.log('The linked articles have no usable biography text.');
	} else {
		const { articleUrl, license, truncated } = biography.attribution;
		console.log(biography.text);
		console.log('');
		// Wikipedia text is CC BY-SA 4.0: link the article, name the licence, say it was changed.
		console.log(
			`${truncated ? 'Adapted and shortened' : 'Adapted'} from the Wikipedia article ` +
				`"${biography.title}" (${articleUrl}), licensed ${license.id} (${license.url}).`,
		);
	}

	const articles = Object.entries(found.titles).map(([lang, title]) => ({ lang, title }));
	const pageviews = await wikipedia.getPageviewTotal(articles);
	console.log('');
	console.log(
		`Pageviews ${pageviews.window.start} to ${pageviews.window.end}: ${pageviews.total.toLocaleString('en')}`,
	);
	for (const edition of pageviews.editions) {
		console.log(`  ${edition.article.lang}: ${edition.total.toLocaleString('en')}`);
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
