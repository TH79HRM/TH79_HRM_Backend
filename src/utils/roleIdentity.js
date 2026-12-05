import { idVariants } from './legacyId.js';
import { legacyIdentityById } from './legacySeedIdentity.js';
import { escapeRegex } from './normalize.js';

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
