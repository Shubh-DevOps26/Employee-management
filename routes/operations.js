const express = require('express');
const path = require('path');
const fs = require('fs');
const { getPool } = require('../config/db');
const { requireAuth } = require('../utils/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(requireAuth());

const isPriv = (req) => ['admin', 'hr', 'super_admin'].includes(req.user.role);
const RECEIPT_DIR = path.join(__dirname, '..', 'public', 'uploads', 'receipts');

async function saveReceiptFile(fileObj) {
  if (!fileObj || !fileObj.base64) return null;
  let ext = '.png';
  const rawName = path.basename(String(fileObj.name || 'receipt')).replace(/[^a-zA-Z0-9._-]/g, '_');
  const parsedExt = path.extname(rawName).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.pdf'].includes(parsedExt)) ext = parsedExt;
  const match = String(fileObj.base64).match(/^data:([^;]+);base64,(.+)$/);
  const buffer = Buffer.from(match ? match[2] : fileObj.base64, 'base64');
  if (buffer.length > 5 * 1024 * 1024) throw new Error('Receipt exceeds 5MB size limit.');
  await fs.promises.mkdir(RECEIPT_DIR, { recursive: true });
  const fileName = `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`;
  await fs.promises.writeFile(path.join(RECEIPT_DIR, fileName), buffer);
  return `/uploads/receipts/${fileName}`;
}

async function resolveMyEmpId(pool, req) {
  const cid = req.user.company_id || 1;
  if (req.user.employee_id) return req.user.employee_id;
  if (req.user.email) {
    const [[row]] = await pool.query(
      'SELECT id FROM employees WHERE company_id = ? AND LOWER(email) = ? LIMIT 1',
      [cid, String(req.user.email).toLowerCase()]
    );
    if (row) return row.id;
  }
  return null;
}

// GET /api/ops/employees-mini (Dropdown helper)
router.get('/employees-mini', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [rows] = await pool.query(
      "SELECT id, emp_code, full_name, department, designation, status FROM employees WHERE company_id = ? AND status IN ('Active', 'Probation') ORDER BY full_name ASC",
      [cid]
    );
    res.json({ employees: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load employees.' });
  }
});

/* ==================== 1. TASK & PROJECT TRACKER ==================== */
router.get('/tasks', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const myEmpId = await resolveMyEmpId(pool, req);
    let query = `
      SELECT t.*, e.full_name AS assignee_name, e.emp_code AS assignee_code, e.department AS assignee_dept
      FROM tasks t
      LEFT JOIN employees e ON t.assigned_to_emp_id = e.id AND e.company_id = t.company_id
      WHERE t.company_id = ?`;
    const params = [cid];
    if (!isPriv(req)) {
      if (!myEmpId) return res.json({ tasks: [] });
      query += ' AND t.assigned_to_emp_id = ?';
      params.push(myEmpId);
    }
    query += ' ORDER BY FIELD(t.status, "Pending", "In Progress", "Review", "Done"), t.due_date ASC, t.id DESC';
    const [rows] = await pool.query(query, params);
    res.json({ tasks: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load tasks.' });
  }
});

router.post('/tasks', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { title = '', description = '', project_name = 'General', assigned_to_emp_id = null, priority = 'Medium', due_date = null } = req.body;
    if (!title.trim()) return res.status(400).json({ message: 'Task title is required.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const assignee = assigned_to_emp_id ? Number(assigned_to_emp_id) : null;
    if (assignee) {
      const [[chk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [assignee, cid]);
      if (!chk) return res.status(404).json({ message: 'Assigned employee not found in company.' });
    }
    const [ins] = await pool.query(
      `INSERT INTO tasks (company_id, title, description, project_name, assigned_to_emp_id, assigned_by_user_id, priority, status, due_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending', ?)`,
      [cid, title.trim(), (description || '').trim() || null, (project_name || 'General').trim(), assignee, req.user.id, priority, due_date || null]
    );
    if (assignee) {
      await pool.query(
        "INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, 'info', '/operations?tab=tasks')",
        [cid, assignee, `📌 New Task: ${title.trim()}`, `You were assigned "${title.trim()}" (${priority} priority).`]
      ).catch(() => {});
    }
    await logAudit(pool, req, { action: 'CREATE_TASK', entityType: 'task', entityId: ins.insertId, details: title.trim() });
    res.status(201).json({ message: 'Task created & assigned!', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not create task.' });
  }
});

router.put('/tasks/:id', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[existing]] = await pool.query('SELECT * FROM tasks WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!existing) return res.status(404).json({ message: 'Task not found.' });
    const myEmpId = await resolveMyEmpId(pool, req);
    if (!isPriv(req) && Number(existing.assigned_to_emp_id) !== Number(myEmpId)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    const nextStatus = ['Pending', 'In Progress', 'Review', 'Done'].includes(req.body.status) ? req.body.status : existing.status;
    await pool.query('UPDATE tasks SET status = ? WHERE id = ? AND company_id = ?', [nextStatus, existing.id, cid]);
    await logAudit(pool, req, { action: 'UPDATE_TASK_STATUS', entityType: 'task', entityId: existing.id, details: `${existing.title} → ${nextStatus}` });
    res.json({ message: `Task marked as ${nextStatus}.` });
  } catch (err) {
    res.status(500).json({ message: 'Could not update task.' });
  }
});

router.delete('/tasks/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    await pool.query('DELETE FROM tasks WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    res.json({ message: 'Task deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete task.' });
  }
});

/* ==================== 2. PERFORMANCE REVIEWS & OKRs ==================== */
router.get('/reviews', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const myEmpId = await resolveMyEmpId(pool, req);
    let query = `
      SELECT pr.*, e.full_name AS employee_name, e.emp_code, e.department, e.designation
      FROM performance_reviews pr
      JOIN employees e ON pr.employee_id = e.id AND e.company_id = pr.company_id
      WHERE pr.company_id = ?`;
    const params = [cid];
    if (!isPriv(req)) {
      if (!myEmpId) return res.json({ reviews: [] });
      query += ' AND pr.employee_id = ?';
      params.push(myEmpId);
    }
    query += ' ORDER BY pr.id DESC';
    const [rows] = await pool.query(query, params);
    res.json({ reviews: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load performance reviews.' });
  }
});

router.post('/reviews', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { employee_id, review_period = 'Q4 2026', goal_title = '' } = req.body;
    if (!employee_id || !goal_title.trim()) {
      return res.status(400).json({ message: 'Employee and Goal/KPI title are required.' });
    }
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[emp]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!emp) return res.status(404).json({ message: 'Employee not found in company.' });

    const [ins] = await pool.query(
      `INSERT INTO performance_reviews (company_id, employee_id, reviewer_user_id, review_period, goal_title, status)
       VALUES (?, ?, ?, ?, ?, 'Self Review')`,
      [cid, employee_id, req.user.id, review_period.trim(), goal_title.trim()]
    );
    await logAudit(pool, req, { action: 'CREATE_REVIEW', entityType: 'performance_review', entityId: ins.insertId, details: `${review_period}: ${goal_title.trim()}` });
    res.status(201).json({ message: 'Performance goal / appraisal initiated!', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not create review.' });
  }
});

