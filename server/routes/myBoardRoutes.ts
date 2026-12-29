import { Router, type Response } from 'express';
import { getDb } from '../db/database.ts';
import {
  type AuthedRequest,
  requireAuth,
  requirePermission
} from '../middleware/auth.ts';
import {
  employeeSeesOwnSalary,
  getEmployeeForUser,
  getLatestOwnPayslip,
  getMyBoard
} from '../services/myBoardService.ts';

export const myBoardRouter = Router();

/** Resolve the caller's linked employee or answer 404 (no board). */
async function requireLinkedEmployee(req: AuthedRequest, res: Response) {
  const db = getDb();
  const emp = await getEmployeeForUser(db, req.user!.propertyId, req.user!.id);
  if (!emp) {
    res.status(404).json({
      error: 'EMPLOYEE_NOT_LINKED',
      message: 'حساب الدخول غير مرتبط بملف موظف — اطلب من المدير ربط حسابك بملف موظف'
    });
    return null;
  }
  return emp;
}

myBoardRouter.get('/board/me', requireAuth, requirePermission('board.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const emp = await requireLinkedEmployee(req, res);
  if (!emp) return;
  res.json(await getMyBoard(db, req.user!.propertyId, emp, req.user!));
});

myBoardRouter.get('/board/me/payslip', requireAuth, requirePermission('board.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const emp = await requireLinkedEmployee(req, res);
  if (!emp) return;
  if (!await employeeSeesOwnSalary(db, req.user!.propertyId)) {
    res.status(403).json({
      error: 'SALARY_HIDDEN',
      message: 'عرض المرتب معطّل من الإدارة — راجع المدير أو الموارد البشرية'
    });
    return;
  }
  const slip = await getLatestOwnPayslip(db, req.user!.propertyId, emp.id);
  if (!slip) {
    res.status(404).json({ error: 'NO_PAYSLIP', message: 'لا يوجد مسير رواتب لك بعد' });
    return;
  }
  res.json({ payslip: slip });
});
