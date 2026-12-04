import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_PROOF_DATA_URL_LENGTH,
  buildSelfNotifications,
  canAccessContractFile,
  canCancelSelfRequest,
  canFeedbackPayslip,
  canReviewAdjustment,
  formatBankTransferCsv,
  maskIdentityNumber,
  validateDependentInfo,
  validateProofDataUrl
} from '../src/services/essHelpers.js';

const emp1Auth = { user: { id: 10, employee_id: 101, is_super_admin: 0 }, permissions: [], isSuperAdmin: false };
const emp2Auth = { user: { id: 11, employee_id: 202, is_super_admin: 0 }, permissions: [], isSuperAdmin: false };
const unlinkedAuth = { user: { id: 12, employee_id: null, is_super_admin: 0 }, permissions: [], isSuperAdmin: false };
const hrContractAuth = { user: { id: 2, employee_id: 50, is_super_admin: 0 }, permissions: ['contract.view'], isSuperAdmin: false };
const attManagerAuth = { user: { id: 3, employee_id: 101, is_super_admin: 0 }, permissions: ['attendance.manage'], isSuperAdmin: false };
const superAdminAuth = { user: { id: 1, employee_id: 101, is_super_admin: 1 }, permissions: ['*'], isSuperAdmin: true };

test('maskIdentityNumber shows only last 4 digits and handles edge cases', () => {
  assert.equal(maskIdentityNumber('079200001234'), '********1234');
  assert.equal(maskIdentityNumber('123456789'), '*****6789');
  assert.equal(maskIdentityNumber('  001234  '), '**1234');
  assert.equal(maskIdentityNumber('1234'), '****');
  assert.equal(maskIdentityNumber('12'), '**');
  assert.equal(maskIdentityNumber(''), null);
  assert.equal(maskIdentityNumber('   '), null);
  assert.equal(maskIdentityNumber(null), null);
  assert.equal(maskIdentityNumber(undefined), null);
});

test('canAccessContractFile enforces strict ownership unless user has contract.view or super admin', () => {
  const emp1Contract = { id: 1, employee_id: 101 };
  const emp2Contract = { id: 2, employee_id: 202 };

  assert.equal(canAccessContractFile(emp1Auth, emp1Contract), true);
  assert.equal(canAccessContractFile(emp1Auth, emp2Contract), false);
  assert.equal(canAccessContractFile(emp2Auth, emp1Contract), false);
  assert.equal(canAccessContractFile(unlinkedAuth, emp1Contract), false);
  assert.equal(canAccessContractFile(emp1Auth, null), false);
  assert.equal(canAccessContractFile(null, emp1Contract), false);

  assert.equal(canAccessContractFile(hrContractAuth, emp1Contract), true);
  assert.equal(canAccessContractFile(hrContractAuth, emp2Contract), true);
  assert.equal(canAccessContractFile(superAdminAuth, emp2Contract), true);
});

test('canFeedbackPayslip requires owner AND published period status (approved/paid/closed)', () => {
  const item = { id: 55, employee_id: 101, payroll_period_id: 9 };

  for (const status of ['approved', 'paid', 'closed']) {
    const res = canFeedbackPayslip(emp1Auth, item, { id: 9, status });
    assert.equal(res.allowed, true, `Owner should be allowed on ${status} period`);
  }

  for (const status of ['draft', 'attendance_locked', 'calculated']) {
    const res = canFeedbackPayslip(emp1Auth, item, { id: 9, status });
    assert.equal(res.allowed, false, `Owner must be blocked on ${status} period`);
    assert.equal(res.status, 403);
  }

  // Other employee IDOR blocked
  const otherRes = canFeedbackPayslip(emp2Auth, item, { id: 9, status: 'approved' });
  assert.equal(otherRes.allowed, false);
  assert.equal(otherRes.status, 403);

  // Unlinked user blocked
  const unlinkedRes = canFeedbackPayslip(unlinkedAuth, item, { id: 9, status: 'approved' });
  assert.equal(unlinkedRes.allowed, false);
  assert.equal(unlinkedRes.status, 403);

  // Missing item -> 404
  const missingRes = canFeedbackPayslip(emp1Auth, null, { id: 9, status: 'approved' });
  assert.equal(missingRes.allowed, false);
  assert.equal(missingRes.status, 404);
});

