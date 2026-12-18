import { ConfigError, TimeoutError, callSafely, withTimeout, type Logger } from '../core/internal';
import { APPLE_MUSIC_PROVIDER } from './errors';
import type { AppleMusicTokenRequest, AppleMusicUnauthorizedEvent } from './options';
import type { SecretScrubber } from './secrets';
import { decodeAppleMusicDeveloperToken } from './token';

/** The least time between two asks for a token that is held (`expiring`, `recheck`), whatever
 *  the first one brought: a failure, or a token that is still inside the margin (a device clock
 *  running fast, a supplier that vends a short lifetime or its stored copy). Without it each of
 *  these asks the supplier, often a network call, on every request. A 401 is not paced: it
 *  starts a renewal at once. */
const HELD_TOKEN_ASK_PACING_MS = 60_000;

type TokenSupplier = (request: AppleMusicTokenRequest) => string | Promise<string>;

interface TokenStateConfig {
	token?: string | undefined;
	getToken?: TokenSupplier | undefined;
	onUnauthorized?: ((event: AppleMusicUnauthorizedEvent) => unknown) | undefined;
	refreshMarginMs: number;
	/** `supplier`: the supplier is asked for a held token whatever its `exp` says. */
	freshness: 'expiry' | 'supplier';
	/** The deadline of one `getToken` call. */
	timeoutMs: number;
	/** Guarded: it neither throws nor leaks a token. */
	logger: Logger;
	/** Told about every token before it is held or handed out. */
	secrets: SecretScrubber;
}

export interface TokenState {
	/** The token for the next request. Asks the supplier only when nothing usable is held or
	 *  the held token nears its `exp`; with `freshness: 'supplier'` it also starts a paced
	 *  `recheck` of a held token, which it does not wait for. May wait for the supplier: call
	 *  it BEFORE taking a request slot. */
	current(): Promise<string>;
	/** What a request that got `token` from `current()` and then waited for its slot is sent
	 *  with, decided without asking: the token held at that moment (the wait may have outlasted
	 *  `token`), else `token` itself. `undefined` while a renewal for `token` is under way:
	 *  sending it would spend a request on a token Apple has just rejected — give the slot back
	 *  and ask `current()` again, which waits for the renewal. */
	tokenToSend(token: string): string | undefined;
	/** After a 401 for `rejected`: a DIFFERENT token to repeat the request with, or `null`
	 *  when there is none (static token, supplier failed, supplier returned the same one). */
	renew(rejected: string, path: string): Promise<string | null>;
}

/** A supplier that resolves with no token is misconfigured, like a missing `token`: a
 *  `ConfigError`, not the `TypeError` of an invalid call argument. Trimmed: a token read from a
 *  file ends in a line break, which is no part of a header value. */
function tokenFrom(value: unknown): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new ConfigError('apple-music: `getToken` must resolve with a non-empty developer token.', {
			provider: APPLE_MUSIC_PROVIDER,
		});
	}
	return value.trim();
}

/** The outcome of one call of the supplier: its answer or its own failure, as a value. The
 *  promise rejects only at the deadline. `async`, so a supplier that throws synchronously
 *  counts as a failure too. */
function supplierOutcome(
	supplier: TokenSupplier,
	request: AppleMusicTokenRequest,
	timeoutMs: number,
): Promise<{ token: unknown } | { error: unknown }> {
	return withTimeout(timeoutMs, async () => {
		try {
			return { token: await supplier(request) };
		} catch (error) {
			return { error };
		}
	});
}

