import test from 'node:test';
import assert from 'node:assert/strict';
import { generateInitialPassword, resolveAccountTypeLabel } from '../src/utils/userAccountHelpers.js';

test('generateInitialPassword generates >= 8 char mixed passwords and never repeats trivially', () => {
  const p1 = generateInitialPassword(12);
  const p2 = generateInitialPassword(12);
  assert.equal(p1.length, 12);
  assert.equal(p2.length, 12);
  assert.notEqual(p1, p2);
  assert.match(p1, /[A-Z]/);
  assert.match(p1, /[a-z]/);
  assert.match(p1, /[0-9]/);
});

test('resolveAccountTypeLabel distinguishes Super Admin, Admin roles, and Nhân viên', () => {
  assert.equal(resolveAccountTypeLabel({ is_super_admin: 1 }, []), 'Super Admin');
  assert.equal(resolveAccountTypeLabel({ is_super_admin: 0 }, [{ role_code: 'HR_ADMIN', role_name: 'Quản trị nhân sự' }]), 'Admin');
  assert.equal(resolveAccountTypeLabel({ is_super_admin: 0 }, [{ role_code: 'EMPLOYEE', role_name: 'Nhân viên' }]), 'Nhân viên');
  assert.equal(resolveAccountTypeLabel({ is_super_admin: 0 }, []), 'Nhân viên');
});
