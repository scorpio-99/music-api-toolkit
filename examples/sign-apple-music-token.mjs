// Signs an Apple Music developer token (ES256 JWT) and prints it to stdout.
// Everything comes from the arguments; no environment variable and no file other than the
// key you name is read. Keep the .p8 file and the printed token out of version control.
//
//   node examples/sign-apple-music-token.mjs <team-id> <key-id> <path-to-AuthKey.p8> [days]
import { readFile } from 'node:fs/promises';
import {
	APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS,
	decodeAppleMusicDeveloperToken,
	signAppleMusicDeveloperToken,
} from 'music-api-toolkit/apple-music';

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
	const expiresInSeconds = Math.round(Number(days) * 24 * 60 * 60);
	if (!Number.isFinite(expiresInSeconds) || expiresInSeconds < 1) {
		throw new RangeError('`days` must be a positive number.');
	}
	if (expiresInSeconds > APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS) {
		throw new RangeError(
			`Apple accepts at most ${APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS} seconds (about 182 days).`,
		);
	}

	const token = await signAppleMusicDeveloperToken({
		teamId,
		keyId,
		privateKeyPem: await readFile(keyPath, 'utf8'),
		expiresInSeconds,
		// One minute back, so a clock that runs slightly ahead does not put `iat` in the future.
		issuedAt: Math.floor(Date.now() / 1000) - 60,
	});

	const expiresAt = decodeAppleMusicDeveloperToken(token)?.expiresAt;
	if (expiresAt !== undefined) {
		// stderr, so that stdout carries the token alone and can be piped.
		console.error(`Expires: ${new Date(expiresAt * 1000).toISOString()}`);
	}
	console.log(token);
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
}
