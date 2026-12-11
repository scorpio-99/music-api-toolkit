import { afterEach } from 'vitest';

// No test may reach the network. A client built without a fake `fetch` falls back to the
// platform's, which here refuses and fails the test that called it, even when the library turned
// the refusal into an answer (a stale copy, a `null`, a logged warning).

const reached: string[] = [];

function refuse(input: unknown): Promise<never> {
	reached.push(typeof input === 'string' ? input : String(input));
	return Promise.reject(new TypeError('test/setup.ts: the platform fetch is not available in tests.'));
}

globalThis.fetch = refuse;

afterEach(() => {
	if (reached.length === 0) return;
	const urls = reached.splice(0);
	throw new Error(`a test reached the platform fetch instead of a fake: ${urls.join(', ')}`);
});
