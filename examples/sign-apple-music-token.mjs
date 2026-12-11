// Signs an Apple Music developer token (ES256 JWT) and prints it to stdout.
// Everything comes from the arguments; no environment variable and no file other than the
// key you name is read. Keep the .p8 file and the printed token out of version control.
//
//   node examples/sign-apple-music-token.mjs <team-id> <key-id> <path-to-AuthKey.p8> [days]
import { readFile } from 'node:fs/promises';
import {
	APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS,
	decodeAppleMusicDeveloperToken,
	signAppleMusicDeveloperToken,
} from 'music-api-toolkit/apple-music';

const DAY_MS = 86_400_000;
const [teamId, keyId, keyPath, days = '30'] = process.argv.slice(2);

if (!teamId || !keyId || !keyPath) {
	console.error(
		[
			'Usage: node examples/sign-apple-music-token.mjs <team-id> <key-id> <path-to-AuthKey.p8> [days]',
			'',
			'  team-id   your 10-character Apple Developer Team ID',
			'  key-id    the 10-character ID of your Media Services (MusicKit) key',
			'  path      the AuthKey_<key-id>.p8 file as downloaded from Apple',
			'  days      lifetime of the token in days (default: 30, at most about 182)',
		].join('\n'),
	);
	process.exit(2);
}

try {
	const expiresInMs = Math.round(Number(days) * DAY_MS);
	if (!Number.isFinite(expiresInMs) || expiresInMs < 1_000) {
		throw new RangeError('`days` must be a positive number.');
	}
	if (expiresInMs > APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS) {
		throw new RangeError(
			`Per Apple's documentation a token lives at most ${APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS / 1000} seconds (about 182 days).`,
		);
	}

	const token = await signAppleMusicDeveloperToken({
		teamId,
		keyId,
		privateKeyPem: await readFile(keyPath, 'utf8'),
		expiresInMs,
		// One minute back, so a clock that runs slightly ahead does not put `iat` in the future.
		issuedAtMs: Date.now() - 60_000,
	});

	const expiresAtMs = decodeAppleMusicDeveloperToken(token)?.expiresAtMs;
	if (expiresAtMs !== undefined) {
		// stderr, so that stdout carries the token alone and can be piped.
		console.error(`Expires: ${new Date(expiresAtMs).toISOString()}`);
	}
	console.log(token);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
