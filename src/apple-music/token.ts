import { ConfigError } from '../core/internal';
import { APPLE_MUSIC_PROVIDER } from './errors';

/** The longest lifetime (`exp − iat`) of a developer token, about six months; per Apple
 *  documentation, unverified against the live API. */
export const APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS = 15_777_000;

/** The two WebCrypto operations signing needs. The platform's `crypto.subtle` satisfies it,
 *  under the DOM lib and under Node's types; declared structurally so the published types need
 *  neither. The byte arguments are `ArrayBuffer`s: the DOM lib's `BufferSource` does not take
 *  a `Uint8Array` over an arbitrary buffer. The methods are in shorthand form: that is what lets
 *  the platform's narrower `CryptoKey` parameter of `sign` satisfy `key: unknown`. */
export interface AppleMusicSubtleCrypto {
	importKey(
		format: 'pkcs8',
		keyData: ArrayBuffer,
		algorithm: { name: string; namedCurve: string },
		extractable: boolean,
		keyUsages: string[],
	): Promise<unknown>;
	/** `key` is whatever `importKey` resolved with: an opaque handle to this module. */
	sign(algorithm: { name: string; hash: string }, key: unknown, data: ArrayBuffer): Promise<ArrayBuffer>;
}

export interface AppleMusicDeveloperTokenOptions {
	/** The 10-character Apple Developer Team ID; becomes `iss`. */
	teamId: string;
	/** The 10-character key ID of the Media Services (MusicKit) key; becomes the header's `kid`. */
	keyId: string;
	/** The contents of the downloaded `AuthKey_<keyId>.p8` (PKCS#8 PEM). */
	privateKeyPem: string;
	/** Lifetime from `issuedAt`: an integer in 1..`APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS`.
	 *  Required, so that nobody gets a six-month token without asking for one. */
	expiresInSeconds: number;
	/** Restricts the token to web origins: the `origin` claim, always emitted as an array.
	 *  Per Apple documentation. */
	origin?: string | readonly string[];
	/** `iat` in Unix seconds. Default: now. Back-date it against clock skew: a token whose
	 *  `iat` lies in Apple's future is rejected. */
	issuedAt?: number;
	/** Default: `globalThis.crypto.subtle`. */
	subtle?: AppleMusicSubtleCrypto;
}

export interface AppleMusicDeveloperTokenClaims {
	/** `iss`. */
	teamId?: string;
	/** The header's `kid`. */
	keyId?: string;
	/** The header's `alg`. */
	algorithm?: string;
	/** `iat`, Unix seconds. */
	issuedAt?: number;
	/** `exp`, Unix seconds. */
	expiresAt?: number;
	origin?: string[];
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PEM_HINT =
	'expected the PKCS#8 .p8 file as downloaded ' +
	'(-----BEGIN PRIVATE KEY----- … -----END PRIVATE KEY-----), not a converted or bare key';

// Own codecs on purpose: `btoa`/`atob`, `TextEncoder` and `Buffer` are each missing on at
// least one runtime the library targets, and decoding a token must work on all of them.

function utf8Encode(text: string): Uint8Array {
	const bytes: number[] = [];
	for (const character of text) {
		const codePoint = character.codePointAt(0) as number;
		if (codePoint < 0x80) {
			bytes.push(codePoint);
		} else if (codePoint < 0x800) {
			bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
		} else if (codePoint < 0x10000) {
			bytes.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f));
		} else {
			bytes.push(
				0xf0 | (codePoint >> 18),
				0x80 | ((codePoint >> 12) & 0x3f),
				0x80 | ((codePoint >> 6) & 0x3f),
				0x80 | (codePoint & 0x3f),
			);
		}
	}
	return Uint8Array.from(bytes);
}

