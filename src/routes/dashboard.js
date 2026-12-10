import { Router } from 'express';
import { can } from '../middleware/auth.js';
import {
  Employees, EmployeeContracts, EmployeeStatusHistory, OnboardingCases, OnboardingTasks,
  EmployeeChangeRequests, AttendanceRecords, LeaveRequests, AttendanceAdjustments
} from '../models/raw.js';
import { notificationFeed } from '../services/notificationService.js';
import { analyticsSnapshot, anomalyList } from '../services/analyticsService.js';
import { enrichEmployees } from '../services/employeeService.js';
import { getDigitalDocumentCoverage, getRequiredDocumentTypes } from '../services/documentCoverageService.js';
import { getLookupRows } from '../services/lookupCache.js';
import { vnNowParts } from '../services/attendanceService.js';

const router = Router();

function dateSortKey(value) {
  if (!value) return -Infinity;
  const ts = new Date(value).getTime();
  return Number.isFinite(ts) ? ts : -Infinity;
}

router.get('/', can('dashboard.view'), async (req, res) => {
  const todayStr = vnNowParts().dateStr;
  const [
    allEmployees,
    contracts,
    statusHistory,
    requiredTypes,
    branchesList,
    departmentsList,
    pendingSelfService,
    pendingLeaves,
    pendingAdjustments,
    todayAttendance,
    onboarding,
    onboardingTotal,
    onboardingDone
  ] = await Promise.all([
    Employees.find({ deleted_at: null }).lean(),
    EmployeeContracts.find({}).lean(),
    EmployeeStatusHistory.find({ new_status: { $in: ['resigned', 'terminated', 'inactive'] } }).lean(),
    getRequiredDocumentTypes(),
    getLookupRows('branches'),
    getLookupRows('departments'),
    EmployeeChangeRequests.countDocuments({ status: 'pending' }),
    LeaveRequests.countDocuments({ status: 'pending' }),
    AttendanceAdjustments.countDocuments({ status: 'pending' }),
    AttendanceRecords.find({ work_date: todayStr }).lean(),
    OnboardingCases.countDocuments({ status: { $ne: 'completed' } }),
    OnboardingTasks.countDocuments({}),
    OnboardingTasks.countDocuments({ status: 'done' })
  ]);

  const total = allEmployees.length;
  const probation = allEmployees.filter(e => e.employment_status === 'probation').length;
  const active = allEmployees.filter(e => e.employment_status === 'active').length;
  const allActiveEmployees = allEmployees.filter(e => ['probation', 'active', 'on_leave'].includes(e.employment_status));
  const recentRaw = [...allEmployees]
    .sort((a, b) => (dateSortKey(b.join_date) - dateSortKey(a.join_date)) || (Number(b.id || 0) - Number(a.id || 0)))
    .slice(0, 6);
  const branches = branchesList.filter(b => b.status === 'active').length;
  const departments = departmentsList.filter(d => d.status === 'active').length;

  const [enrichedActive, recentEmployees, documentCoverage] = await Promise.all([
    enrichEmployees(allActiveEmployees),
    enrichEmployees(recentRaw),
    getDigitalDocumentCoverage(allActiveEmployees, requiredTypes)
  ]);

  const [analytics, alertsAll, anomalies] = await Promise.all([
    analyticsSnapshot({
      employees: allActiveEmployees,
      enrichedEmployees: enrichedActive,
      contracts,
      requiredTypes,
      documentCoverage,
      statusHistory
    }),
    notificationFeed(250, {
      employees: allActiveEmployees,
      enrichedEmployees: enrichedActive,
      contracts,
      requiredTypes,
      documentCoverage,
      pendingCounts: {
        pending: pendingSelfService,
        pendingLeaves,
        pendingAdjustments
      }
    }),
    anomalyList({ employees: allEmployees })
  ]);

  const alerts = alertsAll.slice(0, 20);
  const counts = alertsAll.reduce((acc, item) => {
    const key = item.type || 'other';
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  const urgent = alertsAll.filter(x => x.severity === 'danger').length;
  const completeEmployees = documentCoverage.completeEmployees ?? Math.max(0, allActiveEmployees.length - documentCoverage.missingEmployees);

  res.json({
    stats: {
      total, probation, active, branches, departments, onboarding,
      dataQuality: analytics.dataQuality,
      missing_docs: documentCoverage.missingEmployees
    },
    alerts,
    analytics,
    onboardingSummary: {
      in_progress: onboarding,
      progress: onboardingTotal ? Math.round(onboardingDone / onboardingTotal * 100) : 0
    },
    pendingSelfService: pendingSelfService + pendingLeaves + pendingAdjustments,
    attendanceToday: {
      date: todayStr,
      checked_in: todayAttendance.length,
      late: todayAttendance.filter(r => r.status === 'late' || r.status === 'late_and_early' || Number(r.late_minutes || 0) > 0).length,
      checked_out: todayAttendance.filter(r => Boolean(r.check_out_time)).length
    },
    anomalyCount: anomalies.length,
    smartAlerts: {
      total: alertsAll.length,
      urgent,
      counts: {
        probation: counts.probation || 0,
        contract: counts.contract || 0,
        missing_docs: documentCoverage.missingEmployees,
        document_expiry: counts.document_expiry || 0,
        approval: counts.approval || 0
      },
      items: alerts.slice(0, 6)
    },
    branchChart: analytics.branch || [],
    documentProgress: {
      percent: documentCoverage.percent,
      completed: completeEmployees,
      completedDocs: documentCoverage.completed,
      missing: documentCoverage.missing,
      total: documentCoverage.totalRequired,
      totalEmployees: allActiveEmployees.length,
      completeEmployees,
      missingEmployees: documentCoverage.missingEmployees
    },
    statusSummary: [
      { status: 'probation', total: probation },
      { status: 'active', total: active }
    ],
    recentEmployees
  });
});

export default router;
