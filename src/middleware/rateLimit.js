import rateLimit from 'express-rate-limit';

export function createRateLimiter({ windowMs, limit }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.' }
  });
}

export const apiRateLimiter = createRateLimiter({ windowMs: 60 * 1000, limit: 300 });
export const authRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, limit: 120 });
export const loginRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, limit: 10 });
