import {
	RateLimitError,
	createClock,
	createRateLimiter,
	createThrottle,
	remainingMs,
} from '../core/internal';
import type {
	Countdown,
	QueueDeadline,
	QueueTicket,
	ThrottleOptions,
	ThrottleRefusal,
} from '../core/internal';
import { TICKETMASTER_PROVIDER, TicketmasterQuotaError } from './errors';
import type { TicketmasterRequestPriority } from './model';

export interface TicketmasterLimiterOptions {
	maxPerSecond: number;
	minSpacingMs: number;
	spikeCooldownMs: number;
	unknownCooldownMs: number;
	quotaBlockFallbackMs: number;
	/** The shared pause after a throttle answer (core `createThrottle`). Default: core's. */
	throttle?: ThrottleOptions;
	/** Throttle answers in a row (answers inside one pause count once) after which the
	 *  instance stops sending for the pause in force: every request queued or made meanwhile
	 *  is refused, none re-sent. Default: never. */
	throttleStreak?: number;
}

/** Where ONE request stands in the queue: its lane, the call it belongs to and its bound on
 *  the time spent waiting. */
export interface TicketmasterTurn {
	priority?: TicketmasterRequestPriority;
	ticket?: QueueTicket;
	deadline?: QueueDeadline;
}

/** What declined a request: a 429 of the per-second budget, a 429 the body does not
 *  classify, or a 503 that named its pause in `Retry-After`. */
export type TicketmasterThrottleKind = 'spike' | 'unknown' | 'unavailable';

export interface TicketmasterLimiter {
	/** Resolves when ONE request may be sent. Waiters are served by lane ('high', 'normal',
	 *  'low'; a lane passed over for core's ageing bound gets the next turn), within a lane by
	 *  the call (`ticket`) the limiter saw first, then by arrival. Rejects with
	 *  `TicketmasterQuotaError` while the day budget is known spent, with `refuse(left)` when
	 *  a pause in force is longer than a request may wait, and with the deadline's
	 *  `TimeoutError` when the turn does not come in time. Default lane 'normal'; any other
	 *  value rejects with `TypeError`. */
	acquire(turn?: TicketmasterRequestPriority | TicketmasterTurn, refuse?: ThrottleRefusal): Promise<void>;
	/** Throws `refuse(left)` when the pause in force has more left than a request may wait
	 *  (the throttle's `maxWaitMs`, or `maxWaitMs` here when that is lower): checked BEFORE
	 *  queueing, so a caller is refused at once instead of after the requests ahead of it. */
	admit(refuse: ThrottleRefusal, maxWaitMs?: number): void;
	/** A throttle answer: every lane pauses, for `retryAfterMs` when the server named it (up
	 *  to the throttle's `maxPauseMs`), else for the throttle's growing delay, and at least
	 *  for the cool-down of a 429's `kind`. Returns the pause this answer asked for. */
	throttled(kind: TicketmasterThrottleKind, retryAfterMs?: number): number;
	/** Any answer that is not a throttle answer: the next unnamed pause starts small again. */
	answered(): void;
	/** What is left of the shared pause, in ms; 0 for none. */
	pauseRemainingMs(): number;
	/** Whether the instance refuses every request until the pause in force ends: the throttle
	 *  answers came `throttleStreak` times in a row. */
	refusing(): boolean;
	/** A day-budget 429: rejects everything queued and refuses every call until the reset.
	 *  Returns the error the throttled call itself throws. */
	blockForQuota(resetAt: number | undefined, url: string, code?: string): TicketmasterQuotaError;
	/** Epoch ms calls are refused until, or 0. */
	quotaBlockedUntil: () => number;
	/** Whether `resetAt` (epoch ms) reads as the reset of a day counter: ahead of the clock and
	 *  no further out than a day counter can be. */
	isPlausibleReset(resetAt: number | undefined): resetAt is number;
}

const LANES: Record<TicketmasterRequestPriority, number> = { high: 0, normal: 1, low: 2 };

/** A reset further out than this is not a day counter (assumed: that one resets at a fixed
 *  time of day), so it is not believed. */
const MAX_QUOTA_BLOCK_MS = 25 * 60 * 60 * 1000;

function defaultRefusal(remainingMs: number): RateLimitError {
	return new RateLimitError('ticketmaster: paused after a throttle answer, request not sent', {
		provider: TICKETMASTER_PROVIDER,
		status: 429,
		url: '',
		retryAfterMs: Math.ceil(remainingMs),
	});
}

function laneOf(priority: unknown): number | undefined {
	return typeof priority === 'string' && Object.prototype.hasOwnProperty.call(LANES, priority)
		? LANES[priority as TicketmasterRequestPriority]
		: undefined;
}

/** The module's use of the core rate limiter and the core throttle: three lanes, ONE pause for
 *  every request of the instance after a throttle answer, and the quota block. One per client
 *  instance, in front of real network requests only. */