router.put('/reviews/:id', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[rev]] = await pool.query('SELECT * FROM performance_reviews WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!rev) return res.status(404).json({ message: 'Review record not found.' });
    const myEmpId = await resolveMyEmpId(pool, req);

    if (isPriv(req) && req.body.manager_rating !== undefined) {
      const mRating = Math.min(5, Math.max(1, Number(req.body.manager_rating) || 3));
      const mFeedback = (req.body.manager_feedback || '').trim();
      await pool.query(
        "UPDATE performance_reviews SET manager_rating = ?, manager_feedback = ?, status = 'Completed' WHERE id = ? AND company_id = ?",
        [mRating, mFeedback || null, rev.id, cid]
      );
      await logAudit(pool, req, { action: 'COMPLETE_REVIEW', entityType: 'performance_review', entityId: rev.id, details: `Rated ${mRating}/5` });
      return res.json({ message: 'Manager appraisal submitted & completed!' });
    }

    if (Number(rev.employee_id) !== Number(myEmpId) && !isPriv(req)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    const sRating = Math.min(5, Math.max(1, Number(req.body.self_rating) || 3));
    const sComment = (req.body.self_comment || '').trim();
    await pool.query(
      "UPDATE performance_reviews SET self_rating = ?, self_comment = ?, status = 'Manager Review' WHERE id = ? AND company_id = ?",
      [sRating, sComment || null, rev.id, cid]
    );
    res.json({ message: 'Self review submitted for manager evaluation!' });
  } catch (err) {
    res.status(500).json({ message: 'Could not update review.' });
  }
});

