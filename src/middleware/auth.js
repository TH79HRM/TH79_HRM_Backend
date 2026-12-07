import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { permissionSnapshot, hasPermission } from '../services/permissionService.js';
import { isPayslipReadOnlyRoute, resolveUserAccessState } from '../utils/userAccountHelpers.js';

export function createRequireAuth({
  permissionSnapshotFn = permissionSnapshot,
  resolveUserAccessStateFn = resolveUserAccessState,
  jwtSecret = env.jwtSecret
} = {}) {
  return async function requireAuth(req, res, next) {
    try {
      const token = req.cookies?.th79_token || (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
      if (!token) return res.status(401).json({ message: 'Vui lòng đăng nhập.' });

      const payload = jwt.verify(token, jwtSecret);
      if (payload?.type !== 'access') {
        return res.status(401).json({ message: 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ.' });
      }
      const snapshot = await permissionSnapshotFn(payload.uid);
      const authVersion = Number(snapshot?.user?.auth_version || 0);
      if (!snapshot?.user || Number(payload.authVersion || 0) !== authVersion) {
        return res.status(401).json({ message: 'Tài khoản không còn hoạt động hoặc dữ liệu tài khoản chưa hoàn chỉnh.' });
      }

      const access = await resolveUserAccessStateFn(snapshot.user, {
        isPayslipGetRoute: isPayslipReadOnlyRoute(req)
      });
      if (!access.allowed) {
        return res.status(401).json({ message: 'Tài khoản không còn hoạt động hoặc dữ liệu tài khoản chưa hoàn chỉnh.' });
      }

      req.auth = access.payslipOnly
        ? { ...snapshot, roles: [], permissions: [], isSuperAdmin: false, payslipOnly: true }
        : snapshot;
      next();
    } catch (error) {
      return res.status(401).json({ message: 'Phiên đăng nhập đã hết hạn hoặc không hợp lệ.' });
    }
  };
}

export const requireAuth = createRequireAuth();

export const can = permission => (req, res, next) => hasPermission(req.auth, permission)
  ? next()
  : res.status(403).json({ message: 'Bạn không có quyền thực hiện thao tác này.' });

export const anyPermission = (...permissions) => (req, res, next) => permissions.some(p => hasPermission(req.auth, p))
  ? next()
  : res.status(403).json({ message: 'Bạn không có quyền truy cập.' });
