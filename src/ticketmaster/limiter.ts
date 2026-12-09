import { createRateLimiter } from '../core/index';
import { TicketmasterQuotaError } from './errors';
import type { TicketmasterRequestPriority } from './model';

export interface TicketmasterLimiterOptions {
	maxPerSecond: number;
	minSpacingMs: number;
	spikeCooldownMs: number;
	unknownCooldownMs: number;
	quotaBlockFallbackMs: number;
}

export interface TicketmasterLimiter {
	/** Resolves when ONE request may be sent; rejects with `TicketmasterQuotaError` while the
	 *  day budget is known spent. Waiters are served by lane ('high', 'normal', 'low'), in
	 *  arrival order within one. Default 'normal'; any other value rejects with `TypeError`. */
	acquire(priority?: TicketmasterRequestPriority): Promise<void>;
	/** A per-second (or unclassified) 429: no lane dispatches for the cooldown. */
	cooldown(kind: 'spike' | 'unknown'): void;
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

/** A reset further out than this is not a day counter (that one resets at a fixed time of
 *  day), so it is not believed. */
const MAX_QUOTA_BLOCK_MS = 25 * 60 * 60 * 1000;

/** The module's use of the core rate limiter: three lanes, the shared pause after a 429
 *  and the quota block. One per client instance, in front of real network requests only. */
export function createTicketmasterLimiter(options: TicketmasterLimiterOptions): TicketmasterLimiter {
	const limiter = createRateLimiter({
		maxPerWindow: options.maxPerSecond,
		windowMs: 1000,
		minSpacingMs: options.minSpacingMs,
	});

	function acquire(priority: TicketmasterRequestPriority = 'normal'): Promise<void> {
		// An unknown lane is a caller's mistake: served as 'normal' it would hide the typo that
		// was meant to put a background read behind the user's.
		const lane = Object.prototype.hasOwnProperty.call(LANES, priority) ? LANES[priority] : undefined;
		if (lane === undefined) {
			return Promise.reject(
				new TypeError(
					`ticketmaster: \`priority\` must be "high", "normal" or "low", got ${JSON.stringify(priority)}.`,
				),
			);
		}
		return limiter.acquire(lane);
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

	// The pause holds EVERY lane: a retry that backs off only the throttled call lets every
	// other queued call walk straight into the same rejection, each one counted.
	function cooldown(kind: 'spike' | 'unknown'): void {
		limiter.pause(kind === 'spike' ? options.spikeCooldownMs : options.unknownCooldownMs);
	}

	function blockForQuota(resetAt: number | undefined, url: string, code?: string): TicketmasterQuotaError {
		const until = isPlausibleReset(resetAt) ? resetAt : Date.now() + options.quotaBlockFallbackMs;
		const error = new TicketmasterQuotaError(
			'ticketmaster: the day quota of this key is spent; no request is sent until it resets',
			{ resetAt: until, url, code },
		);
		limiter.block(until, error);
		return error;
	}

	return {
		acquire,
		cooldown,
		blockForQuota,
		quotaBlockedUntil: () => limiter.blockedUntil(),
		isPlausibleReset,
	};
}
