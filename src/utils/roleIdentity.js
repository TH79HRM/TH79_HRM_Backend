import { idVariants } from './legacyId.js';
import { legacyIdentityById } from './legacySeedIdentity.js';
import { escapeRegex } from './normalize.js';

const ELEVATED_ROLE_CODES = new Set([
  'ADMIN', 'CUSTOM_ADMIN', 'SUPER_ADMIN', 'HR', 'HCNS', 'MANAGER', 'ACCOUNTANT', 'VAN_THU'
]);

export function roleLookupFilter(roleIds) {
  const clauses = roleIds.flatMap(roleId => {
    const identity = legacyIdentityById('roles', roleId);
    return [
      { id: { $in: idVariants(roleId) } },
      ...(identity?.role_code
        ? [{ role_code: new RegExp(`^${escapeRegex(identity.role_code)}$`, 'i') }]
        : [])
    ];
  });
  return { $or: clauses };
}

export function isRoleEnabled(role) {
  const enabledValues = [true, 1, '1', 'true', 'active', 'enabled'];
  const isEnabledValue = value => enabledValues.includes(
    typeof value === 'string' ? value.trim().toLowerCase() : value
  );

  return ['is_active', 'status'].every(field =>
    role[field] === undefined || role[field] === null || isEnabledValue(role[field])
  );
}

export function roleLabel(role, roleId) {
  const code = role?.role_code || legacyIdentityById('roles', roleId)?.role_code;
  const name = String(role?.role_name || '').trim();
  if (name && code) return `${name} (${code}, ID ${roleId})`;
  const descriptor = name || code || 'không xác định';
  return `${descriptor} (ID ${roleId})`;
}

export function isAdminLikeRole(role = {}) {
  const code = String(role?.role_code || '').trim().toUpperCase();
  const name = String(role?.role_name || '').trim();
  if (ELEVATED_ROLE_CODES.has(code)) return true;
  return /admin|quản trị|system|custom_admin/i.test(`${code} ${name}`);
}

export function isPrivilegedPermissionCode(code = '') {
  const clean = String(code || '').trim().toLowerCase();
  if (!clean) return false;
  if (clean === '*') return true;
  return !/^(?:self|ess)\./.test(clean);
}

export function hasZeroAdminPermissions(role, { rolePermissions = [], permissions = [] } = {}) {
  if (!role) return false;
  const permCodeById = new Map();
  for (const p of permissions) {
    if (p?.id != null) permCodeById.set(String(Number(p.id)), p.permission_code || '');
  }

  let permIds = [];
  if (Array.isArray(role.permission_ids)) {
    permIds = role.permission_ids.map(Number).filter(Number.isFinite);
  } else {
    const roleVariants = new Set(idVariants(role.id).map(String));
    permIds = rolePermissions
      .filter(rp => roleVariants.has(String(rp?.role_id ?? '').trim()))
      .map(rp => Number(rp.permission_id))
      .filter(Number.isFinite);
  }

  if (permIds.length === 0) return true;
  return permIds.every(pid => {
    const code = permCodeById.get(String(pid));
    if (!code) return false;
    return !isPrivilegedPermissionCode(code);
  });
}

export function resolveDefaultEmployeeRole(roles = [], { rolePermissions = [], permissions = [] } = {}) {
  const candidates = (Array.isArray(roles) ? roles : []).filter(role =>
    role
    && isRoleEnabled(role)
    && !isAdminLikeRole(role)
    && hasZeroAdminPermissions(role, { rolePermissions, permissions })
  );
  if (!candidates.length) return null;

  return candidates.find(r => String(r.role_code || '').trim().toUpperCase() === 'EMPLOYEE')
    || candidates.find(r => /^nhân viên$/i.test(String(r.role_name || '').trim()))
    || null;
}

export function resolveUserRolesFromLinks(user = {}, links = [], roles = []) {
  const userKeys = new Set(
    [
      ...idVariants(user?.id).map(v => String(v).trim()),
      user?._id ? String(user._id).trim() : null
    ].filter(Boolean)
  );
  if (!userKeys.size) return [];

  const roleByKey = new Map();
  for (const r of roles) {
    if (!r) continue;
    for (const v of idVariants(r.id)) roleByKey.set(`id:${String(v).trim()}`, r);
    if (r._id) roleByKey.set(`oid:${String(r._id).trim()}`, r);
    if (r.role_code) roleByKey.set(`code:${String(r.role_code).trim().toUpperCase()}`, r);
  }

  const resolved = [];
  const seen = new Set();
  for (const link of links) {
    const linkUserKey = String(link?.user_id ?? '').trim();
    if (!userKeys.has(linkUserKey)) continue;

    const rawRoleId = link?.role_id;
    const roleStr = String(rawRoleId ?? '').trim();
    const fallbackCode = legacyIdentityById('roles', rawRoleId)?.role_code;
    const role = roleByKey.get(`id:${roleStr}`)
      || (Number.isFinite(Number(roleStr)) ? roleByKey.get(`id:${Number(roleStr)}`) : null)
      || roleByKey.get(`oid:${roleStr}`)
      || roleByKey.get(`code:${roleStr.toUpperCase()}`)
      || (fallbackCode ? roleByKey.get(`code:${String(fallbackCode).trim().toUpperCase()}`) : null)
      || null;

    if (!role) continue;
    const dedupeKey = String(role._id ?? role.id ?? role.role_code);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    resolved.push(role);
  }
  return resolved;
}

export function resolveUserRoleDisplay(user = {}, assignedRoles = []) {
  if (Number(user?.is_super_admin) === 1 || user?.is_super_admin === true) {
    return 'Toàn quyền hệ thống';
  }
  const roleList = Array.isArray(assignedRoles) && assignedRoles.length
    ? assignedRoles
    : (Array.isArray(user?.roles) ? user.roles : []);
  const label = roleList.map(r => r?.role_name || r?.role_code).filter(Boolean).join(', ');
  return label || 'Nhân viên (mặc định)';
}
