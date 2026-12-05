import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

export function createRateLimiter({ windowMs, limit, ...options }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.' },
    ...options
  });
}

export const apiRateLimiter = createRateLimiter({ windowMs: 60 * 1000, limit: 300 });
export const authRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, limit: 120 });
export const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: req => `${ipKeyGenerator(req.ip || req.socket?.remoteAddress || 'unknown')}:${String(req.body?.login || '').trim().toLowerCase()}`
});
export const refreshRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, limit: 60 });
export const sensitiveAuthRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, limit: 15 });