/** The per-client token memo. All state lives in the returned object's closure. */
export function createTokenState(config: TokenStateConfig): TokenState {
	const { getToken, onUnauthorized, logger, timeoutMs, secrets } = config;
	const marginMs = config.refreshMarginMs;
	secrets.remember(config.token);

	let heldToken: string | undefined = getToken ? undefined : config.token?.trim();
	/** `exp` of `heldToken` in epoch ms; `undefined` when the payload does not decode — such a
	 *  token is used until Apple rejects it. */
	let heldExpiresAtMs: number | undefined;
	/** The single flight of an `initial`, `expiring` or `recheck` ask. */
	let asking: Promise<string> | undefined;
	let lastHeldAskAt: number | undefined;
	/** The single flight of a renewal, and the token it is for. */
	let renewing: { rejected: string; result: Promise<string | null> } | undefined;
	let lastReported: string | undefined;

	function hold(token: string): void {
		heldToken = token;
		heldExpiresAtMs = decodeAppleMusicDeveloperToken(token)?.expiresAtMs;
	}

	async function ask(request: AppleMusicTokenRequest): Promise<string> {
		let outcome: { token: unknown } | { error: unknown };
		try {
			outcome = await supplierOutcome(getToken as TokenSupplier, request, timeoutMs);
		} catch {
			// A supplier that never settles would otherwise hold every request of the client.
			throw new TimeoutError(`apple-music: \`getToken\` did not settle within ${timeoutMs} ms`, {
				timeoutMs,
				provider: APPLE_MUSIC_PROVIDER,
			});
		}
		if ('error' in outcome) throw outcome.error;
		const token = tokenFrom(outcome.token);
		// Before anyone can send it: an answer that quotes it must find it known.
		secrets.remember(token);
		return token;
	}

	function askOnce(reason: 'initial' | 'expiring' | 'recheck'): Promise<string> {
		const before = heldToken;
		asking ??= ask({ reason })
			.then((token) => {
				// A 401 dropped or replaced the held token while this ask was out: its answer may
				// be the rejected token, and held it would be sent again.
				if (heldToken !== before) return heldToken ?? token;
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
		// An observer must not be able to fail the request it observes, neither by throwing
		// nor, when it is `async`, by a rejection nobody holds.
		callSafely(
			() => onUnauthorized({ rejectedToken: rejected, path, renewed }),
			() => logger.warn('apple-music: onUnauthorized failed'),
		);
	}

	/** Whether an ask for a held token was started less than the pacing interval ago. A clock
	 *  set back reads as "not paced": the pause never grows beyond the interval. */
	function paced(now: number): boolean {
		if (lastHeldAskAt === undefined) return false;
		const since = now - lastHeldAskAt;
		return since >= 0 && since < HELD_TOKEN_ASK_PACING_MS;
	}

	/** `freshness: 'supplier'` with a held token valid by its own `exp`: the request goes out
	 *  with it now, and the answer is held for the requests after it. Awaited, a supplier that
	 *  is slow or hangs would cost a request with nothing wrong up to `tokenTimeoutMs`; a token
	 *  the source has revoked meanwhile is caught by the 401 lane. */
	function recheck(now: number, held: string): string {
		if (asking === undefined && !paced(now)) {
			lastHeldAskAt = now;
			askOnce('recheck').catch(() => {
				logger.warn('apple-music: the token supplier failed for a held token; keeping the held one');
			});
		}
		return held;
	}

	async function current(): Promise<string> {
		if (!getToken) return heldToken as string;
		if (renewing) {
			// A request that starts during a renewal waits for its outcome instead of asking
			// the supplier a second time.
			const renewed = await renewing.result;
			if (renewed !== null) return renewed;
		}
		if (heldToken === undefined) return askOnce('initial');
		const now = Date.now();
		const expiring = heldExpiresAtMs !== undefined && heldExpiresAtMs - now <= marginMs;
		if (!expiring) return config.freshness === 'supplier' ? recheck(now, heldToken) : heldToken;
		// Inside the refresh margin: an ask in flight is joined, a new one starts only once per
		// pacing interval, and a failed one keeps the held token.
		if (asking === undefined && paced(now)) return heldToken;
		if (asking === undefined) lastHeldAskAt = now;
		const fallback = heldToken;
		try {
			return await askOnce('expiring');
		} catch {
			logger.warn('apple-music: the token supplier failed for an expiring token; keeping the held one');
			// Still the best there is; if it has run out, Apple's 401 starts a renewal.
			return heldToken ?? fallback;
		}
	}

	async function renewFrom(rejected: string, path: string): Promise<string | null> {
		// Dropped even when no replacement arrives: its `exp` still reads valid, so it would
		// otherwise be handed to the next request again.
		if (heldToken === rejected) {
			heldToken = undefined;
			heldExpiresAtMs = undefined;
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
		if (heldToken !== undefined && heldToken !== rejected) return Promise.resolve(heldToken);
		const flight = { rejected, result: renewFrom(rejected, path) };
		renewing = flight;
		function clear(): void {
			if (renewing === flight) renewing = undefined;
		}
		void flight.result.then(clear, clear);
		return flight.result;
	}

	function tokenToSend(token: string): string | undefined {
		if (heldToken !== undefined) return heldToken;
		return renewing !== undefined && renewing.rejected === token ? undefined : token;
	}

	return { current, tokenToSend, renew };
}
