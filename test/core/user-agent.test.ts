import { describe, expect, it } from 'vitest';
import { ConfigError, assertUserAgent, createUserAgent } from '../../src/core/index';

/** The message of the ConfigError `run` throws. */
function problemOf(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		return (error as ConfigError).message;
	}
	throw new Error('expected a ConfigError');
}

describe('user agent', () => {
	it('createUserAgent builds name/version (contact)', () => {
		expect(
			createUserAgent({ name: 'gig-finder', version: '1.4.0', contact: 'https://example.org/contact' }),
		).toBe('gig-finder/1.4.0 (https://example.org/contact)');
	});

	it('accepts a URL contact and an e-mail contact', () => {
		expect(assertUserAgent('gig-finder/1.4.0 (https://example.org/contact)')).toBe(
			'gig-finder/1.4.0 (https://example.org/contact)',
		);
		expect(assertUserAgent('gig-finder/1.4.0 (http://example.org)')).toBe(
			'gig-finder/1.4.0 (http://example.org)',
		);
		expect(assertUserAgent('gig-finder/1.4.0 (dev@example.org)')).toBe(
			'gig-finder/1.4.0 (dev@example.org)',
		);
		expect(
			createUserAgent({ name: 'gig_finder', version: '2.0.0-beta+7', contact: 'dev@example.org' }),
		).toBe('gig_finder/2.0.0-beta+7 (dev@example.org)');
		// Spaces inside the parentheses are a common spelling of the same form.
		expect(assertUserAgent('gig-finder/1.4.0 ( dev@example.org )')).toBe(
			'gig-finder/1.4.0 ( dev@example.org )',
		);
	});

	it('accepts further product tokens after the contact', () => {
		const value = 'gig-finder/1.4.0 (https://example.org/contact) music-api-toolkit/0.1';
		expect(assertUserAgent(value)).toBe(value);
	});

	it('trims surrounding whitespace', () => {
		expect(assertUserAgent('  gig-finder/1.4.0 (dev@example.org)\t')).toBe(
			'gig-finder/1.4.0 (dev@example.org)',
		);
		expect(createUserAgent({ name: 'gig-finder', version: '1.4.0', contact: ' dev@example.org ' })).toBe(
			'gig-finder/1.4.0 (dev@example.org)',
		);
	});

	it('rejects empty and whitespace-only strings', () => {
		expect(problemOf(() => assertUserAgent(''))).toContain('empty');
		expect(problemOf(() => assertUserAgent('   \t'))).toContain('empty');
		expect(problemOf(() => assertUserAgent(undefined as unknown as string))).toContain('string');
	});

	it('rejects a missing version, a missing contact, an empty contact', () => {
		expect(problemOf(() => assertUserAgent('gig-finder (dev@example.org)'))).toContain(
			'the version after the product name is missing',
		);
		expect(problemOf(() => assertUserAgent('gig-finder/1.4.0'))).toContain(
			'the contact in parentheses is missing',
		);
		expect(problemOf(() => assertUserAgent('gig-finder/1.4.0 dev@example.org'))).toContain(
			'the contact in parentheses is missing',
		);
		expect(problemOf(() => assertUserAgent('gig-finder/1.4.0 ()'))).toContain('the contact is empty');
		expect(problemOf(() => assertUserAgent('gig-finder/1.4.0 (  )'))).toContain('the contact is empty');
		expect(problemOf(() => assertUserAgent('(dev@example.org)'))).toContain(
			'it must start with a product token',
		);
	});

	it('rejects a contact that is neither URL nor e-mail', () => {
		for (const contact of [
			'my app',
			'example',
			'ftp://example.org',
			'https://',
			'dev@localhost',
			'@example.org',
			// The host of a URL ends at its first `@`: whatever follows is no host of the URL.
			'https://dev.team@example',
		]) {
			expect(problemOf(() => assertUserAgent(`gig-finder/1.4.0 (${contact})`))).toContain('neither');
		}
		expect(
			problemOf(() => createUserAgent({ name: 'gig-finder', version: '1.4.0', contact: 'nobody' })),
		).toContain('neither');
	});

	it('rejects browser strings', () => {
		const browsers = [
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
			'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
			'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
			'gig-finder/1.4.0 (dev@example.org) Chrome/140.0.0.0',
			'gig-finder/1.4.0 (dev@example.org) AppleWebKit/605.1.15',
		];
		for (const value of browsers) expect(problemOf(() => assertUserAgent(value))).toContain('browser');
		// A product that merely ends in a browser's name is not a browser token.
		expect(assertUserAgent('MusicSafari/1.0 (dev@example.org)')).toBe(
			'MusicSafari/1.0 (dev@example.org)',
		);
	});

	it('rejects bare library defaults', () => {
		const defaults = [
			'okhttp/4.9.2',
			'node',
			'curl/8.0',
			'python-requests/2.31',
			'node-fetch/3.3 (dev@example.org)',
			'undici (dev@example.org)',
			'axios/1.7.0',
			'Dalvik/2.1.0 (Linux; U; Android 14)',
			'CFNetwork/1568.100.1 (dev@example.org)',
			'Darwin/24.0.0',
		];
		for (const value of defaults)
			expect(problemOf(() => assertUserAgent(value))).toContain('HTTP library');
		// As a LATER token a library name says nothing against the application in front.
		expect(assertUserAgent('gig-finder/1.4.0 (dev@example.org) okhttp/4.9.2')).toContain('okhttp');
	});

	it('rejects CR/LF, control and non-ASCII characters', () => {
		const values = [
			'gig-finder/1.4.0 (dev@example.org)\r\nX-Injected: 1',
			'gig-finder/1.4.0\n(dev@example.org)',
			'gig-finder/1.4.0 (dev@example.org)\u0000x',
			'gig-finder/1.4.0\t(dev@example.org)',
			'gíg-finder/1.4.0 (dev@example.org)',
			'gig-finder/1.4.0 (dev@exämple.org)',
			'gig-finder/1.4.0 (dev@example.org) 🎵/1',
		];
		for (const value of values)
			expect(problemOf(() => assertUserAgent(value))).toContain('control or non-ASCII');
	});

	it('createUserAgent rejects invalid name and version tokens and a contact that is no string', () => {
		const contact = 'dev@example.org';
		for (const name of ['', 'gig finder', 'gig/finder', 'gig(finder)', 'gíg']) {
			expect(problemOf(() => createUserAgent({ name, version: '1.0', contact }))).toContain(
				'the name must be a product token',
			);
		}
		for (const version of ['', '1 0', '1/0', '(1)']) {
			expect(problemOf(() => createUserAgent({ name: 'gig-finder', version, contact }))).toContain(
				'the version must be a token',
			);
		}
		expect(
			problemOf(() => createUserAgent({ name: 'gig-finder', version: '1.0', contact: '' })),
		).toContain('the contact is empty');
		for (const missing of [undefined, null, 42]) {
			expect(
				problemOf(() =>
					createUserAgent({
						name: 'gig-finder',
						version: '1.0',
						contact: missing as unknown as string,
					}),
				),
			).toContain('the contact is missing');
		}
		expect(problemOf(() => createUserAgent({ name: 'curl', version: '8.0', contact }))).toContain(
			'HTTP library',
		);
	});

	it('createUserAgent checks each part on its own, not only the header it builds', () => {
		// Each of these interpolates into a header `assertUserAgent` accepts, with a contact the
		// caller never gave as the contact.
		const contact = 'dev@example.org';
		expect(assertUserAgent('gig/1 (x@example.org) other/1 (dev@example.org)')).toBeTypeOf('string');
		expect(
			problemOf(() => createUserAgent({ name: 'gig/1 (x@example.org) other', version: '1', contact })),
		).toContain('the name must be a product token');
		expect(
			problemOf(() => createUserAgent({ name: 'gig', version: '1 (x@example.org) other/1', contact })),
		).toContain('the version must be a token');
	});

	it('every rejection is a ConfigError whose message names the problem', () => {
		const cases: [string, string][] = [
			['', 'empty'],
			['gig-finder', 'the version after the product name is missing'],
			['gig-finder/1.0', 'the contact in parentheses is missing'],
			['gig-finder/1.0 (nobody)', 'neither'],
			['Mozilla/5.0 (dev@example.org)', 'browser'],
			['okhttp/4.9.2 (dev@example.org)', 'HTTP library'],
			['gig-finder/1.0 (dev@example.org)\n', ''],
		];
		for (const [value, problem] of cases) {
			if (problem === '') {
				// A trailing line break is surrounding whitespace and trimmed, not an error.
				expect(assertUserAgent(value)).toBe('gig-finder/1.0 (dev@example.org)');
				continue;
			}
			const message = problemOf(() => assertUserAgent(value));
			expect(message).toContain('Invalid User-Agent');
			expect(message).toContain(problem);
			expect(message).toContain('name/version (contact)');
		}
	});

	it('createUserAgent refuses parts that are no object with a ConfigError, not a TypeError', () => {
		for (const parts of [null, undefined, 'gig-finder/1.0']) {
			expect(problemOf(() => createUserAgent(parts as never))).toContain('the parts must be an object');
		}
	});

	it('names a contact that holds a parenthesis or is never closed as such, not as missing', () => {
		for (const value of ['gig-finder/1.0 (dev@example.org (Jo))', 'gig-finder/1.0 (dev@example.org']) {
			const message = problemOf(() => assertUserAgent(value));
			expect(message).toContain('must not contain parentheses');
			expect(message).not.toContain('is missing');
		}
	});

	it('carries the provider it is given, from both helpers', () => {
		for (const run of [
			() => assertUserAgent('curl/8.0', 'example'),
			() => createUserAgent({ name: 'x y', version: '1', contact: 'dev@example.org' }, 'example'),
			() => createUserAgent({ name: 'gig', version: '1', contact: 'nobody' }, 'example'),
		]) {
			let error: unknown;
			try {
				run();
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect((error as ConfigError).provider).toBe('example');
			expect((error as ConfigError).message).toMatch(/^example: Invalid User-Agent: /);
		}
		expect(problemOf(() => assertUserAgent('curl/8.0'))).toMatch(/^Invalid User-Agent: /);
	});
});
