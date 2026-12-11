import { describe, expect, it } from 'vitest';
import { redactText, redactUrl } from '../../src/core/internal';

describe('redact', () => {
	it('redactUrl keeps origin and path, survives an unparsable input', () => {
		expect(redactUrl('https://api.example.org/v2/events.json?apikey=secret#top')).toBe(
			'https://api.example.org/v2/events.json',
		);
		expect(redactUrl('https://api.example.org:8443/a/b')).toBe('https://api.example.org:8443/a/b');
		expect(redactUrl('https://api.example.org/a#token=secret')).toBe('https://api.example.org/a');
		expect(redactUrl('https://user:secret@api.example.org/a?x=1')).toBe('https://api.example.org/a');
		expect(redactUrl('not a url?apikey=secret')).toBe('not a url');
		expect(redactUrl('')).toBe('');
	});

	it('redactUrl reads a URL the way fetch does', () => {
		// The userinfo ends at the LAST `@` of the authority.
		expect(redactUrl('https://user:p@SECRET@host.example/x')).toBe('https://host.example/x');
		// Leading whitespace and control characters, and tabs or line breaks anywhere, are ignored.
		expect(redactUrl(' https://user:SECRET@host.example/x')).toBe('https://host.example/x');
		expect(redactUrl('\u0001\thttps://user:SECRET@host.example/x \n')).toBe('https://host.example/x');
		expect(redactUrl('ht\ntps://user:SEC\tRET@host.example/x')).toBe('https://host.example/x');
		// No scheme, any number of slashes, backslashes for slashes.
		expect(redactUrl('//user:SECRET@host.example/x')).toBe('//host.example/x');
		expect(redactUrl('https:/user:SECRET@host.example/x')).toBe('https:/host.example/x');
		expect(redactUrl('https:user:SECRET@host.example/x')).toBe('https:host.example/x');
		expect(redactUrl('https:\\\\user:SECRET@host.example\\x?k=SECRET')).toBe('https://host.example/x');
		expect(redactUrl('HTTPS://user:SECRET@host.example/x?APIKEY=SECRET')).toBe('HTTPS://host.example/x');
		// An `@` in the path is not userinfo.
		expect(redactUrl('https://host.example/users/@me')).toBe('https://host.example/users/@me');
		expect(redactUrl('https://host.example:8443/a@b/c')).toBe('https://host.example:8443/a@b/c');
	});

	it('redactText takes URLs, bare query strings and the known secrets out of running text', () => {
		const url = 'https://host.example/v2/events.json?apikey=SECRETKEY123&size=20#frag-part';
		expect(redactText(`request to ${url} failed, reason: getaddrinfo ENOTFOUND host.example`)).toBe(
			'request to https://host.example/v2/events.json failed, reason: getaddrinfo ENOTFOUND host.example',
		);
		expect(redactText('Invalid URL: /v2/events.json?apikey=SECRETKEY123')).toBe(
			'Invalid URL: /v2/events.json',
		);
		expect(redactText('"https://user:SECRET@host.example/x" refused')).toBe(
			'"https://host.example/x" refused',
		);
		expect(redactText('key SECRETKEY123 rejected, size 20', url)).toBe(
			'key [redacted] rejected, size 20',
		);
		expect(redactText('connect ECONNREFUSED 127.0.0.1:443')).toBe('connect ECONNREFUSED 127.0.0.1:443');
		expect(redactText('')).toBe('');
	});
});