router.delete('/reviews/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM performance_reviews WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Review deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete review.' });
  }
});

/* ==================== 3. SHIFT & ROSTER SCHEDULING ==================== */
router.get('/shifts', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [shifts] = await pool.query('SELECT * FROM shifts WHERE company_id = ? ORDER BY start_time ASC', [cid]);
    const myEmpId = await resolveMyEmpId(pool, req);

    let rQuery = `
      SELECT es.*, s.name AS shift_name, s.start_time, s.end_time, s.grace_minutes,
             e.full_name AS employee_name, e.emp_code, e.department
      FROM employee_shifts es
      JOIN shifts s ON es.shift_id = s.id AND s.company_id = es.company_id
      JOIN employees e ON es.employee_id = e.id AND e.company_id = es.company_id
      WHERE es.company_id = ?`;
    const params = [cid];
    if (!isPriv(req) && myEmpId) {
      rQuery += ' AND es.employee_id = ?';
      params.push(myEmpId);
    }
    rQuery += ' ORDER BY es.effective_from DESC, es.id DESC';
    const [roster] = await pool.query(rQuery, params);
    res.json({ shifts, roster });
  } catch (err) {
    res.status(500).json({ message: 'Could not load shifts & roster.' });
  }
});

router.post('/shifts', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { name = '', start_time = '09:30', end_time = '18:30', grace_minutes = 15 } = req.body;
    if (!name.trim()) return res.status(400).json({ message: 'Shift name is required.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [ins] = await pool.query(
      'INSERT INTO shifts (company_id, name, start_time, end_time, grace_minutes) VALUES (?, ?, ?, ?, ?)',
      [cid, name.trim(), start_time, end_time, Number(grace_minutes) || 15]
    );
    res.status(201).json({ message: `Shift "${name.trim()}" created.`, id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not create shift.' });
  }
});

router.post('/shifts/assign', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { employee_id, shift_id, effective_from, notes = '' } = req.body;
    if (!employee_id || !shift_id || !effective_from) {
      return res.status(400).json({ message: 'Employee, shift, and effective date are required.' });
    }
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!empChk) return res.status(404).json({ message: 'Employee not found in your company.' });
    await pool.query(
      'INSERT INTO employee_shifts (company_id, employee_id, shift_id, effective_from, notes) VALUES (?, ?, ?, ?, ?)',
      [cid, employee_id, shift_id, effective_from, (notes || '').trim() || null]
    );
    await logAudit(pool, req, { action: 'ASSIGN_SHIFT', entityType: 'employee_shift', entityId: employee_id, details: `Shift #${shift_id} from ${effective_from}` });
    res.status(201).json({ message: 'Employee assigned to shift.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not assign shift.' });
  }
});

router.delete('/shifts/assign/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM employee_shifts WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Roster assignment removed.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not remove assignment.' });
  }
});

router.delete('/shifts/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM shifts WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Shift deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete shift.' });
  }
});

