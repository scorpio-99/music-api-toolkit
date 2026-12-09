import type { Logger } from '../core/index';
import type { AppleMusicTokenRequest, AppleMusicUnauthorizedEvent } from './options';
import { decodeDeveloperToken } from './token';

/** After a failed `expiring` re-ask the held token keeps serving; the supplier (often a
 *  network call) is not asked again by every request in the meantime. */
const EXPIRING_RETRY_MS = 60_000;

export interface TokenStateConfig {
	token?: string;
	getToken?: (request: AppleMusicTokenRequest) => string | Promise<string>;
	onUnauthorized?: (event: AppleMusicUnauthorizedEvent) => void;
	refreshMarginSeconds: number;
	logger: Logger;
}

export interface TokenState {
	/** The token for the next request. Asks the supplier only when nothing usable is held or
	 *  the held token nears its `exp`. */
	current(): Promise<string>;
	/** After a 401 for `rejected`: a DIFFERENT token to repeat the request with, or `null`
	 *  when there is none (static token, supplier failed, supplier returned the same one). */
	renew(rejected: string, path: string): Promise<string | null>;
}

function assertToken(value: unknown): asserts value is string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new TypeError('apple-music: `getToken` must resolve with a non-empty developer token.');
	}
}

/** The per-client token memo. All state lives in the returned object's closure. */
export function createTokenState(config: TokenStateConfig): TokenState {
	const { getToken, onUnauthorized, logger } = config;
	const marginMs = config.refreshMarginSeconds * 1000;

	let held: string | undefined = getToken ? undefined : config.token;
	/** `exp` of `held` in epoch ms; `undefined` when the payload does not decode — such a
	 *  token is used until Apple rejects it. */
	let heldExpiresAt: number | undefined;
	/** The single flight of an `initial` or `expiring` ask. */
	let asking: Promise<string> | undefined;
	let nextExpiringAskAt = 0;
	/** The single flight of a renewal, and the token it is for. */
	let renewing: { rejected: string; result: Promise<string | null> } | undefined;
	let lastReported: string | undefined;

	function hold(token: string): void {
		held = token;
		const expiresAt = decodeDeveloperToken(token)?.expiresAt;
		heldExpiresAt = expiresAt === undefined ? undefined : expiresAt * 1000;
	}

	async function ask(request: AppleMusicTokenRequest): Promise<string> {
		// `async`, so a supplier that throws synchronously rejects like one that rejects.
		const token = await (getToken as NonNullable<typeof getToken>)(request);
		assertToken(token);
		return token;
	}

	function askOnce(reason: 'initial' | 'expiring'): Promise<string> {
		asking ??= ask({ reason })
			.then((token) => {
				hold(token);
				return token;
			})
			.finally(() => {
				asking = undefined;
			});
		return asking;
	}

	function report(rejected: string, path: string, renewed: boolean): void {
		if (!onUnauthorized || lastReported === rejected) return;
		lastReported = rejected;
		try {
			onUnauthorized({ rejectedToken: rejected, path, renewed });
		} catch {
			// An observer must not be able to fail the request it observes.
			logger.warn('apple-music: onUnauthorized threw');
		}
	}

	async function current(): Promise<string> {
		if (!getToken) return held as string;
		if (renewing) {
			// A request that starts during a renewal waits for its outcome instead of asking
			// the supplier a second time.
			const renewed = await renewing.result;
			if (renewed !== null) return renewed;
		}
		if (held === undefined) return askOnce('initial');
		const now = Date.now();
		if (heldExpiresAt !== undefined && heldExpiresAt - now <= marginMs && now >= nextExpiringAskAt) {
			const fallback = held;
			try {
				return await askOnce('expiring');
			} catch {
				nextExpiringAskAt = Date.now() + EXPIRING_RETRY_MS;
				logger.warn(
					'apple-music: the token supplier failed for an expiring token; keeping the held one',
				);
				// Still the best there is; if it has run out, Apple's 401 starts a renewal.
				return held ?? fallback;
			}
		}
		return held;
	}

	async function renewFrom(rejected: string, path: string): Promise<string | null> {
		// Dropped even when no replacement arrives: its `exp` still reads valid, so it would
		// otherwise be handed to the next request again.
		if (held === rejected) {
			held = undefined;
			heldExpiresAt = undefined;
		}
		let fresh: string | null = null;
		try {
			const token = await ask({ reason: 'unauthorized', rejectedToken: rejected });
			if (token !== rejected) fresh = token;
		} catch {
			logger.warn('apple-music: the token supplier failed after a 401');
		}
		if (fresh !== null) hold(fresh);
		report(rejected, path, fresh !== null);
		return fresh;
	}

	function renew(rejected: string, path: string): Promise<string | null> {
		if (!getToken) {
			report(rejected, path, false);
			return Promise.resolve(null);
		}
		// Concurrent 401s for one token share one supplier call.
		if (renewing?.rejected === rejected) return renewing.result;
		// The request was sent with a token that has been replaced since: use the new one.
		if (held !== undefined && held !== rejected) return Promise.resolve(held);
		const flight = { rejected, result: renewFrom(rejected, path) };
		renewing = flight;
		function clear(): void {
			if (renewing === flight) renewing = undefined;
		}
		void flight.result.then(clear, clear);
		return flight.result;
	}

	return { current, renew };
}