/** Lenient: a malformed sequence yields replacement characters, never a throw. */
function utf8Decode(bytes: Uint8Array): string {
	let text = '';
	let index = 0;
	while (index < bytes.length) {
		const lead = bytes[index++] as number;
		let codePoint: number;
		let trailing: number;
		if (lead < 0x80) {
			codePoint = lead;
			trailing = 0;
		} else if (lead >= 0xc0 && lead < 0xe0) {
			codePoint = lead & 0x1f;
			trailing = 1;
		} else if (lead >= 0xe0 && lead < 0xf0) {
			codePoint = lead & 0x0f;
			trailing = 2;
		} else if (lead >= 0xf0 && lead < 0xf8) {
			codePoint = lead & 0x07;
			trailing = 3;
		} else {
			text += '�';
			continue;
		}
		let valid = true;
		for (let step = 0; step < trailing; step++) {
			const next = bytes[index];
			if (next === undefined || (next & 0xc0) !== 0x80) {
				valid = false;
				break;
			}
			codePoint = (codePoint << 6) | (next & 0x3f);
			index++;
		}
		text += valid && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '�';
	}
	return text;
}

function base64UrlEncode(bytes: Uint8Array): string {
	let text = '';
	for (let index = 0; index < bytes.length; index += 3) {
		const first = bytes[index] as number;
		const second = bytes[index + 1];
		const third = bytes[index + 2];
		text += BASE64_ALPHABET.charAt(first >> 2);
		text += BASE64_ALPHABET.charAt(((first & 0x03) << 4) | ((second ?? 0) >> 4));
		if (second !== undefined)
			text += BASE64_ALPHABET.charAt(((second & 0x0f) << 2) | ((third ?? 0) >> 6));
		if (third !== undefined) text += BASE64_ALPHABET.charAt(third & 0x3f);
	}
	return text.replace(/\+/g, '-').replace(/\//g, '_');
}

/** `text` without the `=` padding at its end. A loop: the pattern `/=+$/` retries from every
 *  `=` of a long run and takes seconds on 100 kB of them. */
function withoutPadding(text: string): string {
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 0x3d) end--;
	return text.slice(0, end);
}

/** Standard or URL-safe alphabet, with or without padding. `null` for anything else. */
function base64Decode(text: string): Uint8Array | null {
	const body = withoutPadding(text.replace(/-/g, '+').replace(/_/g, '/'));
	if (!/^[A-Za-z0-9+/]*$/.test(body) || body.length % 4 === 1) return null;
	const bytes = new Uint8Array(Math.floor((body.length * 3) / 4));
	let buffer = 0;
	let bits = 0;
	let written = 0;
	for (const character of body) {
		buffer = (buffer << 6) | BASE64_ALPHABET.indexOf(character);
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			bytes[written++] = (buffer >> bits) & 0xff;
		}
	}
	return bytes;
}

const PEM_BEGIN = '-----BEGIN PRIVATE KEY-----';
const PEM_END = '-----END PRIVATE KEY-----';

/** What stands between the first PKCS#8 BEGIN line and the END line after it; `null` without
 *  both. Two searches: a lazy pattern from BEGIN to END scans to the end of the text again from
 *  every BEGIN when no END follows. */
function armouredBody(text: string): string | null {
	const begin = text.indexOf(PEM_BEGIN);
	if (begin === -1) return null;
	const start = begin + PEM_BEGIN.length;
	const end = text.indexOf(PEM_END, start);
	return end === -1 ? null : text.slice(start, end);
}

/** The DER bytes inside the PEM armour. Messages never quote the input. */
function pkcs8FromPem(pem: string): Uint8Array {
	if (typeof pem !== 'string' || pem.trim() === '') {
		throw new TypeError(`apple-music: \`privateKeyPem\` is empty: ${PEM_HINT}.`);
	}
	// A secret store or an environment variable often hands the file over with its line
	// breaks spelled as the two characters backslash + n.
	const text = pem.replace(/\\r/g, '').replace(/\\n/g, '\n');
	const armoured = armouredBody(text);
	if (armoured === null) {
		// `BEGIN EC PRIVATE KEY` is SEC1: WebCrypto cannot import it, and Apple never issues it.
		throw new TypeError(`apple-music: \`privateKeyPem\` has no PKCS#8 armour: ${PEM_HINT}.`);
	}
	const body = armoured.replace(/\s+/g, '');
	const der = body === '' ? null : base64Decode(body);
	if (!der)
		throw new TypeError(`apple-music: \`privateKeyPem\` does not contain valid base64: ${PEM_HINT}.`);
	return der;
}