/* ==================== 4. EXPENSE & REIMBURSEMENT CLAIMS ==================== */
router.get('/expenses', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const myEmpId = await resolveMyEmpId(pool, req);
    let query = `
      SELECT ex.*, e.full_name AS employee_name, e.emp_code, e.department
      FROM expenses ex
      JOIN employees e ON ex.employee_id = e.id AND e.company_id = ex.company_id
      WHERE ex.company_id = ?`;
    const params = [cid];
    if (!isPriv(req)) {
      if (!myEmpId) return res.json({ expenses: [] });
      query += ' AND ex.employee_id = ?';
      params.push(myEmpId);
    }
    query += ' ORDER BY ex.id DESC';
    const [rows] = await pool.query(query, params);
    res.json({ expenses: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load expense claims.' });
  }
});

router.post('/expenses', async (req, res) => {
  try {
    const { employee_id = null, title = '', category = 'Other', amount = 0, expense_date = '', payroll_month = '', description = '', receipt = null } = req.body;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const targetEmpId = isPriv(req) && employee_id ? Number(employee_id) : await resolveMyEmpId(pool, req);
    if (!targetEmpId) return res.status(400).json({ message: 'Linked employee profile is required to claim expenses.' });
    if (!title.trim() || Number(amount) <= 0 || !expense_date) {
      return res.status(400).json({ message: 'Title, valid amount, and expense date are required.' });
    }
    const receiptUrl = receipt && receipt.base64 ? await saveReceiptFile(receipt) : null;
    const targetMonth = /^\d{4}-\d{2}$/.test(String(payroll_month).trim())
      ? String(payroll_month).trim()
      : String(expense_date).slice(0, 7);
    const [ins] = await pool.query(
      `INSERT INTO expenses (company_id, employee_id, title, category, amount, expense_date, payroll_month, reimbursement_status, receipt_url, description, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Not Synced', ?, ?, 'Pending')`,
      [cid, targetEmpId, title.trim(), category, Number(amount), expense_date, targetMonth, receiptUrl, (description || '').trim() || null]
    );
    await logAudit(pool, req, { action: 'SUBMIT_EXPENSE', entityType: 'expense', entityId: ins.insertId, details: `${title.trim()} (${amount})` });
    res.status(201).json({ message: 'Expense claim submitted for approval!', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Could not submit expense.' });
  }
});

router.put('/expenses/:id/status', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { status, admin_remark = '', queue_for_payroll = false, payroll_month = '' } = req.body;
    if (!['Pending', 'Approved', 'Rejected', 'Reimbursed'].includes(status)) {
      return res.status(400).json({ message: 'Invalid expense status.' });
    }
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[ex]] = await pool.query('SELECT * FROM expenses WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!ex) return res.status(404).json({ message: 'Expense not found.' });

    const cleanMonth = /^\d{4}-\d{2}$/.test(String(payroll_month).trim())
      ? String(payroll_month).trim()
      : (ex.payroll_month || String(ex.expense_date).slice(0, 7));

    let reimbStatus = ex.reimbursement_status || 'Not Synced';
    let nextPayrollId = ex.payroll_id || null;
    if (status === 'Approved' && queue_for_payroll) {
      reimbStatus = 'Queued for Payroll';
    } else if (status === 'Reimbursed') {
      reimbStatus = 'Paid in Payroll';
    } else if (status === 'Rejected' || status === 'Pending') {
      reimbStatus = 'Not Synced';
      nextPayrollId = null;
    }

    await pool.query(
      'UPDATE expenses SET status = ?, admin_remark = ?, reimbursement_status = ?, payroll_month = ?, payroll_id = ? WHERE id = ? AND company_id = ?',
      [status, (admin_remark || '').trim() || null, reimbStatus, cleanMonth, nextPayrollId, ex.id, cid]
    );
    const syncNote = reimbStatus === 'Queued for Payroll' ? ` Queued for ${cleanMonth} Payroll reimbursement.` : '';
    await pool.query(
      "INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, 'info', '/operations?tab=expenses')",
      [cid, ex.employee_id, `Expense ${status}`, `Your expense "${ex.title}" (₹${ex.amount}) was marked ${status}.${syncNote}`]
    ).catch(() => {});
    await logAudit(pool, req, { action: 'UPDATE_EXPENSE_STATUS', entityType: 'expense', entityId: ex.id, details: `${ex.title} → ${status} (${reimbStatus})` });
    res.json({ message: reimbStatus === 'Queued for Payroll' ? `Approved & queued for ${cleanMonth} Payroll!` : `Expense marked as ${status}.` });
  } catch (err) {
    res.status(500).json({ message: 'Could not update expense status.' });
  }
});