test('canCancelSelfRequest allows cancelling only own pending request', () => {
  assert.equal(canCancelSelfRequest(emp1Auth, { id: 1, employee_id: 101, status: 'pending' }).allowed, true);

  const nonPending = canCancelSelfRequest(emp1Auth, { id: 1, employee_id: 101, status: 'approved' });
  assert.equal(nonPending.allowed, false);
  assert.equal(nonPending.status, 400);

  const otherUser = canCancelSelfRequest(emp2Auth, { id: 1, employee_id: 101, status: 'pending' });
  assert.equal(otherUser.allowed, false);
  assert.equal(otherUser.status, 403);

  const missing = canCancelSelfRequest(emp1Auth, null);
  assert.equal(missing.allowed, false);
  assert.equal(missing.status, 404);
});

test('canReviewAdjustment enforces permission, pending status, and self-approval block', () => {
  const ownPending = { id: 1, employee_id: 101, status: 'pending' };
  const otherPending = { id: 2, employee_id: 202, status: 'pending' };
  const otherApproved = { id: 3, employee_id: 202, status: 'approved' };

  // Manager can review someone else's pending adjustment
  assert.equal(canReviewAdjustment(attManagerAuth, otherPending, { requireManage: true }).allowed, true);

  // Manager CANNOT self-approve own adjustment
  const selfRes = canReviewAdjustment(attManagerAuth, ownPending, { requireManage: true });
  assert.equal(selfRes.allowed, false);
  assert.equal(selfRes.status, 403);

  // Super Admin CAN review own adjustment
  assert.equal(canReviewAdjustment(superAdminAuth, ownPending, { requireManage: true }).allowed, true);

  // Non-pending adjustment rejected
  const approvedRes = canReviewAdjustment(attManagerAuth, otherApproved, { requireManage: true });
  assert.equal(approvedRes.allowed, false);
  assert.equal(approvedRes.status, 400);

  // Regular employee lacks permission
  const empRes = canReviewAdjustment(emp1Auth, otherPending, { requireManage: true });
  assert.equal(empRes.allowed, false);
  assert.equal(empRes.status, 403);
});

test('formatBankTransferCsv produces UTF-8 BOM CSV, filters net_salary > 0, and prevents CSV injection', () => {
  const period = { id: 7, salary_code: 'TH79-2026-12', salary_month: 12, salary_year: 2026 };
  const items = [
    {
      id: 1,
      net_salary: 15250000.4,
      employee: {
        employee_code: 'TH79-NV0001',
        full_name: 'Nguyễn Văn A',
        bank_account_number: '0011223344',
        bank_name: 'Vietcombank'
      }
    },
    {
      id: 2,
      net_salary: 0,
      employee: {
        employee_code: 'TH79-NV0002',
        full_name: 'Trần Thị B',
        bank_account_number: '99887766',
        bank_name: 'ACB'
      }
    },
    {
      id: 3,
      net_salary: -50000,
      employee: {
        employee_code: 'TH79-NV0003',
        full_name: 'Lê Văn C',
        bank_account_number: '11223344',
        bank_name: 'Techcombank'
      }
    },
    {
      id: 4,
      net_salary: 9800000,
      employee: {
        employee_code: 'TH79-NV0004',
        full_name: '=CMD("calc")',
        bank_account_number: '0900112233',
        bank_name: 'MB Bank, CN "HCM"'
      }
    }
  ];

  const csv = formatBankTransferCsv(items, period);
  assert.ok(csv.startsWith('\uFEFF'), 'CSV must start with UTF-8 BOM');

  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines.length, 3, 'Header + 2 payable rows (excludes 0 and negative net_salary)');
  assert.equal(
    lines[0],
    '"STT","Mã NV","Họ và tên","Số tài khoản","Ngân hàng","Thực lãnh (VND)","Nội dung chuyển khoản"'
  );
  assert.ok(lines[1].includes('"1","TH79-NV0001","Nguyễn Văn A","0011223344","Vietcombank","15250000"'));
  assert.ok(lines[1].includes('Luong T12/2026 TH79-NV0001 Nguyễn Văn A'));
  // Formula injection neutralized & quotes escaped
  assert.ok(lines[2].includes(`"'=CMD(""calc"")"`));
  assert.ok(lines[2].includes(`"MB Bank, CN ""HCM"""`));
});

