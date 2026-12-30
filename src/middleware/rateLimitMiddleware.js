/**
 * Lightweight, zero-dependency sliding-window rate limiter middleware.
 * Protects authentication and resource-intensive endpoints (e.g., PDF uploads)
 * against brute-force attacks, spam signups, and quota exhaustion.
 */

const stores = new Map();

/**
 * Extract the real client IP address, accounting for reverse proxies (e.g. Vercel, Nginx).
 */
export function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Create a sliding-window rate limiter middleware.
 *
 * @param {Object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.max - Maximum allowed requests within windowMs
 * @param {string} [options.message] - Error message returned on HTTP 429
 * @param {string} [options.keyPrefix] - Namespace prefix to isolate limiter buckets
 * @param {(req: import('express').Request) => string} [options.keyGenerator] - Custom key generator
 */
export function createRateLimiter({
  windowMs,
  max,
  message = 'Too many requests, please try again later.',
  keyPrefix = 'default',
  keyGenerator = (req) => getClientIp(req),
}) {
  const store = new Map();
  stores.set(keyPrefix, { store, windowMs });

  return (req, res, next) => {
    const now = Date.now();
    const windowStart = now - windowMs;
    const rawKey = keyGenerator(req);
    const key = `${keyPrefix}:${rawKey}`;

    const existing = store.get(key) || [];
    const recentTimestamps = existing.filter((ts) => ts > windowStart);

    if (recentTimestamps.length >= max) {
      const oldestInWindow = recentTimestamps[0];
      const retryAfterMs = Math.max(1000, oldestInWindow + windowMs - now);
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-RateLimit-Reset', String(Math.ceil((oldestInWindow + windowMs) / 1000)));
      res.setHeader('Retry-After', String(retryAfterSeconds));

      return res.status(429).json({
        success: false,
        error: message,
        retryAfterSeconds,
      });
    }

    recentTimestamps.push(now);
    store.set(key, recentTimestamps);

    const remaining = Math.max(0, max - recentTimestamps.length);
    const resetTimestamp = Math.ceil((recentTimestamps[0] + windowMs) / 1000);

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetTimestamp));

    next();
  };
}

// Periodically prune expired entries to prevent unbounded memory growth
// (skipped at module top level in Cloudflare Workers, which disallows global-scope timers)
const isCloudflareWorker =
  (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') ||
  Boolean(process.env.CF_WORKERS);

if (!isCloudflareWorker && !process.env.VERCEL) {
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const { store, windowMs } of stores.values()) {
      const cutoff = now - windowMs;
      for (const [key, timestamps] of store.entries()) {
        const active = timestamps.filter((ts) => ts > cutoff);
        if (active.length === 0) {
          store.delete(key);
        } else {
          store.set(key, active);
        }
      }
    }
  }, 5 * 60 * 1000);

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }
}

// Pre-configured rate limiters (20 requests per minute)
export const loginRateLimiter = createRateLimiter({
  keyPrefix: 'auth_login',
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  message: 'Too many login attempts. Please wait a minute before trying again.',
});

export const signupRateLimiter = createRateLimiter({
  keyPrefix: 'auth_signup',
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  message: 'Too many signup attempts from this IP. Please try again in a minute.',
});

export const passwordChangeRateLimiter = createRateLimiter({
  keyPrefix: 'auth_password_change',
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  keyGenerator: (req) => req.user?.id || getClientIp(req),
  message: 'Too many password change attempts. Please try again in a minute.',
});

export const pdfUploadRateLimiter = createRateLimiter({
  keyPrefix: 'pdf_upload',
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  keyGenerator: (req) => req.user?.id || getClientIp(req),
  message: 'PDF upload rate limit reached (max 20 uploads per minute). Please wait before uploading more files.',
});

export const refreshRateLimiter = createRateLimiter({
  keyPrefix: 'auth_refresh',
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  message: 'Too many token refresh attempts. Please wait a minute.',
});
