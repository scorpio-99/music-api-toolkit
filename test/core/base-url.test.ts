import { describe, expect, it } from 'vitest';
import { ConfigError, assertBaseUrl } from '../../src/core/index';

const OPTIONS = { provider: 'example' } as const;

/** The ConfigError `run` throws. */
function refusalOf(run: () => unknown): ConfigError {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		return error as ConfigError;
	}
	throw new Error('expected a ConfigError');
}

describe('assertBaseUrl', () => {
	it('accepts https URLs and normalises scheme, host, default port and trailing slashes', () => {
		const cases: [string, string][] = [
			['https://api.example.org', 'https://api.example.org'],
			['https://api.example.org/', 'https://api.example.org'],
			['https://api.example.org/discovery/v2///', 'https://api.example.org/discovery/v2'],
			['HTTPS://Proxy.Example.ORG:443/API/', 'https://proxy.example.org/API'],
			['https://proxy.example.org:8443/x', 'https://proxy.example.org:8443/x'],
			['https://proxy.example.org:08443', 'https://proxy.example.org:8443'],
			['https://192.0.2.10/v1', 'https://192.0.2.10/v1'],
			['https://[2001:db8::1]:9443/v1', 'https://[2001:db8::1]:9443/v1'],
			['https://localhost:3000', 'https://localhost:3000'],
			['https://xn--bcher-kva.example/a%20b/c', 'https://xn--bcher-kva.example/a%20b/c'],
		];
		for (const [value, normalised] of cases) {
			expect(assertBaseUrl(value, OPTIONS), value).toBe(normalised);
		}
	});

	it('refuses plain http for every host that is not loopback, whatever the option says', () => {
		for (const value of ['http://api.example.org', 'http://192.0.2.10', 'http://localhost.example.org']) {
			expect(
				refusalOf(() => assertBaseUrl(value, { ...OPTIONS, allowLoopbackHttp: true })).message,
			).toContain('must use https');
		}
	});

	it('accepts plain http for a loopback host only with the explicit option', () => {
		for (const value of [
			'http://localhost:8080/',
			'http://127.0.0.1:9000/v1',
			'http://127.1.2.3',
			'http://[::1]:3000',
		]) {
			expect(refusalOf(() => assertBaseUrl(value, OPTIONS)).message).toContain('loopback');
			expect(assertBaseUrl(value, { ...OPTIONS, allowLoopbackHttp: true }).startsWith('http://')).toBe(
				true,
			);
		}
		expect(assertBaseUrl('http://LOCALHOST:80/', { ...OPTIONS, allowLoopbackHttp: true })).toBe(
			'http://localhost',
		);
		expect(() => assertBaseUrl('http://127.0.0.256', { ...OPTIONS, allowLoopbackHttp: true })).toThrow(
			'must use https',
		);
	});

	it('refuses everything a credential must not follow, with the provider and the field named', () => {
		const refused = [
			'',
			'   ',
			'api.example.org',
			'//evil.example',
			'javascript:alert(1)',
			'ftp://files.example.org',
			'wss://api.example.org',
			'https://',
			'https:///path',
			'https://api.example.org?q=1',
			'https://api.example.org/v1?apikey=x',
			'https://api.example.org/#frag',
			'https://user:SECRETPW@proxy.example',
			'https://@proxy.example',
			'https://api.example.org/a b',
			' https://api.example.org',
			'https://api.example.org/\tx',
			'https://api.example.org\\@evil.example',
			'https://exämple.org',
			'https://api..example.org',
			'https://-api.example.org',
			'https://api.example.org.',
			'https://api.example.org:0',
			'https://api.example.org:65536',
			'https://api.example.org:x',
			'https://[zz]/',
			// An IPv4 address in brackets: brackets hold an IPv6 literal only.
			'https://[192.0.2.10]/',
			'https://api.example.org/a//b',
			'https://api.example.org/a/../b',
			'https://api.example.org/./b',
			'https://api.example.org/%2e%2E/b',
			'https://api.example.org/a%zz',
			'https://api.example.org/a"b',
		];
		for (const value of refused) {
			const error = refusalOf(() => assertBaseUrl(value, OPTIONS));
			expect(error.provider, value).toBe('example');
			expect(error.message, value).toMatch(/^example: `baseUrl` /);
		}
		const named = refusalOf(() => assertBaseUrl('ftp://x.example', { provider: 'p', field: 'proxyUrl' }));
		expect(named.message).toMatch(/^p: `proxyUrl` /);
	});

	it('refuses a value that is not a string', () => {
		for (const value of [undefined, null, 5, {}, ['https://api.example.org']]) {
			expect(refusalOf(() => assertBaseUrl(value, OPTIONS)).message).toContain('must be a string');
		}
	});

	it('never quotes a password, a query or a fragment in its message', () => {
		for (const value of [
			'https://user:SECRETPW@proxy.example/x',
			'https://proxy.example/x?apikey=SECRETPW',
			'https://proxy.example/x#SECRETPW',
			'http://user:SECRETPW@api.example.org',
		]) {
			const error = refusalOf(() => assertBaseUrl(value, OPTIONS));
			expect(error.message, value).not.toContain('SECRETPW');
			expect(JSON.stringify(error), value).not.toContain('SECRETPW');
		}
	});
});