test('validateDependentInfo & validateProofDataUrl validate input and reject unsafe proof payloads', () => {
  const okDep = validateDependentInfo({
    full_name: 'Nguyễn Minh An',
    relationship: 'Con đẻ / Con nuôi',
    birth_year: 2018,
    id_number: 'GKS-123456'
  }, 2026);
  assert.equal(okDep.valid, true);
  assert.equal(okDep.value.birth_year, 2018);

  assert.equal(validateDependentInfo({ full_name: 'A', relationship: 'Con', birth_year: 2018 }, 2026).valid, false);
  assert.equal(validateDependentInfo({ full_name: 'Nguyễn An', relationship: 'Con', birth_year: 2030 }, 2026).valid, false);

  assert.equal(validateProofDataUrl(null).valid, true);
  assert.equal(validateProofDataUrl('data:image/png;base64,iVBORw0KGgo=').valid, true);
  assert.equal(validateProofDataUrl('data:application/pdf;base64,JVBERi0xLjQ=').valid, true);

  // Reject XSS vectors & oversized payloads
  assert.equal(validateProofDataUrl('data:text/html;base64,PHNjcmlwdD4=').valid, false);
  assert.equal(validateProofDataUrl('data:image/svg+xml;base64,PHN2Zz4=').valid, false);
  assert.equal(validateProofDataUrl('javascript:alert(1)').valid, false);
  const oversized = `data:image/png;base64,${'A'.repeat(MAX_PROOF_DATA_URL_LENGTH)}`;
  assert.equal(validateProofDataUrl(oversized).valid, false);
});

test('buildSelfNotifications scopes strictly to employee, filters statuses, sorts newest first, and caps at 20', () => {
  const notifications = buildSelfNotifications({
    employeeId: 101,
    leaves: [
      { id: 1, employee_id: 101, status: 'approved', leave_name: 'Phép năm', start_date: '2026-12-01', reviewed_at: '2026-12-02T10:00:00Z' },
      { id: 2, employee_id: 101, status: 'pending', leave_name: 'Phép năm', start_date: '2026-12-05', created_at: '2026-12-03T10:00:00Z' },
      { id: 3, employee_id: 202, status: 'approved', leave_name: 'Phép năm', start_date: '2026-12-01', reviewed_at: '2026-12-04T10:00:00Z' }
    ],
    adjustments: [
      { id: 4, employee_id: 101, status: 'rejected', work_date: '2026-12-01', requested_check_in: '08:00', requested_check_out: '17:30', reviewed_at: '2026-12-03T08:00:00Z' }
    ],
    profileRequests: [
      { id: 5, employee_id: 101, status: 'approved', field_code: 'dependent_registration', new_value: 'Bé An', reviewed_at: '2026-12-04T09:00:00Z' }
    ],
    payrollItems: [
      { id: 6, employee_id: 101, payroll_period_id: 10, net_salary: 14000000, updated_at: '2026-12-01T00:00:00Z' },
      { id: 7, employee_id: 101, payroll_period_id: 11, net_salary: 15000000, updated_at: '2026-12-05T00:00:00Z' }
    ],
    periods: [
      { id: 10, status: 'paid', salary_name: 'Bảng lương 11/2026', paid_at: '2026-12-05T01:00:00Z' },
      { id: 11, status: 'draft', salary_name: 'Bảng lương 12/2026', updated_at: '2026-12-05T02:00:00Z' }
    ]
  });

  // Should contain 4 items: paid payslip (Dec 5), profile approved (Dec 4), adjustment rejected (Dec 3), leave approved (Dec 2)
  assert.equal(notifications.length, 4);
  assert.deepEqual(
    notifications.map(n => n.type),
    ['payslip', 'profile_request', 'attendance_adjustment', 'leave']
  );
  assert.ok(notifications.every(n => n.employee_id === 101));

  // Cap at 20 items
  const manyLeaves = Array.from({ length: 25 }, (_, i) => ({
    id: 100 + i,
    employee_id: 101,
    status: 'approved',
    leave_name: 'Phép năm',
    start_date: '2026-12-01',
    reviewed_at: new Date(Date.UTC(2026, 11, 1, i)).toISOString()
  }));
  const capped = buildSelfNotifications({ employeeId: 101, leaves: manyLeaves });
  assert.equal(capped.length, 20);
  assert.equal(capped[0].id, 'leave-124');
});
