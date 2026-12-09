import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Users } from '../models/raw.js';
import { env } from '../config/env.js';
import { permissionSnapshot } from '../services/permissionService.js';
import { audit } from '../services/auditService.js';
import { requireAuth } from '../middleware/auth.js';
import { refreshRateLimiter, sensitiveAuthRateLimiter } from '../middleware/rateLimit.js';
import { idVariants } from '../utils/legacyId.js';
import { resolveUserAccessState } from '../utils/userAccountHelpers.js';

const ACCESS_COOKIE_MAX_AGE = 15 * 60 * 1000;
const REFRESH_COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

function cookieBaseOptions() {
  return {
    httpOnly: true,
    sameSite: env.cookieSameSite,
    secure: env.cookieSecure,
    domain: env.cookieDomain
  };
}

function authSubject(user) {
  return user?._id ? String(user._id) : (user?.id !== undefined ? String(user.id) : null);
}

function safeAuth(auth) {
  if (!auth?.user) return null;
  const { password_hash, password, passwordHash, auth_version, ...user } = auth.user;
  return {
    ...user,
    _id: user?._id ? String(user._id) : user?._id,
    roles: auth.roles || [],
    permissions: auth.permissions || [],
    isSuperAdmin: Boolean(auth.isSuperAdmin),
    legacyIdMissing: Boolean(auth.legacyIdMissing),
    payslipOnly: Boolean(auth.payslipOnly)
  };
}

async function passwordMatches(user, password) {
  const rawHash = user?.password_hash || user?.password || user?.passwordHash;
  if (!rawHash) return false;
  const hash = String(rawHash).trim();
  if (hash === password) return true;

  const formattedHash = /^\$2[axy]\$/.test(hash) ? `$2b$${hash.slice(4)}` : hash;
  if (!/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(formattedHash)) return false;
  return bcrypt.compare(password, formattedHash);
}
function issueAuthCookies(res, uid, authVersion, jwtSecret = env.jwtSecret) {
  const base = cookieBaseOptions();
  const accessToken = jwt.sign({ uid, authVersion, type: 'access' }, jwtSecret, { expiresIn: env.accessTokenExpiresIn });
  const refreshToken = jwt.sign({ uid, authVersion, type: 'refresh' }, jwtSecret, { expiresIn: env.refreshTokenExpiresIn });
  res.cookie('th79_token', accessToken, { ...base, maxAge: ACCESS_COOKIE_MAX_AGE });
  res.cookie('th79_refresh', refreshToken, { ...base, maxAge: REFRESH_COOKIE_MAX_AGE });
}

function clearAuthCookies(res) {
  const base = cookieBaseOptions();
  res.clearCookie('th79_token', base);
  res.clearCookie('th79_refresh', base);
}

function extractAccessToken(req) {
  return req.cookies?.th79_token || (
    req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null
  );
}

function verifyTokenIgnoringExpiration(token, expectedType, jwtSecret = env.jwtSecret) {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, jwtSecret, { ignoreExpiration: true });
    if (payload?.type !== expectedType || !payload?.uid) return null;
    return payload;
  } catch {
    return null;
  }
}