export function createTicketmasterLimiter(options: TicketmasterLimiterOptions): TicketmasterLimiter {
	const limiter = createRateLimiter({
		maxPerWindow: options.maxPerSecond,
		windowMs: 1000,
		minIntervalMs: options.minSpacingMs,
	});
	// The pause holds EVERY lane: a back-off of the throttled request alone lets every other
	// queued request walk straight into the same rejection, each one counted.
	const throttle = createThrottle(options.throttle, { provider: TICKETMASTER_PROVIDER });
	throttle.govern(limiter);
	/** Epoch ms of the quota block in force, or 0. */
	let quotaUntil = 0;
	const clock = createClock();
	/** Throttle answers in a row, one per pause. */
	let streak = 0;
	/** The pause after a streak, while every request is refused. */
	let verdict: Countdown | undefined;
	/** What the core limiter rejects its waiters with during that pause; `acquire` turns it into
	 *  the caller's refusal. Never reaches a caller. */
	const refused = new RateLimitError('ticketmaster: refused after a run of throttle answers', {
		provider: TICKETMASTER_PROVIDER,
		status: 429,
		url: '',
	});

	function verdictLeft(): number {
		return Math.max(0, remainingMs(verdict, clock.now()));
	}

	function acquire(
		turn: TicketmasterRequestPriority | TicketmasterTurn = 'normal',
		refuse: ThrottleRefusal = defaultRefusal,
	): Promise<void> {
		const place: TicketmasterTurn = typeof turn === 'object' && turn !== null ? turn : { priority: turn };
		// An unknown lane is a caller's mistake: served as 'normal' it would hide the typo that
		// was meant to put a background read behind the user's.
		const lane = laneOf(place.priority ?? 'normal');
		if (lane === undefined) {
			return Promise.reject(
				new TypeError(
					`ticketmaster: \`priority\` must be "high", "normal" or "low", got ${JSON.stringify(place.priority)}.`,
				),
			);
		}
		return throttle
			.turn(limiter, refuse, { priority: lane, ticket: place.ticket, deadline: place.deadline })
			.catch((error: unknown) => {
				throw error === refused ? refuse(Math.max(verdictLeft(), throttle.remainingMs())) : error;
			});
	}

	function admit(refuse: ThrottleRefusal, maxWaitMs?: number): void {
		const refusedMs = verdictLeft();
		if (refusedMs > 0) throw refuse(Math.max(refusedMs, throttle.remainingMs()));
		throttle.admit(refuse);
		const left = throttle.remainingMs();
		if (maxWaitMs !== undefined && left > maxWaitMs) throw refuse(left);
	}

	function throttled(kind: TicketmasterThrottleKind, retryAfterMs?: number): number {
		// An answer to a request sent before the pause began belongs to the same run.
		if (!(throttle.remainingMs() > 0)) streak++;
		const pauseMs = throttle.throttled(retryAfterMs);
		// A 429's own cool-down is the floor of the pause: the per-second window must have
		// passed for every caller of the key, not only for this one.
		if (kind !== 'unavailable') {
			limiter.pause(kind === 'spike' ? options.spikeCooldownMs : options.unknownCooldownMs);
		}
		// The server has refused a request that often in a row: the next ones would be refused
		// as well, each counted. Nothing is sent until the pause ends; the request after it
		// probes, and one more throttle answer refuses again.
		const left = throttle.remainingMs();
		if (options.throttleStreak !== undefined && streak >= options.throttleStreak && left > 0) {
			verdict = { at: clock.now(), ms: left };
			limiter.block(Date.now() + left, refused);
		}
		return pauseMs;
	}

	// The runtime's clock, not the client's injectable `now`: the block is handed to the core
	// limiter, which measures it on the runtime's clocks.
	function isPlausibleReset(resetAt: number | undefined): resetAt is number {
		const now = Date.now();
		return (
			resetAt !== undefined &&
			Number.isFinite(resetAt) &&
			resetAt > now &&
			resetAt - now <= MAX_QUOTA_BLOCK_MS
		);
	}

	function blockForQuota(resetAt: number | undefined, url: string, code?: string): TicketmasterQuotaError {
		const until = isPlausibleReset(resetAt) ? resetAt : Date.now() + options.quotaBlockFallbackMs;
		const error = new TicketmasterQuotaError(
			'ticketmaster: the day quota of this key is spent; no request is sent until it resets',
			{ resetAt: until, url, code },
		);
		limiter.block(until, error);
		quotaUntil = Math.max(quotaUntil, until);
		return error;
	}

	// The core limiter's block may also stand for a long pause of the throttle: only the
	// quota's own end is reported.
	function quotaBlockedUntil(): number {
		if (quotaUntil === 0 || Date.now() >= quotaUntil || limiter.blockedUntil() === 0) return 0;
		return quotaUntil;
	}

	return {
		acquire,
		admit,
		throttled,
		answered: () => {
			streak = 0;
			throttle.answered();
		},
		pauseRemainingMs: () => throttle.remainingMs(),
		refusing: () => verdictLeft() > 0,
		blockForQuota,
		quotaBlockedUntil,
		isPlausibleReset,
	};
}
