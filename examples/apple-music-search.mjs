// Searches the Apple Music catalog with a developer token: no user login, no MusicKit JS.
// Sign a token with examples/sign-apple-music-token.mjs.
//
//   node examples/apple-music-search.mjs <developer-token> <term> [storefront]
import { AppleMusicError, appleMusicArtworkUrl, createAppleMusicClient } from 'music-api-toolkit/apple-music';

const [token, term, storefront = 'us'] = process.argv.slice(2);

if (!token || !term) {
	console.error(
		[
			'Usage: node examples/apple-music-search.mjs <developer-token> <term> [storefront]',
			'',
			'  developer-token   your own Apple Music developer token (a signed JWT)',
			'  term              what to search for (quote it)',
			'  storefront        two-letter storefront code (default: us)',
		].join('\n'),
	);
	process.exit(2);
}

try {
	const appleMusic = createAppleMusicClient({ token, storefront });
	const results = await appleMusic.search(term, { types: ['artists', 'albums', 'songs'], limit: 5 });

	console.log('Artists');
	for (const artist of results.artists.data) {
		console.log(`  ${artist.id}  ${artist.attributes.name}`);
		const image = appleMusicArtworkUrl(artist.attributes.artwork, 300);
		if (image) console.log(`      ${image}`);
	}
	console.log('Albums');
	for (const album of results.albums.data) {
		const { name, artistName, releaseDate } = album.attributes;
		console.log(`  ${album.id}  ${name} / ${artistName ?? '?'} (${releaseDate ?? 'no date'})`);
	}
	console.log('Songs');
	for (const song of results.songs.data) {
		const { name, artistName, url } = song.attributes;
		console.log(`  ${song.id}  ${name} / ${artistName ?? '?'}`);
		// The link to the item on Apple Music: Apple's App Review Guidelines ask for it beside a preview.
		if (url) console.log(`      ${url}`);
	}
} catch (error) {
	if (error instanceof AppleMusicError && error.status === 401) {
		console.error('Apple Music rejected the token (401): expired, or signed with the wrong ids or key.');
	} else {
		console.error(error instanceof Error ? error.message : error);
	}
	process.exit(1);
}
