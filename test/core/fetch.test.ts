import { describe, expect, it, vi } from 'vitest';
import { ConfigError, resolveFetch, type FetchLike } from '../../src/core/internal';
import { fakeResponse } from './helpers';

describe('resolveFetch', () => {
	it('resolveFetch prefers the injected fetch and needs one of the two', async () => {
		const injected: FetchLike = async () => fakeResponse();
		expect(resolveFetch(injected)).toBe(injected);

		const platform = vi.fn(async () => fakeResponse({ body: 'platform' }));
		vi.stubGlobal('fetch', platform);
		const resolved = resolveFetch();
		await resolved('https://api.example.org/a', { headers: { A: 'b' } });
		expect(platform).toHaveBeenCalledWith('https://api.example.org/a', { headers: { A: 'b' } });

		vi.stubGlobal('fetch', undefined);
		expect(() => resolveFetch()).toThrow(ConfigError);
	});

	it('resolveFetch names the provider it is given in both of its refusals', () => {
		for (const run of [
			() => resolveFetch(5 as unknown as FetchLike, 'demo'),
			() => {
				vi.stubGlobal('fetch', undefined);
				return resolveFetch(undefined, 'demo');
			},
		]) {
			let error: unknown;
			try {
				run();
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(ConfigError);
			expect((error as ConfigError).provider).toBe('demo');
			expect((error as ConfigError).message).toMatch(/^demo: /);
		}
	});
});