router.put('/expenses/:id/sync-payroll', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[ex]] = await pool.query('SELECT * FROM expenses WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!ex) return res.status(404).json({ message: 'Expense not found.' });
    if (ex.status === 'Rejected') return res.status(400).json({ message: 'Rejected expenses cannot be synced to payroll.' });
    if (ex.reimbursement_status === 'Paid in Payroll') return res.status(400).json({ message: 'Expense already paid in payroll.' });

    const reqMonth = String(req.body.payroll_month || '').trim();
    const targetMonth = /^\d{4}-\d{2}$/.test(reqMonth)
      ? reqMonth
      : (ex.payroll_month || new Date().toISOString().slice(0, 7));

    await pool.query(
      "UPDATE expenses SET status = 'Approved', reimbursement_status = 'Queued for Payroll', payroll_month = ? WHERE id = ? AND company_id = ?",
      [targetMonth, ex.id, cid]
    );
    await logAudit(pool, req, { action: 'QUEUE_EXPENSE_PAYROLL', entityType: 'expense', entityId: ex.id, details: `${ex.title} → ${targetMonth}` });
    res.json({ message: `Expense queued for ${targetMonth} Payroll run!` });
  } catch (err) {
    res.status(500).json({ message: 'Could not queue expense for payroll.' });
  }
});

router.delete('/expenses/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM expenses WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Expense removed.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete expense.' });
  }
});

/* ==================== 5. COMPANY ASSET MANAGEMENT ==================== */
router.get('/assets', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const myEmpId = await resolveMyEmpId(pool, req);
    let query = `
      SELECT a.*, e.full_name AS assignee_name, e.emp_code AS assignee_code, e.department AS assignee_dept
      FROM assets a
      LEFT JOIN employees e ON a.assigned_to_emp_id = e.id AND e.company_id = a.company_id
      WHERE a.company_id = ?`;
    const params = [cid];
    if (!isPriv(req)) {
      if (!myEmpId) return res.json({ assets: [] });
      query += ' AND a.assigned_to_emp_id = ?';
      params.push(myEmpId);
    }
    query += ' ORDER BY a.id DESC';
    const [rows] = await pool.query(query, params);
    res.json({ assets: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load assets.' });
  }
});

