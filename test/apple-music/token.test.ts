import { KeyObject, verify as nodeVerify, webcrypto } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS,
	decodeAppleMusicDeveloperToken,
	signAppleMusicDeveloperToken,
} from '../../src/apple-music/index';
import type { AppleMusicDeveloperTokenOptions, AppleMusicSubtleCrypto } from '../../src/apple-music/index';
import { ConfigError } from '../../src/core/index';

// Every key in this file is generated when the suite runs. No key material is checked in.

const subtle = webcrypto.subtle;
const ARMOUR = 'PRIVATE KEY';

function pem(der: ArrayBuffer, label = ARMOUR, lineEnd = '\n'): string {
	const lines =
		Buffer.from(der)
			.toString('base64')
			.match(/.{1,64}/g) ?? [];
	return [`-----BEGIN ${label}-----`, ...lines, `-----END ${label}-----`, ''].join(lineEnd);
}

function fromBase64Url(text: string): Buffer {
	return Buffer.from(text, 'base64url');
}

function parts(token: string): {
	header: Record<string, unknown>;
	payload: Record<string, unknown>;
	signature: Buffer;
	signingInput: Buffer;
} {
	const [header = '', payload = '', signature = ''] = token.split('.');
	return {
		header: JSON.parse(fromBase64Url(header).toString('utf8')) as Record<string, unknown>,
		payload: JSON.parse(fromBase64Url(payload).toString('utf8')) as Record<string, unknown>,
		signature: fromBase64Url(signature),
		signingInput: Buffer.from(`${header}.${payload}`, 'utf8'),
	};
}

let keyPair: webcrypto.CryptoKeyPair;
let privateKeyPem: string;
let options: AppleMusicDeveloperTokenOptions;

afterEach(() => {
	vi.useRealTimers();
});

beforeAll(async () => {
	keyPair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
	privateKeyPem = pem(await subtle.exportKey('pkcs8', keyPair.privateKey));
	options = {
		teamId: 'TEAM000001',
		keyId: 'KEY0000001',
		privateKeyPem,
		expiresInMs: 3_600_000,
		issuedAtMs: 1_800_000_000_000,
	};
});

