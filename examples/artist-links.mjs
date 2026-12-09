// Apple Music artist id -> Wikidata item, MusicBrainz id (MBID), Wikipedia article titles.
// Needs no API key: Wikidata and MusicBrainz only ask for a User-Agent with a contact.
//
//   node examples/artist-links.mjs <apple-artist-id> <contact-url-or-email> [languages]
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const [appleArtistId, contact, languages = 'en'] = process.argv.slice(2);

if (!appleArtistId || !contact) {
	console.error(
		[
			'Usage: node examples/artist-links.mjs <apple-artist-id> <contact-url-or-email> [languages]',
			'',
			'  apple-artist-id        the numeric id from an Apple Music artist URL',
			'  contact-url-or-email   how the API operators reach you; sent in the User-Agent',
			'  languages              Wikipedia editions, comma-separated (default: en)',
		].join('\n'),
	);
	process.exit(2);
}

try {
	const userAgent = { name: 'music-api-toolkit-example', version: '0.1.0', contact };
	const wikimedia = createWikimediaClient({ userAgent });
	const identity = createIdentityBridge({
		wikidata: createWikidataClient({ wikimedia }),
		musicbrainz: createMusicBrainzClient({ userAgent }),
		languages: languages.split(',').map((language) => language.trim()),
	});

	const result = await identity.resolveArtistLinks(appleArtistId, {
		priority: 'high',
		musicBrainz: 'when-unbridged-or-no-mbid',
	});

	if (result.status === 'failed') {
		console.error('No route answered; try again later.');
		console.error(result.error instanceof Error ? result.error.message : result.error);
		process.exit(1);
	}
	if (result.status === 'none') {
		console.log('No Wikidata item is linked to this Apple Music artist id.');
	} else {
		const { links } = result;
		console.log(`Wikidata item:   ${links.wikidataQid} (matched by ${links.matchedBy})`);
		console.log(`MusicBrainz id:  ${links.mbid ?? 'none'}`);
		console.log(`Active since:    ${links.activeSince ?? 'unknown'}`);
		console.log(`Origin:          ${links.origin?.label ?? links.origin?.qid ?? 'unknown'}`);
		for (const [language, title] of Object.entries(links.titles)) {
			const home = language === links.homeLanguage ? ' (home edition)' : '';
			console.log(`Wikipedia [${language}]:  ${title}${home}`);
		}
		if (result.partial) console.log('Some optional fields did not load; run again to complete them.');
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
