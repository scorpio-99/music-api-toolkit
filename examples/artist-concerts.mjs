// Apple Music artist id -> MusicBrainz id -> Ticketmaster attraction -> upcoming concerts.
// Needs your own Ticketmaster Discovery API key, passed as an argument.
//
//   node examples/artist-concerts.mjs <apple-artist-id> <artist-name> <contact-url-or-email> \
//     <ticketmaster-api-key> [country-code]
import { createIdentityBridge } from 'music-api-toolkit/identity';
import { createMusicBrainzClient } from 'music-api-toolkit/musicbrainz';
import { createTicketmasterClient } from 'music-api-toolkit/ticketmaster';
import { createWikidataClient } from 'music-api-toolkit/wikidata';
import { createWikimediaClient } from 'music-api-toolkit/wikimedia';

const [appleArtistId, artistName, contact, apiKey, countryCode] = process.argv.slice(2);

if (!appleArtistId || !artistName || !contact || !apiKey) {
	console.error(
		[
			'Usage: node examples/artist-concerts.mjs <apple-artist-id> <artist-name> <contact-url-or-email> \\',
			'         <ticketmaster-api-key> [country-code]',
			'',
			'  apple-artist-id        the numeric id from an Apple Music artist URL',
			'  artist-name            the name as Apple Music spells it (quote it)',
			'  contact-url-or-email   how the API operators reach you; sent in the User-Agent',
			'  ticketmaster-api-key   your own Discovery API key',
			'  country-code           optional ISO 3166-1 alpha-2 code to narrow the events (GB, US, …)',
		].join('\n'),
	);
	process.exit(2);
}

try {
	const userAgent = { name: 'music-api-toolkit-example', version: '0.1.0', contact };
	const wikidata = createWikidataClient({ wikimedia: createWikimediaClient({ userAgent }) });
	const identity = createIdentityBridge({ wikidata, musicbrainz: createMusicBrainzClient({ userAgent }) });

	const { status, links } = await identity.resolveArtistLinks(appleArtistId, {
		priority: 'high',
		musicBrainz: 'when-unbridged-or-no-mbid',
	});
	console.log(`Identity: ${status}; MusicBrainz id: ${links.mbid ?? 'none'}`);

	const ticketmaster = createTicketmasterClient({
		apiKey,
		// The same-name guard: genres of the asking artist, here from Wikidata.
		getArtistGenres: async () => {
			if (links.wikidataQid === null) return [];
			const genres = await wikidata.getGenres(links.wikidataQid, { languages: ['en'] });
			return genres.map((genre) => genre.label);
		},
	});

	const result = await ticketmaster.getEventsForArtist(
		{ name: artistName, mbid: links.mbid ?? undefined },
		countryCode ? { countryCode } : undefined,
	);

	const how = result.match ? `${result.match.attraction.name}, matched by ${result.match.matchedBy}` : '-';
	console.log(`Source: ${result.source}; attraction: ${how}`);
	if (result.events.length === 0) console.log('No upcoming events.');
	for (const event of result.events) {
		const day = event.start.dateUndetermined ? 'date to be announced' : event.start.localDate;
		const place = [event.venue?.name, event.venue?.city, event.venue?.countryCode]
			.filter(Boolean)
			.join(', ');
		console.log(`${day}  ${event.name}  |  ${place}`);
		if (event.url) console.log(`            ${event.url}`);
	}
	if (result.truncated) console.log('The read stopped before the end of the list; there are more events.');

	const quota = ticketmaster.getQuota();
	if (quota) console.log(`Ticketmaster quota: ${quota.available} of ${quota.limit} calls left today.`);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