router.post('/assets', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { asset_code = '', name = '', category = 'Laptop', serial_number = '', assigned_to_emp_id = null, notes = '' } = req.body;
    if (!name.trim()) return res.status(400).json({ message: 'Asset name is required.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const code = (asset_code || '').trim().toUpperCase() || `AST-${Math.floor(1000 + Math.random() * 9000)}`;
    let assignee = assigned_to_emp_id ? Number(assigned_to_emp_id) : null;
    if (assignee) {
      const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [assignee, cid]);
      if (!empChk) return res.status(404).json({ message: 'Assigned employee not found in your company.' });
    }
    const status = assignee ? 'Assigned' : 'Available';
    const assignedDate = assignee ? new Date().toISOString().slice(0, 10) : null;
    const [ins] = await pool.query(
      `INSERT INTO assets (company_id, asset_code, name, category, serial_number, assigned_to_emp_id, assigned_date, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cid, code, name.trim(), category, (serial_number || '').trim() || null, assignee, assignedDate, status, (notes || '').trim() || null]
    );
    await logAudit(pool, req, { action: 'CREATE_ASSET', entityType: 'asset', entityId: ins.insertId, details: `${code} · ${name.trim()}` });
    res.status(201).json({ message: `Asset "${name.trim()}" (${code}) added.`, id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not add asset.' });
  }
});

router.put('/assets/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[existing]] = await pool.query('SELECT * FROM assets WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!existing) return res.status(404).json({ message: 'Asset not found.' });
    const assignee = req.body.assigned_to_emp_id ? Number(req.body.assigned_to_emp_id) : null;
    if (assignee) {
      const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [assignee, cid]);
      if (!empChk) return res.status(404).json({ message: 'Assigned employee not found in your company.' });
    }
    const nextStatus = req.body.status || (assignee ? 'Assigned' : 'Available');
    const assignedDate = assignee ? (existing.assigned_date || new Date().toISOString().slice(0, 10)) : null;
    await pool.query(
      'UPDATE assets SET assigned_to_emp_id = ?, assigned_date = ?, status = ? WHERE id = ? AND company_id = ?',
      [assignee, assignedDate, nextStatus, existing.id, cid]
    );
    await logAudit(pool, req, { action: 'UPDATE_ASSET', entityType: 'asset', entityId: existing.id, details: `${existing.asset_code} → ${nextStatus}` });
    res.json({ message: 'Asset assignment updated.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not update asset.' });
  }
});

router.delete('/assets/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM assets WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Asset deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete asset.' });
  }
});

/* ==================== 6. SALARY ADVANCE & LOANS ==================== */
router.get('/advances', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const myEmpId = await resolveMyEmpId(pool, req);
    let query = `
      SELECT sa.*, e.full_name AS employee_name, e.emp_code, e.department, e.salary
      FROM salary_advances sa
      JOIN employees e ON sa.employee_id = e.id AND e.company_id = sa.company_id
      WHERE sa.company_id = ?`;
    const params = [cid];
    if (!isPriv(req)) {
      if (!myEmpId) return res.json({ advances: [] });
      query += ' AND sa.employee_id = ?';
      params.push(myEmpId);
    }
    query += ' ORDER BY sa.id DESC';
    const [rows] = await pool.query(query, params);
    res.json({ advances: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load salary advances.' });
  }
});

router.post('/advances', async (req, res) => {
  try {
    const { employee_id = null, amount = 0, installments = 3, reason = '' } = req.body;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const targetEmpId = isPriv(req) && employee_id ? Number(employee_id) : await resolveMyEmpId(pool, req);
    if (!targetEmpId) return res.status(400).json({ message: 'Linked employee record is required.' });
    const amt = Number(amount);
    const inst = Math.min(24, Math.max(1, Number(installments) || 3));
    if (amt <= 0 || !reason.trim()) return res.status(400).json({ message: 'Valid amount and reason are required.' });
    const emi = Number((amt / inst).toFixed(2));
    const [ins] = await pool.query(
      `INSERT INTO salary_advances (company_id, employee_id, amount, reason, installments, monthly_deduction, remaining_amount, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')`,
      [cid, targetEmpId, amt, reason.trim(), inst, emi, amt]
    );
    await logAudit(pool, req, { action: 'REQUEST_ADVANCE', entityType: 'salary_advance', entityId: ins.insertId, details: `₹${amt} / ${inst} EMIs` });
    res.status(201).json({ message: `Salary advance request (₹${amt} in ${inst} EMIs) submitted.`, id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not submit advance request.' });
  }
});

router.put('/advances/:id/status', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { status, admin_remark = '' } = req.body;
    if (!['Pending', 'Approved', 'Rejected', 'Closed'].includes(status)) {
      return res.status(400).json({ message: 'Invalid advance status.' });
    }
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[adv]] = await pool.query('SELECT * FROM salary_advances WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!adv) return res.status(404).json({ message: 'Advance request not found.' });
    const nextRemaining = status === 'Closed' ? 0 : adv.remaining_amount;
    await pool.query(
      'UPDATE salary_advances SET status = ?, remaining_amount = ?, admin_remark = ? WHERE id = ? AND company_id = ?',
      [status, nextRemaining, (admin_remark || '').trim() || null, adv.id, cid]
    );
    await logAudit(pool, req, { action: 'UPDATE_ADVANCE_STATUS', entityType: 'salary_advance', entityId: adv.id, details: `₹${adv.amount} → ${status}` });
    res.json({ message: `Salary advance marked as ${status}.` });
  } catch (err) {
    res.status(500).json({ message: 'Could not update advance.' });
  }
});

module.exports = router;
