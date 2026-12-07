import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasZeroAdminPermissions,
  isAdminLikeRole,
  isPrivilegedPermissionCode,
  resolveDefaultEmployeeRole,
  resolveUserRoleDisplay,
  resolveUserRolesFromLinks
} from '../src/utils/roleIdentity.js';

const SAMPLE_PERMISSIONS = [
  { id: 1, permission_code: 'employee.view' },
  { id: 11, permission_code: 'payroll.view' },
  { id: 15, permission_code: 'system.manage' },
  { id: 27, permission_code: 'user.view' },
  { id: 28, permission_code: 'user.manage' },
  { id: 30, permission_code: 'role.manage' }
];

test('resolveDefaultEmployeeRole selects EMPLOYEE with zero admin permissions and never pre-selects CUSTOM_ADMIN', () => {
  const rolesWithCustomAdminFirst = [
    { id: 9, role_code: 'CUSTOM_ADMIN', role_name: 'Quản trị tùy chỉnh', status: 'active', permission_ids: [1, 27, 28] },
    { id: 1, role_code: 'ADMIN', role_name: 'Quản trị hệ thống', status: 'active', permission_ids: [15] },
    { id: 2, role_code: 'HR', role_name: 'Nhân sự', status: 'active', permission_ids: [1] },
    { id: 4, role_code: 'EMPLOYEE', role_name: 'Nhân viên', status: 'active', permission_ids: [] }
  ];

  const picked = resolveDefaultEmployeeRole(rolesWithCustomAdminFirst, { permissions: SAMPLE_PERMISSIONS });
  assert.equal(picked?.role_code, 'EMPLOYEE');
  assert.equal(picked?.id, 4);
  assert.equal(hasZeroAdminPermissions(picked, { permissions: SAMPLE_PERMISSIONS }), true);

  // If EMPLOYEE is missing and only CUSTOM_ADMIN / ADMIN exist, returns null (never CUSTOM_ADMIN)
  const adminOnly = rolesWithCustomAdminFirst.filter(r => r.role_code !== 'EMPLOYEE');
  assert.equal(resolveDefaultEmployeeRole(adminOnly, { permissions: SAMPLE_PERMISSIONS }), null);
});

test('standard employee role enforces zero admin permissions (rejects any role carrying admin permissions)', () => {
  assert.equal(isAdminLikeRole({ role_code: 'CUSTOM_ADMIN', role_name: 'Custom Admin' }), true);
  assert.equal(isAdminLikeRole({ role_code: 'EMPLOYEE', role_name: 'Nhân viên' }), false);

  assert.equal(isPrivilegedPermissionCode('system.manage'), true);
  assert.equal(isPrivilegedPermissionCode('user.manage'), true);
  assert.equal(isPrivilegedPermissionCode('payroll.view'), true);
  assert.equal(isPrivilegedPermissionCode('*'), true);

  // Even if a role has code EMPLOYEE, if someone attached user.manage via role_permissions, reject it as default
  const taintedEmployeeRole = { id: 4, role_code: 'EMPLOYEE', role_name: 'Nhân viên', status: 'active' };
  const rolePermissions = [{ role_id: 4, permission_id: 28 }];
  assert.equal(
    hasZeroAdminPermissions(taintedEmployeeRole, { rolePermissions, permissions: SAMPLE_PERMISSIONS }),
    false
  );
  assert.equal(
    resolveDefaultEmployeeRole([taintedEmployeeRole], { rolePermissions, permissions: SAMPLE_PERMISSIONS }),
    null
  );

  // Clean EMPLOYEE role has zero admin permissions
  assert.equal(
    hasZeroAdminPermissions(taintedEmployeeRole, { rolePermissions: [], permissions: SAMPLE_PERMISSIONS }),
    true
  );
});

test('resolveUserRolesFromLinks handles legacy string/numeric IDs, _id links, and role_code recovery', () => {
  const roles = [
    { _id: 'r2', role_code: 'HR', role_name: 'Nhân sự' }, // missing physical `id`, recovered via legacy_id_map (id=2)
    { _id: 'r4', id: 4, role_code: 'EMPLOYEE', role_name: 'Nhân viên' }
  ];

  // Link via numeric user id and legacy role id 2 (where Role doc lost `id` in Mongo migration)
  const u1 = { _id: 'u1', id: 10 };
  const links1 = [{ user_id: ' 10 ', role_id: '2' }];
  const resolved1 = resolveUserRolesFromLinks(u1, links1, roles);
  assert.equal(resolved1.length, 1);
  assert.equal(resolved1[0].role_code, 'HR');

  // Link via Mongo _id user_id
  const u2 = { _id: '675000000000000000000099', id: 99 };
  const links2 = [{ user_id: '675000000000000000000099', role_id: 4 }];
  const resolved2 = resolveUserRolesFromLinks(u2, links2, roles);
  assert.equal(resolved2.length, 1);
  assert.equal(resolved2[0].role_code, 'EMPLOYEE');
});

test('resolveUserRoleDisplay provides clean fallback instead of dash when employee user has no user_roles rows', () => {
  const minhhuy = { _id: 'u25', id: 25, username: 'minhhuy', is_super_admin: 0 };
  assert.equal(resolveUserRoleDisplay(minhhuy, []), 'Nhân viên (mặc định)');
  assert.notEqual(resolveUserRoleDisplay(minhhuy, []), '—');

  assert.equal(resolveUserRoleDisplay({ is_super_admin: 1 }, []), 'Toàn quyền hệ thống');
  assert.equal(
    resolveUserRoleDisplay(minhhuy, [{ role_code: 'HR', role_name: 'Nhân sự' }]),
    'Nhân sự'
  );
});
