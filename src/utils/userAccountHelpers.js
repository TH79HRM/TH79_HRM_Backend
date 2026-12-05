import { randomBytes } from 'crypto';

const PASSWORD_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789@#';

/**
 * Generate a readable, cryptographically random initial password (12 chars, guaranteed mixed classes).
 */
export function generateInitialPassword(length = 12) {
  const targetLen = Math.max(8, Math.min(72, Number(length) || 12));
  const bytes = randomBytes(targetLen + 4);
  const chars = [];
  for (let i = 0; i < targetLen; i++) {
    chars.push(PASSWORD_CHARSET[bytes[i] % PASSWORD_CHARSET.length]);
  }
  // Ensure at least 1 uppercase, 1 lowercase, and 1 digit
  chars[0] = 'ABCDEFGHJKLMNPQRSTUVWXYZ'[bytes[targetLen] % 24];
  chars[1] = 'abcdefghijkmnpqrstuvwxyz'[bytes[targetLen + 1] % 24];
  chars[2] = '23456789'[bytes[targetLen + 2] % 8];
  return chars.join('');
}

export function resolveAccountTypeLabel(user = {}, roles = []) {
  if (Number(user?.is_super_admin) === 1 || user?.is_super_admin === true) {
    return 'Super Admin';
  }
  const roleList = Array.isArray(roles) && roles.length ? roles : (Array.isArray(user?.roles) ? user.roles : []);
  const isAdminRole = roleList.some(r =>
    /admin|quản trị|system/i.test(`${r?.role_code || ''} ${r?.role_name || ''}`)
  );
  return isAdminRole ? 'Admin' : 'Nhân viên';
}
