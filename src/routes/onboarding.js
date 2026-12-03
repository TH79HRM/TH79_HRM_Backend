import { Router } from 'express';
import { can } from '../middleware/auth.js';
import { OnboardingCases, OnboardingTasks, Employees } from '../models/raw.js';
import { enrichEmployees } from '../services/employeeService.js';
import { syncOnboarding } from '../services/onboardingService.js';
import { audit } from '../services/auditService.js';
import { assertValid } from '../utils/validation.js';
const router=Router();
router.post('/sync',can('employee.update'),async(req,res)=>{const created=await syncOnboarding(req.auth.user.id);await audit(req,{module:'onboarding',action:'sync',recordType:'workflow',description:'Đồng bộ onboarding cho nhân sự',newValues:{created}});res.json({ok:true,created});});
router.get('/', can('employee.view'), async (req, res) => {
  const cases = await OnboardingCases.find({}).sort({ id: 1 }).lean();
  if (!cases.length) {
    return res.json({ items: [], summary: { total: 0, completed: 0, blocked: 0, avg: 0 } });
  }

  const caseIds = cases.map(x => x.id);
  const empIds = cases.map(x => x.employee_id);
  const [tasks, rawEmployees] = await Promise.all([
    OnboardingTasks.find({ case_id: { $in: caseIds } }).sort({ sort_order: 1 }).lean(),
    Employees.find({ id: { $in: empIds }, deleted_at: null }).lean()
  ]);
  const employees = await enrichEmployees(rawEmployees);

  const em = new Map(employees.map(x => [Number(x.id), x]));
  const tb = new Map();
  for (const t of tasks) {
    if (!tb.has(Number(t.case_id))) tb.set(Number(t.case_id), []);
    tb.get(Number(t.case_id)).push(t);
  }
  const items = cases.map(c => {
    const ts = tb.get(Number(c.id)) || [];
    const required = ts.filter(t => Number(t.is_required) === 1);
    const done = required.filter(t => t.status === 'done').length;
    const pct = required.length ? Math.round(done / required.length * 100) : 100;
    const blocked = ts.some(t => t.status === 'blocked');
    return { ...c, employee: em.get(Number(c.employee_id)), tasks: ts, progress: pct, blocked };
  }).filter(x => x.employee);

  res.json({
    items,
    summary: {
      total: items.length,
      completed: items.filter(x => x.progress === 100).length,
      blocked: items.filter(x => x.blocked).length,
      avg: items.length ? Math.round(items.reduce((s, x) => s + x.progress, 0) / items.length) : 0
    }
  });
});

router.get('/:id', can('employee.view'), async (req, res) => {
  const c = await OnboardingCases.findOne({ id: Number(req.params.id) }).lean();
  if (!c) return res.status(404).json({ message: 'Không tìm thấy workflow.' });
  const [rawEmployees, tasks] = await Promise.all([
    Employees.find({ id: c.employee_id }).lean(),
    OnboardingTasks.find({ case_id: c.id }).sort({ sort_order: 1 }).lean()
  ]);
  const employee = (await enrichEmployees(rawEmployees))[0];
  res.json({ case: c, employee, tasks });
});
router.put('/task/:id',can('employee.update'),async(req,res)=>{const id=Number(req.params.id),t=await OnboardingTasks.findOne({id}).lean();if(!t)return res.status(404).json({message:'Không tìm thấy task.'});const status=req.body.status||t.status;assertValid(['todo','in_progress','blocked','done'].includes(status),'Trạng thái công việc không hợp lệ.');if(req.body.note!==undefined)assertValid(typeof req.body.note==='string'&&req.body.note.length<=2000,'Ghi chú không được vượt quá 2.000 ký tự.');await OnboardingTasks.updateOne({id},{$set:{status,note:req.body.note??t.note,completed_at:status==='done'?new Date():null,completed_by:status==='done'?req.auth.user.id:null,updated_at:new Date()}});await audit(req,{module:'onboarding',action:'update',recordType:'task',recordId:id,description:`Cập nhật task onboarding: ${t.task_name}`,oldValues:{status:t.status},newValues:{status}});res.json({ok:true});});
export default router;