function resolveSubtle(subtle: AppleMusicSubtleCrypto | undefined): AppleMusicSubtleCrypto {
	const found =
		subtle ??
		(globalThis as { crypto?: { subtle?: AppleMusicSubtleCrypto } }).crypto?.subtle ??
		undefined;
	if (!found || typeof found.importKey !== 'function' || typeof found.sign !== 'function') {
		throw new ConfigError(
			'apple-music: signAppleMusicDeveloperToken needs WebCrypto (crypto.subtle): available in Node >= 20, Deno, Bun, ' +
				'edge runtimes and browsers in a secure context — not in React Native. Sign on a ' +
				'server or at build time and hand the client a token.',
			{ provider: APPLE_MUSIC_PROVIDER },
		);
	}
	return found;
}

/** What Apple issues for a Team ID and for a key ID alike: ten upper-case letters and digits. */
const IDENTIFIER_LENGTH = 10;
const IDENTIFIER_PATTERN = /^[A-Z0-9]{10}$/;

/** The largest `iat` read as Unix seconds (the year 5138); above it the figure is milliseconds. */
const MAX_ISSUED_AT_SECONDS = 1e11;

function assertIdentifier(name: string, value: unknown): asserts value is string {
	if (typeof value !== 'string' || value === '' || /\s/.test(value)) {
		throw new TypeError(`apple-music: \`${name}\` must be a non-empty string without whitespace.`);
	}
	// The value is not quoted: a caller who mixed up the arguments may have passed the key.
	if (value.length !== IDENTIFIER_LENGTH) {
		throw new TypeError(
			`apple-music: \`${name}\` must have ${String(IDENTIFIER_LENGTH)} characters, got ${String(value.length)}.`,
		);
	}
	if (!IDENTIFIER_PATTERN.test(value)) {
		throw new TypeError(`apple-music: \`${name}\` must be upper-case letters and digits.`);
	}
}