describe('signAppleMusicDeveloperToken', () => {
	it('signs a token that verifies with the public key (round trip)', async () => {
		const token = await signAppleMusicDeveloperToken(options);
		const { signature, signingInput } = parts(token);
		expect(signature.byteLength).toBe(64);
		await expect(
			subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.publicKey, signature, signingInput),
		).resolves.toBe(true);
	});

	it('emits the JOSE signature format, not DER: another implementation verifies it', async () => {
		const token = await signAppleMusicDeveloperToken(options);
		const { signature, signingInput } = parts(token);
		const publicKey = KeyObject.from(keyPair.publicKey);
		expect(
			nodeVerify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature),
		).toBe(true);
		expect(nodeVerify('sha256', signingInput, { key: publicKey, dsaEncoding: 'der' }, signature)).toBe(
			false,
		);
	});

	it('fails verification for a tampered payload', async () => {
		const token = await signAppleMusicDeveloperToken(options);
		const [header = '', , signature = ''] = token.split('.');
		const forged = Buffer.from(
			JSON.stringify({ iss: 'TEAM999999', iat: 1_800_000_000, exp: 1_900_000_000 }),
		).toString('base64url');
		await expect(
			subtle.verify(
				{ name: 'ECDSA', hash: 'SHA-256' },
				keyPair.publicKey,
				fromBase64Url(signature),
				Buffer.from(`${header}.${forged}`),
			),
		).resolves.toBe(false);
	});

	it('writes the header and the claims Apple asks for', async () => {
		const { header, payload } = parts(await signAppleMusicDeveloperToken(options));
		expect(header).toEqual({ alg: 'ES256', kid: 'KEY0000001', typ: 'JWT' });
		expect(payload).toEqual({ iss: 'TEAM000001', iat: 1_800_000_000, exp: 1_800_003_600 });
		expect('origin' in payload).toBe(false);
	});

	it('emits origin as an array, also for a single string', async () => {
		const single = parts(
			await signAppleMusicDeveloperToken({ ...options, origin: 'https://app.example.test' }),
		);
		expect(single.payload.origin).toEqual(['https://app.example.test']);
		const several = parts(
			await signAppleMusicDeveloperToken({
				...options,
				origin: ['https://a.example.test', 'https://b.example.test'],
			}),
		);
		expect(several.payload.origin).toEqual(['https://a.example.test', 'https://b.example.test']);
		await expect(signAppleMusicDeveloperToken({ ...options, origin: [] })).rejects.toBeInstanceOf(
			TypeError,
		);
	});

	it('defaults iat to now', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-14T12:00:00.900Z'));
		const { payload } = parts(await signAppleMusicDeveloperToken({ ...options, issuedAtMs: undefined }));
		expect(payload.iat).toBe(Math.floor(Date.parse('2026-03-14T12:00:00Z') / 1000));
		expect(payload.exp).toBe((payload.iat as number) + 3600);
	});

	it('encodes all three segments as base64url without padding', async () => {
		const token = await signAppleMusicDeveloperToken({
			...options,
			origin: 'https://münchen.example.test/?a=b',
		});
		const segments = token.split('.');
		expect(segments).toHaveLength(3);
		for (const segment of segments) expect(segment).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(parts(token).payload.origin).toEqual(['https://münchen.example.test/?a=b']);
	});

	it('accepts the maximum lifetime and nothing beyond or below', async () => {
		expect(APPLE_MUSIC_MAX_TOKEN_LIFETIME_MS).toBe(15_777_000_000);
		const longest = parts(
			await signAppleMusicDeveloperToken({ ...options, expiresInMs: 15_777_000_000 }),
		);
		expect((longest.payload.exp as number) - (longest.payload.iat as number)).toBe(15_777_000);
		const shortest = parts(await signAppleMusicDeveloperToken({ ...options, expiresInMs: 1_000 }));
		expect((shortest.payload.exp as number) - (shortest.payload.iat as number)).toBe(1);
		for (const expiresInMs of [
			15_777_000_001,
			999,
			0,
			-1,
			1.5,
			Number.NaN,
			undefined as unknown as number,
		]) {
			await expect(signAppleMusicDeveloperToken({ ...options, expiresInMs })).rejects.toBeInstanceOf(
				RangeError,
			);
		}
		await expect(
			signAppleMusicDeveloperToken({ ...options, expiresInMs: 15_777_000_001 }),
		).rejects.toThrow('15777000000');
	});

	it('does not quote a text given as the lifetime: it may be the key', async () => {
		const failure: unknown = await signAppleMusicDeveloperToken({
			...options,
			expiresInMs: 'PRIVATE-KEY-TEXT' as unknown as number,
		}).catch((caught: unknown) => caught);
		expect(failure).toBeInstanceOf(RangeError);
		expect((failure as RangeError).message).toMatch(/, got string\.$/);
	});

	it('counts the lifetime in whole seconds: `exp` is `iat` plus the seconds of `expiresInMs`', async () => {
		const { payload } = parts(await signAppleMusicDeveloperToken({ ...options, expiresInMs: 61_999 }));
		expect(payload).toMatchObject({ iat: 1_800_000_000, exp: 1_800_000_061 });
		const late = parts(await signAppleMusicDeveloperToken({ ...options, issuedAtMs: 1_800_000_000_999 }));
		expect(late.payload).toMatchObject({ iat: 1_800_000_000, exp: 1_800_003_600 });
	});

	it('refuses an option it does not read, the old seconds names included', async () => {
		for (const [field, value] of [
			['issuedAt', 1_800_000_000],
			['expiresInSeconds', 3600],
			['expiresIn', 3600],
		] as const) {
			const failure: unknown = await signAppleMusicDeveloperToken({
				...options,
				[field]: value,
			}).catch((error: unknown) => error);
			expect(failure, field).toBeInstanceOf(TypeError);
			expect((failure as Error).message).toMatch(
				new RegExp(`^apple-music: unknown option \`${field}\``),
			);
		}
		for (const value of [null, 5, 'options', []]) {
			await expect(signAppleMusicDeveloperToken(value as never)).rejects.toBeInstanceOf(TypeError);
		}
	});

	it('rejects a missing or malformed team id and key id', async () => {
		for (const field of ['teamId', 'keyId'] as const) {
			const without: Partial<AppleMusicDeveloperTokenOptions> = { ...options };
			delete without[field];
			for (const given of [without, { ...options, [field]: '' }, { ...options, [field]: undefined }]) {
				await expect(
					signAppleMusicDeveloperToken(given as typeof options),
					field,
				).rejects.toBeInstanceOf(TypeError);
			}
			for (const value of ['TEAM 00001', ' TEAM00001', 'TEAM00001\n', 5, null]) {
				await expect(
					signAppleMusicDeveloperToken({ ...options, [field]: value as string }),
					`${field}=${String(value)}`,
				).rejects.toBeInstanceOf(TypeError);
			}
		}
	});

	it('refuses a team id or key id that has not the 10 characters Apple issues, as a call-argument error', async () => {
		for (const field of ['teamId', 'keyId'] as const) {
			for (const value of ['TEAM00001', 'TEAM0000011', 'YOUR_TEAM_ID', 'K']) {
				const failure: unknown = await signAppleMusicDeveloperToken({
					...options,
					[field]: value,
				}).catch((error: unknown) => error);
				expect(failure, `${field}=${value}`).toBeInstanceOf(TypeError);
				expect((failure as Error).message).toBe(
					`apple-music: \`${field}\` must have 10 characters, got ${String(value.length)}.`,
				);
			}
		}
		// Refused before the key is touched: no WebCrypto call is made.
		const subtleSpy = { importKey: vi.fn(), sign: vi.fn() };
		await expect(
			signAppleMusicDeveloperToken({ ...options, keyId: 'SHORT', subtle: subtleSpy }),
		).rejects.toBeInstanceOf(TypeError);
		expect(subtleSpy.importKey).not.toHaveBeenCalled();
	});

	it('refuses an identifier that is not ten upper-case letters and digits, without quoting it', async () => {
		for (const value of ['team00000a', 'TÉAM00000Ä', 'TEAM-00001', 'ＴＥＡＭ０００００１'.slice(0, 10)]) {
			const failure: unknown = await signAppleMusicDeveloperToken({ ...options, teamId: value }).catch(
				(error: unknown) => error,
			);
			expect(failure, value).toBeInstanceOf(TypeError);
			expect((failure as Error).message).not.toContain(value);
		}
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1_800_000_000, 1e11 - 1, '1800000000000'])(
		'throws RangeError for issuedAtMs %s',
		async (issuedAtMs) => {
			await expect(
				signAppleMusicDeveloperToken({ ...options, issuedAtMs: issuedAtMs as number }),
			).rejects.toBeInstanceOf(RangeError);
		},
	);

	it('refuses an issuedAtMs from the start of 2100 on: microseconds or a typo, never an issue time', async () => {
		const start2100 = Date.UTC(2100, 0, 1);
		for (const issuedAtMs of [start2100, 9_999_999_999_000, 1_800_000_000_000 * 1000]) {
			await expect(signAppleMusicDeveloperToken({ ...options, issuedAtMs })).rejects.toThrow(
				/`issuedAtMs` is epoch MILLISECONDS; \d+ lies past the year 2100\./,
			);
		}
		// The last figure taken.
		const { payload } = parts(
			await signAppleMusicDeveloperToken({ ...options, issuedAtMs: start2100 - 1 }),
		);
		expect(payload.iat).toBe(Math.floor((start2100 - 1) / 1000));
	});

	it('names seconds when issuedAtMs looks like them', async () => {
		await expect(signAppleMusicDeveloperToken({ ...options, issuedAtMs: 1_800_000_000 })).rejects.toThrow(
			/looks like seconds/,
		);
		// The first figure read as milliseconds.
		const { payload } = parts(await signAppleMusicDeveloperToken({ ...options, issuedAtMs: 1e11 }));
		expect(payload.iat).toBe(100_000_000);
	});

	it('never attaches a foreign WebCrypto error, which may quote key bytes, as the cause', async () => {
		const failing: AppleMusicSubtleCrypto = {
			importKey: async () => {
				const error = new Error('bad key MIGHAgEAMBMGByqGSM49AgEGCCqGSM49');
				error.name = 'DataError';
				throw error;
			},
			sign: async () => new ArrayBuffer(64),
		};
		const failure = (await signAppleMusicDeveloperToken({ ...options, subtle: failing }).catch(
			(error: unknown) => error,
		)) as Error & { cause?: unknown };
		expect(failure).toBeInstanceOf(TypeError);
		expect(String((failure.cause as Error).message)).toBe('DataError');
		expect(JSON.stringify(failure.cause)).not.toContain('MIGH');
	});

	it('accepts the platform crypto.subtle as an AppleMusicSubtleCrypto', () => {
		// Node's types; the DOM lib's `SubtleCrypto` is checked by the same declaration shape
		// (`ArrayBuffer` arguments, a `key` the platform types more narrowly).
		const platform: AppleMusicSubtleCrypto = subtle;
		expect(typeof platform.sign).toBe('function');
	});

	it('starts every message with the module prefix', async () => {
		const failing: Partial<Parameters<typeof signAppleMusicDeveloperToken>[0]>[] = [
			{ teamId: '' },
			{ keyId: 'KEY 000001' },
			{ keyId: 'KEY01' },
			{ expiresInMs: 0 },
			{ issuedAtMs: -1 },
			{ origin: [] },
			{ privateKeyPem: '' },
			{ privateKeyPem: 'no armour' },
			{ privateKeyPem: '-----BEGIN PRIVATE KEY-----\n!!!\n-----END PRIVATE KEY-----' },
			{ subtle: {} as never },
			{
				subtle: {
					importKey: async () => {
						throw new Error('refused');
					},
					sign: async () => new ArrayBuffer(64),
				},
			},
			{ subtle: { importKey: async () => ({}), sign: async () => new ArrayBuffer(8) } },
		];
		for (const override of failing) {
			const failure: unknown = await signAppleMusicDeveloperToken({ ...options, ...override }).catch(
				(error: unknown) => error,
			);
			expect(failure, JSON.stringify(Object.keys(override))).toBeInstanceOf(Error);
			expect((failure as Error).message).toMatch(/^apple-music: /);
		}
	});

	it('signs with every PEM variant a key file ends up as', async () => {
		const der = await subtle.exportKey('pkcs8', keyPair.privateKey);
		const variants = {
			lf: pem(der),
			crlf: pem(der, ARMOUR, '\r\n'),
			escapedNewlines: pem(der).replace(/\n/g, '\\n'),
			escapedCrlf: pem(der).replace(/\n/g, '\\r\\n'),
			surroundingWhitespace: `\n\n   ${pem(der)}  \t\n`,
			noTrailingNewline: pem(der).trimEnd(),
			oneLine: pem(der).replace(/\n/g, ' ').trim(),
		};
		for (const [name, variant] of Object.entries(variants)) {
			const token = await signAppleMusicDeveloperToken({ ...options, privateKeyPem: variant });
			const { signature, signingInput } = parts(token);
			await expect(
				subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.publicKey, signature, signingInput),
				name,
			).resolves.toBe(true);
		}
	});

	it('refuses anything that is not the PKCS#8 P-256 key, without quoting it', async () => {
		const der = await subtle.exportKey('pkcs8', keyPair.privateKey);
		const body = Buffer.from(der).toString('base64');
		const rsa = await subtle.generateKey(
			{
				name: 'RSASSA-PKCS1-v1_5',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['sign', 'verify'],
		);
		const p384 = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, [
			'sign',
			'verify',
		]);
		const bad = {
			sec1Armour: pem(der, `EC ${ARMOUR}`),
			noArmour: body,
			truncated: pem(der.slice(0, 40)),
			notBase64: `-----BEGIN ${ARMOUR}-----\n!!!${body.slice(0, 40)}???\n-----END ${ARMOUR}-----`,
			emptyBody: `-----BEGIN ${ARMOUR}-----\n-----END ${ARMOUR}-----`,
			rsa: pem(await subtle.exportKey('pkcs8', rsa.privateKey)),
			otherCurve: pem(await subtle.exportKey('pkcs8', p384.privateKey)),
			empty: '',
		};
		for (const [name, variant] of Object.entries(bad)) {
			const failure: unknown = await signAppleMusicDeveloperToken({
				...options,
				privateKeyPem: variant,
			}).catch((error: unknown) => error);
			expect(failure, name).toBeInstanceOf(TypeError);
			const message = (failure as Error).message;
			expect(message, name).not.toContain(body.slice(0, 24));
			expect(message, name).not.toContain(
				variant.replace(/-----[^-]+-----|\s/g, '').slice(0, 24) || 'unreachable-placeholder',
			);
		}
		const sec1 = (await signAppleMusicDeveloperToken({ ...options, privateKeyPem: bad.sec1Armour }).catch(
			(error: unknown) => error,
		)) as Error;
		expect(sec1.message).toContain('expected the PKCS#8 .p8 file as downloaded');
		const rsaFailure = (await signAppleMusicDeveloperToken({ ...options, privateKeyPem: bad.rsa }).catch(
			(error: unknown) => error,
		)) as Error;
		expect(rsaFailure.message).toBe('apple-music: `privateKeyPem` is not a P-256 PKCS#8 key.');
		expect(rsaFailure.cause).toBeDefined();
	});

	it('throws ConfigError naming server or build time where WebCrypto is missing', async () => {
		vi.stubGlobal('crypto', { subtle: undefined });
		await expect(signAppleMusicDeveloperToken(options)).rejects.toBeInstanceOf(ConfigError);
		await expect(signAppleMusicDeveloperToken(options)).rejects.toThrow(
			/Sign on a server or at build time/,
		);
		vi.stubGlobal('crypto', undefined);
		await expect(signAppleMusicDeveloperToken(options)).rejects.toThrow(/not in React Native/);
		// An injected implementation still works there.
		await expect(signAppleMusicDeveloperToken({ ...options, subtle })).resolves.toMatch(
			/^[\w-]+\.[\w-]+\.[\w-]+$/,
		);
	});

	it('uses the platform crypto.subtle by default and an injected one when given', async () => {
		// Bound before the spy replaces the platform method: the injected one does not reach it.
		const platformSignOriginal = subtle.sign.bind(subtle);
		const sign = vi.fn((...args: Parameters<typeof subtle.sign>) => platformSignOriginal(...args));
		const injected = {
			importKey: subtle.importKey.bind(subtle),
			sign,
		} as unknown as AppleMusicSubtleCrypto;
		const platformSign = vi.spyOn(globalThis.crypto.subtle, 'sign');

		await signAppleMusicDeveloperToken(options);
		expect(platformSign).toHaveBeenCalledTimes(1);
		expect(sign).not.toHaveBeenCalled();

		await signAppleMusicDeveloperToken({ ...options, subtle: injected });
		expect(sign).toHaveBeenCalledTimes(1);
		expect(platformSign).toHaveBeenCalledTimes(1);
		expect(sign.mock.calls[0]?.[0]).toEqual({ name: 'ECDSA', hash: 'SHA-256' });
	});
});

