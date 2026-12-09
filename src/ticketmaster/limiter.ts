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
	 *  day budget is known spent. Foreground waiters are served before background ones. */
	acquire(priority?: TicketmasterRequestPriority): Promise<void>;
	/** A per-second (or unclassified) 429: no lane dispatches for the cooldown. */
	cooldown(kind: 'spike' | 'unknown'): void;
	/** A day-budget 429: rejects everything queued and refuses every call until the reset.
	 *  Returns the error the throttled call itself throws. */
	blockForQuota(resetAt: number | undefined, url: string, code?: string): TicketmasterQuotaError;
	/** Epoch ms calls are refused until, or 0. */
	quotaBlockedUntil: () => number;
}

/** A reset further out than this is not a day counter (that one resets at a fixed time of
 *  day), so it is not believed. */
const MAX_QUOTA_BLOCK_MS = 25 * 60 * 60 * 1000;

/** The module's use of the core rate limiter: two priorities, the shared pause after a 429
 *  and the quota block. One per client instance, in front of real network requests only. */
export function createTicketmasterLimiter(options: TicketmasterLimiterOptions): TicketmasterLimiter {
	const limiter = createRateLimiter({
		maxPerWindow: options.maxPerSecond,
		windowMs: 1000,
		minSpacingMs: options.minSpacingMs,
	});

	function acquire(priority: TicketmasterRequestPriority = 'foreground'): Promise<void> {
		return limiter.acquire(priority === 'background' ? 1 : 0);
	}

	// The pause holds EVERY lane: a retry that backs off only the throttled call lets every
	// other queued call walk straight into the same rejection, each one counted.
	function cooldown(kind: 'spike' | 'unknown'): void {
		limiter.pause(kind === 'spike' ? options.spikeCooldownMs : options.unknownCooldownMs);
	}

	function blockForQuota(resetAt: number | undefined, url: string, code?: string): TicketmasterQuotaError {
		const now = Date.now();
		const usable =
			resetAt !== undefined &&
			Number.isFinite(resetAt) &&
			resetAt > now &&
			resetAt - now <= MAX_QUOTA_BLOCK_MS;
		const until = usable ? resetAt : now + options.quotaBlockFallbackMs;
		const error = new TicketmasterQuotaError(until, url, code);
		limiter.block(until, error);
		return error;
	}

	return { acquire, cooldown, blockForQuota, quotaBlockedUntil: () => limiter.blockedUntil() };
}