/** `bytes` as an `ArrayBuffer` of exactly its own length. */
function bufferOf(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

/** The failure of a foreign WebCrypto call as a cause that can carry no key material: its
 *  name only. A polyfill may quote the key bytes in its message. */
function causeOf(error: unknown): Error {
	const name = (error as { name?: unknown } | null)?.name;
	return new Error(typeof name === 'string' && name !== '' ? name : 'Error');
}

function originClaim(origin: string | readonly string[] | undefined): string[] | undefined {
	if (origin === undefined) return undefined;
	const list = typeof origin === 'string' ? [origin] : [...origin];
	if (list.length === 0 || list.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
		throw new TypeError('apple-music: `origin` must be a non-empty string or a non-empty list of them.');
	}
	return list;
}

/**
 * Signs an Apple Music developer token (an ES256 JWT) with WebCrypto.
 *
 * Runs wherever `crypto.subtle` exists, which excludes React Native — and signing inside any
 * shipped client means shipping the private key. Sign on a server or in a build step and hand
 * the client the token (`getToken` of the client configuration).
 *
 * Throws `RangeError` for a lifetime outside 1..`APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS`,
 * `TypeError` for a key that is not the P-256 PKCS#8 `.p8` file (the key text is never put
 * into a message), `ConfigError` where WebCrypto is missing.
 */
export async function signAppleMusicDeveloperToken(
	options: AppleMusicDeveloperTokenOptions,
): Promise<string> {
	assertIdentifier('teamId', options.teamId);
	assertIdentifier('keyId', options.keyId);
	const lifetime = options.expiresInSeconds;
	if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS) {
		throw new RangeError(
			`apple-music: \`expiresInSeconds\` must be an integer from 1 to ${APPLE_MUSIC_MAX_TOKEN_LIFETIME_SECONDS} ` +
				`(Apple's ceiling, about six months), got ${String(lifetime)}.`,
		);
	}
	const issuedAt = options.issuedAt ?? Math.floor(Date.now() / 1000);
	if (!Number.isInteger(issuedAt) || issuedAt < 0) {
		throw new RangeError(
			`apple-music: \`issuedAt\` must be a non-negative integer of Unix seconds, got ${String(issuedAt)}.`,
		);
	}
	if (issuedAt > MAX_ISSUED_AT_SECONDS) {
		throw new RangeError(
			`apple-music: \`issuedAt\` is Unix SECONDS; ${String(issuedAt)} looks like milliseconds.`,
		);
	}
	const origin = originClaim(options.origin);
	const der = pkcs8FromPem(options.privateKeyPem);
	const subtle = resolveSubtle(options.subtle);

	let key: unknown;
	try {
		key = await subtle.importKey('pkcs8', bufferOf(der), { name: 'ECDSA', namedCurve: 'P-256' }, false, [
			'sign',
		]);
	} catch (cause) {
		throw new TypeError('apple-music: `privateKeyPem` is not a P-256 PKCS#8 key.', {
			// The foreign error may quote key bytes (a polyfill): only its name is kept.
			// eslint-disable-next-line preserve-caught-error
			cause: causeOf(cause),
		});
	}

	const header = { alg: 'ES256', kid: options.keyId, typ: 'JWT' };
	const payload: Record<string, unknown> = { iss: options.teamId, iat: issuedAt, exp: issuedAt + lifetime };
	if (origin) payload.origin = origin;
	const signingInput =
		base64UrlEncode(utf8Encode(JSON.stringify(header))) +
		'.' +
		base64UrlEncode(utf8Encode(JSON.stringify(payload)));

	let signature: Uint8Array;
	try {
		// WebCrypto answers with the raw 64-byte r || s form (IEEE P1363), which IS the JOSE
		// signature format: nothing to unwrap. A DER-encoded signature here is what makes
		// Apple answer 401 for tokens signed elsewhere.
		signature = new Uint8Array(
			await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, bufferOf(utf8Encode(signingInput))),
		);
	} catch (cause) {
		throw new TypeError('apple-music: `privateKeyPem` is not a P-256 PKCS#8 key.', {
			// The foreign error may quote key bytes (a polyfill): only its name is kept.
			// eslint-disable-next-line preserve-caught-error
			cause: causeOf(cause),
		});
	}
	if (signature.byteLength !== 64) {
		throw new TypeError(
			'apple-music: the WebCrypto implementation did not return a 64-byte ES256 signature.',
		);
	}
	return `${signingInput}.${base64UrlEncode(signature)}`;
}

function jsonSegment(segment: string): Record<string, unknown> | null {
	const bytes = base64Decode(segment);
	if (!bytes || bytes.length === 0) return null;
	try {
		const value: unknown = JSON.parse(utf8Decode(bytes));
		return typeof value === 'object' && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function stringOf(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Reads the header and the payload of a developer token WITHOUT verifying the signature;
 * `null` when the string is not a JWT. Pure JavaScript, so it also runs where neither `atob`
 * nor `crypto.subtle` exist. For checking `expiresAt` before a token is shipped or used —
 * never as proof that a token is genuine.
 */
export function decodeAppleMusicDeveloperToken(token: string): AppleMusicDeveloperTokenClaims | null {
	if (typeof token !== 'string') return null;
	const segments = token.trim().split('.');
	if (segments.length !== 3 || segments.some((segment) => segment === '')) return null;
	const header = jsonSegment(segments[0] as string);
	const payload = jsonSegment(segments[1] as string);
	if (!header || !payload) return null;

	const claims: AppleMusicDeveloperTokenClaims = {};
	const teamId = stringOf(payload.iss);
	const keyId = stringOf(header.kid);
	const algorithm = stringOf(header.alg);
	const issuedAt = numberOf(payload.iat);
	const expiresAt = numberOf(payload.exp);
	if (teamId !== undefined) claims.teamId = teamId;
	if (keyId !== undefined) claims.keyId = keyId;
	if (algorithm !== undefined) claims.algorithm = algorithm;
	if (issuedAt !== undefined) claims.issuedAt = issuedAt;
	if (expiresAt !== undefined) claims.expiresAt = expiresAt;
	const origin: unknown = payload.origin;
	if (typeof origin === 'string') claims.origin = [origin];
	else if (Array.isArray(origin)) claims.origin = origin.filter((entry) => typeof entry === 'string');
	return claims;
}
