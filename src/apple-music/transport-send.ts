import {
	redactUrl,
	requestJson,
	type FetchLike,
	type JsonResponse,
	type Logger,
	type Semaphore,
	type StallBreaker,
	type Throttle,
	type ThrottleRefusal,
} from '../core/internal';
import type { ResolvedRetry } from './defaults';
import { APPLE_MUSIC_PROVIDER, AppleMusicRateLimitError } from './errors';
import type { SecretScrubber } from './secrets';
import type { TokenState } from './token-state';
import { isThrottleAnswer, retryAfterOf, retryDelayFor } from './transport-answers';
import type { AttemptPlace } from './transport-queue';
import type { Target } from './transport-types';

// The wire: one attempt in its slot behind the client's pause and stall breaker, the token it
// goes out with, and what follows an answer that is not ok.

/** An answer received, and the token the request that got it was sent with. */
export interface Sent {
	response: JsonResponse;
	token: string;
}

/** What to do after an answer that is not ok. */
export type Verdict =
	{ kind: 'renew' } | { kind: 'repeat' } | { kind: 'back-off'; delayMs: number } | { kind: 'fail' };

export interface SenderConfig {
	fetch: FetchLike;
	logger: Logger;
	semaphore: Semaphore;
	tokens: TokenState;
	secrets: SecretScrubber;
	timeoutMs: number;
	retry: ResolvedRetry;
	/** The one pause of the client after a throttle answer (429, 503); its `maxWaitMs` is
	 *  `retry.maxDelayMs`. */
	throttle: Throttle;
	/** Opens after consecutive requests that timed out or lost their connection. */
	breaker: StallBreaker;
}

export interface Sender {
	/** The refusal of a request the throttle keeps back for longer than `retry.maxDelayMs`: no
	 *  request is sent, and the error says when one may be. */
	refuser(target: Target): ThrottleRefusal;
	/**
	 * The attempt once it holds its slot. What happened while it queued decides before it goes
	 * out: a stalled host, a pause that began meanwhile (waited out here, or refused), a token
	 * replaced or being renewed. `null`: being renewed right now — the slot goes back at once
	 * and the wait for the new token happens outside it. The answer is classified here, still
	 * in the slot: a pause is in force before the slot is handed on, so the request that gets
	 * it next waits instead of going out inside it.
	 */
	sendInSlot(
		target: Target,
		token: string,
		refuse: ThrottleRefusal,
		place: AttemptPlace,
	): Promise<Sent | null>;
	/** What follows an answer that is not ok, for attempt number `attempt` (0 first). */
	verdict(status: number, attempt: number, renewed: boolean, retryAfterMs: number | undefined): Verdict;
	/** The wait before a repeat, logged: a back-off's own delay, or what is left of the pause a
	 *  throttle answer's repeat waits out in the queue. */
	repeatDelay(target: Target, status: number, attempt: number, next: Verdict): number;
}

export function createSender(config: SenderConfig): Sender {
	const { fetch, logger, semaphore, tokens, secrets, retry, throttle, breaker } = config;
	const retryStatuses = new Set(retry.retryStatuses);
	/** The status of the throttle answer that started the pause in force: what a request the
	 *  pause refuses reports, as no answer of its own exists. */
	let pausedBy = 429;

	function refuser(target: Target): ThrottleRefusal {
		return (remainingMs) =>
			new AppleMusicRateLimitError(
				`apple-music: not sent, every request is paused after HTTP ${pausedBy} on ${redactUrl(target.path)}`,
				{
					status: pausedBy,
					url: target.url,
					path: target.path,
					storefront: target.storefront,
					retryAfterMs: Math.ceil(remainingMs),
				},
			);
	}

	/** A throttle answer pauses every request of the client: those queued wait it out, or are
	 *  refused when it is longer than a request waits (`retry.maxDelayMs`). */
	function noteThrottle(target: Target, status: number, retryAfterMs: number | undefined): void {
		const before = throttle.remainingMs();
		const pauseMs = throttle.throttled(retryAfterMs);
		const left = throttle.remainingMs();
		if (left <= 0) return;
		if (before <= 0) pausedBy = status;
		// No slot is handed out during a pause the queue may sit out: the waiters keep their
		// order and none of them is sent inside it. For a longer one they get their slots and
		// are refused there, at once.
		if (left <= retry.maxDelayMs) semaphore.pause(left);
		if (before <= 0) {
			logger.warn('apple-music: throttled, every request of the client paused', {
				status,
				path: redactUrl(target.path),
				pauseMs,
			});
		}
	}

	async function sendInSlot(
		target: Target,
		token: string,
		refuse: ThrottleRefusal,
		place: AttemptPlace,
	): Promise<Sent | null> {
		breaker.check();
		await throttle.wait(refuse, place);
		breaker.check();
		// The wait for the slot may have outlasted the token: the one held by then wins.
		const toSend = tokens.tokenToSend(token);
		if (toSend === undefined) return null;
		const response = await breaker.observe(() =>
			requestJson(fetch, {
				provider: APPLE_MUSIC_PROVIDER,
				url: target.url,
				headers: { Authorization: `Bearer ${toSend}` },
				timeoutMs: config.timeoutMs,
				// A fetch implementation may quote the request headers in what it throws, and a
				// body that is not JSON may quote them back. Every token of this client, not only
				// the one sent: a late failure may name an earlier one.
				secrets: secrets.list(),
			}),
		);
		if (!response.ok && isThrottleAnswer(response.status)) {
			noteThrottle(target, response.status, retryAfterOf(response));
		} else {
			throttle.answered();
		}
		return { response, token: toSend };
	}

	function verdict(
		status: number,
		attempt: number,
		renewed: boolean,
		retryAfterMs: number | undefined,
	): Verdict {
		// Expired or revoked: a pause cannot fix it. One renewal, outside the retry budget.
		if (status === 401) return renewed ? { kind: 'fail' } : { kind: 'renew' };
		if (!retryStatuses.has(status) || attempt + 1 >= retry.attempts) return { kind: 'fail' };
		if (isThrottleAnswer(status)) {
			// The repeat waits out the client's pause with everyone else, unless that is longer
			// than a request waits: then it is one more request the server has said it will
			// refuse, and the failure surfaces with its `retryAfterMs` instead.
			return throttle.remainingMs() <= retry.maxDelayMs ? { kind: 'repeat' } : { kind: 'fail' };
		}
		// Told to stay away for longer than this client is willing to wait: the failure
		// surfaces with its `retryAfterMs`.
		const delayMs = retryDelayFor(attempt, retryAfterMs, retry);
		return delayMs === undefined ? { kind: 'fail' } : { kind: 'back-off', delayMs };
	}

	function repeatDelay(target: Target, status: number, attempt: number, next: Verdict): number {
		const delayMs = next.kind === 'back-off' ? next.delayMs : throttle.remainingMs();
		logger.debug('apple-music: retrying', { status, path: redactUrl(target.path), attempt, delayMs });
		return delayMs;
	}

	return { refuser, sendInSlot, verdict, repeatDelay };
}