export function createAuthRouter({
  UsersModel = Users,
  permissionSnapshotFn = permissionSnapshot,
  auditFn = audit,
  resolveUserAccessStateFn = resolveUserAccessState,
  requireAuthMiddleware = requireAuth,
  refreshLimiter = refreshRateLimiter,
  sensitiveLimiter = sensitiveAuthRateLimiter,
  jwtSecret = env.jwtSecret
} = {}) {
  const router = Router();

  async function verifyActiveSession(token, expectedType) {
    if (!token) return null;
    try {
      const payload = jwt.verify(token, jwtSecret);
      if (payload?.type !== expectedType || !payload?.uid) return null;
      const snapshot = await permissionSnapshotFn(payload.uid);
      const authVersion = Number(snapshot?.user?.auth_version || 0);
      if (!snapshot?.user || Number(payload.authVersion || 0) !== authVersion) return null;
      const access = await resolveUserAccessStateFn(snapshot.user, { isPayslipGetRoute: 'session' });
      if (!access.allowed) return null;
      return access.payslipOnly
        ? { ...snapshot, roles: [], permissions: [], isSuperAdmin: false, payslipOnly: true }
        : snapshot;
    } catch {
      return null;
    }
  }

  router.post('/login', async (req, res, next) => {
    try {
      const login = String(req.body?.login || '').trim();
      const password = String(req.body?.password || '').trim();
      if (!login || !password) return res.status(400).json({ message: 'Vui lòng nhập tài khoản và mật khẩu.' });

      const loginRegex = new RegExp(`^${login.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}$`, 'i');
      const user = await UsersModel.findOne({
        $or: [
          { username: loginRegex },
          { email: loginRegex },
          { username: login }
        ]
      }).lean();

      const validPassword = user ? await passwordMatches(user, password) : false;
      const access = validPassword
        ? await resolveUserAccessStateFn(user, { isPayslipGetRoute: 'session' })
        : { allowed: false, payslipOnly: false };

      if (!validPassword || !access.allowed) {
        req.auth = null;
        await auditFn(req, { module: 'auth', action: 'login_failed', description: 'Đăng nhập thất bại', newValues: { login } });
        return res.status(401).json({ message: 'Tài khoản hoặc mật khẩu không đúng.' });
      }

      const rawPassword = user.password_hash || user.password || user.passwordHash;
      if (String(rawPassword).trim() === password && user._id) {
        await UsersModel.updateOne(
          { _id: user._id },
          { $set: { password_hash: await bcrypt.hash(password, 10) }, $unset: { password: 1, passwordHash: 1 } }
        );
      }

      // Update by legacy ID when present, otherwise by Mongo _id. This avoids an
      // empty legacy-id filter on databases created by the earliest converter.
      if (user.id !== null && user.id !== undefined && user.id !== '') {
        await UsersModel.updateOne({ id: { $in: idVariants(user.id) } }, { $set: { last_login_at: new Date(), updated_at: new Date() } });
      } else {
        await UsersModel.updateOne({ _id: user._id }, { $set: { last_login_at: new Date(), updated_at: new Date() } });
      }

      const rawSnapshot = await permissionSnapshotFn(user);
      if (!rawSnapshot?.user) {
        return res.status(500).json({ message: 'Không thể tạo phiên đăng nhập. Hãy chạy kiểm tra dữ liệu tài khoản.' });
      }
      const snapshot = access.payslipOnly
        ? { ...rawSnapshot, roles: [], permissions: [], isSuperAdmin: false, payslipOnly: true }
        : rawSnapshot;

      const uid = authSubject(user);
      if (!uid) return res.status(500).json({ message: 'Tài khoản thiếu định danh đăng nhập.' });

      issueAuthCookies(res, uid, Number(user.auth_version || 0), jwtSecret);

      req.auth = snapshot;
      await auditFn(req, {
        module: 'auth', action: 'login', recordType: 'user', recordId: user.id ?? null,
        description: 'Đăng nhập hệ thống thành công'
      });

      return res.json({ user: safeAuth(snapshot) });
    } catch (error) { next(error); }
  });

  router.post('/refresh', refreshLimiter, async (req, res) => {
    const refreshToken = req.cookies?.th79_refresh;
    const snapshot = await verifyActiveSession(refreshToken, 'refresh');
    const uid = authSubject(snapshot?.user);
    if (!snapshot || !uid) {
      clearAuthCookies(res);
      return res.status(401).json({ message: 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ.' });
    }
    issueAuthCookies(res, uid, Number(snapshot.user.auth_version || 0), jwtSecret);
    return res.json({ ok: true, user: safeAuth(snapshot) });
  });

  router.post('/logout', async (req, res) => {
    const payload = verifyTokenIgnoringExpiration(extractAccessToken(req), 'access', jwtSecret)
      || verifyTokenIgnoringExpiration(req.cookies?.th79_refresh, 'refresh', jwtSecret);
    if (payload?.uid) {
      try {
        const snapshot = await permissionSnapshotFn(payload.uid);
        if (snapshot?.user?._id && Number(payload.authVersion || 0) === Number(snapshot.user.auth_version || 0)) {
          await UsersModel.updateOne({ _id: snapshot.user._id }, { $inc: { auth_version: 1 }, $set: { updated_at: new Date() } });
          req.auth = snapshot;
          await auditFn(req, {
            module: 'auth', action: 'logout', recordType: 'user', recordId: snapshot.user.id ?? null,
            description: 'Đăng xuất khỏi hệ thống'
          });
        }
      } catch {}
    }
    clearAuthCookies(res);
    return res.json({ ok: true });
  });


  // Public bootstrap endpoint for the React app.
  // Unlike /me, an anonymous browser receives HTTP 200 instead of 401. This
  // prevents a harmless pre-login session check from appearing as a console
  // error while still keeping every protected API behind requireAuth.
  router.get('/session', async (req, res) => {
    const accessSnapshot = await verifyActiveSession(extractAccessToken(req), 'access');
    if (accessSnapshot) {
      return res.json({ authenticated: true, user: safeAuth(accessSnapshot) });
    }

    const refreshSnapshot = await verifyActiveSession(req.cookies?.th79_refresh, 'refresh');
    const uid = authSubject(refreshSnapshot?.user);
    if (refreshSnapshot && uid) {
      issueAuthCookies(res, uid, Number(refreshSnapshot.user.auth_version || 0), jwtSecret);
      return res.json({ authenticated: true, user: safeAuth(refreshSnapshot) });
    }

    clearAuthCookies(res);
    return res.json({ authenticated: false, user: null });
  });

  router.get('/me', requireAuthMiddleware, (req, res) => res.json({ user: safeAuth(req.auth) }));

  router.post('/change-password', sensitiveLimiter, requireAuthMiddleware, async (req, res, next) => {
    try {
      const currentPassword = String(req.body?.current_password || '').trim();
      const newPassword = String(req.body?.new_password || '').trim();
      if (!currentPassword || newPassword.length < 8 || newPassword.length > 72) {
        return res.status(400).json({ message: 'Mật khẩu mới phải có từ 8 đến 72 ký tự.' });
      }

      const user = req.auth.user;
      if (!(await passwordMatches(user, currentPassword))) {
        return res.status(400).json({ message: 'Mật khẩu hiện tại không đúng.' });
      }
      if (currentPassword === newPassword) {
        return res.status(400).json({ message: 'Mật khẩu mới phải khác mật khẩu hiện tại.' });
      }

      const authVersion = Number(user.auth_version || 0) + 1;
      const updatedUser = {
        ...user,
        password_hash: await bcrypt.hash(newPassword, 10),
        must_change_password: false,
        auth_version: authVersion,
        updated_at: new Date()
      };
      await UsersModel.updateOne(
        { _id: user._id },
        {
          $set: {
            password_hash: updatedUser.password_hash,
            must_change_password: false,
            auth_version: authVersion,
            password_changed_at: updatedUser.updated_at,
            updated_at: updatedUser.updated_at
          },
          $unset: { password: 1, passwordHash: 1 }
        }
      );

      issueAuthCookies(res, authSubject(user), authVersion, jwtSecret);
      req.auth = { ...req.auth, user: updatedUser };
      await auditFn(req, {
        module: 'auth', action: 'password_change', recordType: 'user', recordId: user.id ?? null,
        description: 'Người dùng tự đổi mật khẩu'
      });
      return res.json({ user: safeAuth(req.auth) });
    } catch (error) { next(error); }
  });


  router.post('/logout-others', sensitiveLimiter, requireAuthMiddleware, async (req, res, next) => {
    try {
      const user = req.auth.user;
      const uid = authSubject(user);
      if (!uid) {
        return res.status(400).json({ message: 'Không thể xác định phiên đăng nhập hiện tại.' });
      }

      const filter = user._id
        ? { _id: user._id }
        : { id: { $in: idVariants(user.id) } };
      const now = new Date();
      const updatedDoc = await UsersModel.findOneAndUpdate(
        filter,
        { $inc: { auth_version: 1 }, $set: { updated_at: now } },
        { new: true }
      ).lean();

      const nextVersion = Number(updatedDoc?.auth_version ?? (Number(user.auth_version || 0) + 1));
      issueAuthCookies(res, uid, nextVersion, jwtSecret);
      req.auth = { ...req.auth, user: { ...user, auth_version: nextVersion, updated_at: now } };

      await auditFn(req, {
        module: 'auth',
        action: 'logout_others',
        recordType: 'user',
        recordId: user.id ?? null,
        description: 'Đăng xuất tất cả thiết bị khác'
      });

      return res.json({
        ok: true,
        message: 'Đã đăng xuất tất cả thiết bị khác. Phiên hiện tại vẫn đang hoạt động.'
      });
    } catch (error) { next(error); }
  });

  return router;
}

export default createAuthRouter();