describe('decodeAppleMusicDeveloperToken', () => {
	it('reads back the claims of a signed token', async () => {
		const token = await signAppleMusicDeveloperToken({ ...options, origin: 'https://app.example.test' });
		expect(decodeAppleMusicDeveloperToken(token)).toEqual({
			teamId: 'TEAM000001',
			keyId: 'KEY0000001',
			algorithm: 'ES256',
			issuedAtMs: 1_800_000_000_000,
			expiresAtMs: 1_800_003_600_000,
			origin: ['https://app.example.test'],
		});
		expect(decodeAppleMusicDeveloperToken(`  ${token}\n`)?.teamId).toBe('TEAM000001');
	});

	it('answers null for anything that is not a JWT', () => {
		for (const value of [
			'',
			'opaque-token',
			'a.b',
			'a.b.c.d',
			'!!!.???.sig',
			'e30.bm90LWpzb24.sig',
			'WzFd.e30.sig',
			undefined as unknown as string,
		]) {
			expect(decodeAppleMusicDeveloperToken(value)).toBeNull();
		}
	});

	it('leaves out claims the token does not carry', () => {
		const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
		expect(decodeAppleMusicDeveloperToken(`${encode({})}.${encode({ exp: 'soon' })}.sig`)).toEqual({});
	});

	it('works without atob and crypto, and decodes non-ASCII claims', async () => {
		const token = await signAppleMusicDeveloperToken({
			...options,
			origin: 'https://münchen.example.test/🎵',
		});
		vi.stubGlobal('atob', undefined);
		vi.stubGlobal('crypto', undefined);
		vi.stubGlobal('TextDecoder', undefined);
		vi.stubGlobal('Buffer', undefined);
		const claims = decodeAppleMusicDeveloperToken(token);
		vi.unstubAllGlobals();
		expect(claims?.expiresAtMs).toBe(1_800_003_600_000);
		expect(claims?.origin).toEqual(['https://münchen.example.test/🎵']);
	});
});
