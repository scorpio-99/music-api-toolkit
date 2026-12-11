// Searches the Apple Music catalog with a developer token: no user login, no MusicKit JS.
// The token is read from a file, or from stdin with `-`, so that it does not end up in your
// shell history. Sign one with examples/sign-apple-music-token.mjs and pipe it in:
//
//   node examples/apple-music-search.mjs <token-file | -> <term> [storefront]
//   node examples/sign-apple-music-token.mjs <team-id> <key-id> <p8> 1 \
//     | node examples/apple-music-search.mjs - "example artist"
import { readFile } from 'node:fs/promises';
import { isRateLimitError, isNetworkError, isTimeoutError } from 'music-api-toolkit';
import {
	appleMusicArtworkUrl,
	createAppleMusicClient,
	isAppleMusicError,
} from 'music-api-toolkit/apple-music';

const [tokenSource, term, storefront = 'us'] = process.argv.slice(2);

if (!tokenSource || !term) {
	console.error(
		[
			'Usage: node examples/apple-music-search.mjs <token-file | -> <term> [storefront]',
			'',
			'  token-file   a file holding your own Apple Music developer token (a signed JWT);',
			'               - reads the token from stdin',
			'  term         what to search for (quote it)',
			'  storefront   two-letter storefront code (default: us)',
		].join('\n'),
	);
	process.exit(2);
}

/** The whole of stdin as text. */
async function readStdin() {
	let text = '';
	process.stdin.setEncoding('utf8');
	for await (const chunk of process.stdin) text += chunk;
	return text;
}

try {
	const token = (tokenSource === '-' ? await readStdin() : await readFile(tokenSource, 'utf8')).trim();
	if (token === '') throw new Error('No token: the file or stdin was empty.');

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
		// The item's page on Apple Music: Apple's App Review Guidelines ask for it beside a preview.
		if (url) console.log(`      ${url}`);
	}
} catch (error) {
	// The guards hold for an error from either build of the package (ESM or CommonJS).
	if (isAppleMusicError(error) && error.status === 401) {
		console.error('Apple Music rejected the token (401): expired, or signed with the wrong ids or key.');
	} else if (isRateLimitError(error)) {
		console.error(`Apple Music asked to slow down; try again in ${error.retryAfterMs ?? 'a few'} ms.`);
	} else if (isTimeoutError(error) || isNetworkError(error)) {
		console.error(`No answer from Apple Music: ${error.message}`);
	} else {
		console.error(error instanceof Error ? error.message : error);
	}
	process.exit(1);
}
