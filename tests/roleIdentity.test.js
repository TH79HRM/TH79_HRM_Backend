import test from 'node:test';
import assert from 'node:assert/strict';
import { isRoleEnabled, roleLabel, roleLookupFilter } from '../src/utils/roleIdentity.js';

test('role lookup supports legacy string IDs and IDs recovered from role codes', () => {
  const filter = roleLookupFilter([2]);

  assert.deepEqual(filter.$or[0], { id: { $in: ['2', 2] } });
  assert.equal(filter.$or[1].role_code.test('HR'), true);
  assert.equal(filter.$or[1].role_code.test('MANAGER'), false);
});

test('role status validation accepts legacy roles and rejects explicitly disabled roles', () => {
  assert.equal(isRoleEnabled({ role_code: 'HR' }), true);
  assert.equal(isRoleEnabled({ status: 'active', is_active: 1 }), true);
  assert.equal(isRoleEnabled({ status: 'inactive' }), false);
  assert.equal(isRoleEnabled({ is_active: false }), false);
});

test('role errors identify the role by its name, code, or recovered code', () => {
  assert.equal(roleLabel({ role_name: 'Nhân sự', role_code: 'HR' }, 2), 'Nhân sự (HR, ID 2)');
  assert.equal(roleLabel(null, 2), 'HR (ID 2)');
});
