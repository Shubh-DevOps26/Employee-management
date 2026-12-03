const express = require('express');
const { getPool } = require('../config/db');
const { requireAuth } = require('../utils/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(requireAuth(['admin', 'hr', 'super_admin']));

function getTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function notifyEmployee(pool, companyId, employeeId, title, message) {
  try {
    await pool.query(
      `INSERT INTO notifications (company_id, employee_id, title, message, type)
       VALUES (?, ?, ?, ?, 'leave')`,
      [companyId, employeeId, title, message]
    );
  } catch (_) {}
}

// GET /api/leaves/stats
router.get('/stats', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id;
    const today = getTodayStr();

    const [[stats]] = await pool.query(`
      SELECT 
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END), 0) AS pending,
        COALESCE(SUM(CASE WHEN status = 'Approved' THEN 1 ELSE 0 END), 0) AS approved,
        COALESCE(SUM(CASE WHEN status = 'Rejected' THEN 1 ELSE 0 END), 0) AS rejected,
        COALESCE(SUM(CASE WHEN status = 'Approved' THEN days ELSE 0 END), 0) AS approved_days
      FROM leaves
      WHERE company_id = ?
    `, [cid]);

    const [[todayRow]] = await pool.query(
      `SELECT COUNT(DISTINCT employee_id) AS on_leave_today
       FROM leaves
       WHERE company_id = ? AND status = 'Approved' AND ? BETWEEN start_date AND end_date`,
      [cid, today]
    );

    const [byType] = await pool.query(`
      SELECT leave_type,
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN status = 'Approved' THEN days ELSE 0 END), 0) AS approved_days,
             COALESCE(SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END), 0) AS pending_count
      FROM leaves
      WHERE company_id = ?
      GROUP BY leave_type
      ORDER BY total DESC
    `, [cid]);

    const [byDept] = await pool.query(`
      SELECT e.department,
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN l.status = 'Approved' THEN l.days ELSE 0 END), 0) AS approved_days,
             COALESCE(SUM(CASE WHEN l.status = 'Pending' THEN 1 ELSE 0 END), 0) AS pending_count
      FROM leaves l
      JOIN employees e ON l.employee_id = e.id
      WHERE l.company_id = ?
      GROUP BY e.department
      ORDER BY approved_days DESC, total DESC
    `, [cid]);

    res.json({
      total: Number(stats?.total) || 0,
      pending: Number(stats?.pending) || 0,
      approved: Number(stats?.approved) || 0,
      rejected: Number(stats?.rejected) || 0,
      approved_days: Number(stats?.approved_days) || 0,
      on_leave_today: Number(todayRow?.on_leave_today) || 0,
      by_type: byType || [],
      by_department: byDept || []
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch leave statistics.' });
  }
});

// GET /api/leaves/balance/:employeeId?start_date=&end_date=&exclude_id=
router.get('/balance/:employeeId', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id;
    const empId = Number(req.params.employeeId);
    if (!empId) return res.status(400).json({ message: 'Invalid employee ID.' });

    const [[emp]] = await pool.query(
      'SELECT id, emp_code, full_name, department, designation, avatar FROM employees WHERE id = ? AND company_id = ?',
      [empId, cid]
    );
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });

    const [apps] = await pool.query(
      `SELECT id, leave_type, start_date, end_date, days, status
       FROM leaves
       WHERE company_id = ? AND employee_id = ? AND YEAR(start_date) = YEAR(CURDATE())`,
      [cid, empId]
    );

    const totalAllowance = 18;
    const casualAllowance = 6;
    const sickAllowance = 6;
    const paidAllowance = 6;

    let casualUsed = 0, sickUsed = 0, paidUsed = 0, pendingDays = 0;
    apps.forEach(a => {
      const d = Number(a.days) || 1;
      if (a.status === 'Approved') {
        if (a.leave_type === 'Casual Leave') casualUsed += d;
        else if (a.leave_type === 'Sick Leave') sickUsed += d;
        else if (a.leave_type !== 'Unpaid Leave') paidUsed += d;
      } else if (a.status === 'Pending') {
        pendingDays += d;
      }
    });

    const totalUsed = casualUsed + sickUsed + paidUsed;
    let teamOverlaps = [];

    const { start_date = '', end_date = '', exclude_id = '' } = req.query;
    if (start_date && end_date) {
      const params = [cid, emp.department, empId, end_date, start_date];
      let excludeClause = '';
      if (exclude_id) {
        excludeClause = 'AND l.id != ?';
        params.push(Number(exclude_id));
      }
      const [overlaps] = await pool.query(
        `SELECT l.id, l.leave_type, l.start_date, l.end_date, l.days, l.status,
                e.id AS employee_id, e.full_name, e.emp_code, e.designation, e.avatar
         FROM leaves l
         JOIN employees e ON l.employee_id = e.id
         WHERE l.company_id = ?
           AND e.department = ?
           AND l.employee_id != ?
           AND l.status IN ('Approved', 'Pending')
           AND l.start_date <= ?
           AND l.end_date >= ?
           ${excludeClause}
         ORDER BY l.start_date ASC`,
        params
      );
      teamOverlaps = overlaps || [];
    }

    res.json({
      employee: emp,
      balance: {
        total: totalAllowance,
        used: totalUsed,
        pending: pendingDays,
        remaining: Math.max(0, totalAllowance - totalUsed),
        breakdown: [
          { type: 'Casual Leave', total: casualAllowance, used: casualUsed, remaining: Math.max(0, casualAllowance - casualUsed) },
          { type: 'Sick Leave', total: sickAllowance, used: sickUsed, remaining: Math.max(0, sickAllowance - sickUsed) },
          { type: 'Paid Leave', total: paidAllowance, used: paidUsed, remaining: Math.max(0, paidAllowance - paidUsed) }
        ]
      },
      teamOverlaps
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not calculate leave balance.' });
  }
});

// GET /api/leaves/calendar?month=YYYY-MM
router.get('/calendar', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id;
    const today = getTodayStr();
    const month = String(req.query.month || today.slice(0, 7)).slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    if (!y || !m) return res.status(400).json({ message: 'Invalid month format (YYYY-MM).' });

    const monthStart = `${month}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    const monthEnd = `${month}-${String(lastDay).padStart(2, '0')}`;

    const [events] = await pool.query(
      `SELECT l.id, l.employee_id, l.leave_type, l.start_date, l.end_date, l.days, l.status, l.reason,
              e.emp_code, e.full_name, e.department, e.designation, e.avatar
       FROM leaves l
       JOIN employees e ON l.employee_id = e.id
       WHERE l.company_id = ?
         AND l.status IN ('Approved', 'Pending')
         AND l.start_date <= ?
         AND l.end_date >= ?
       ORDER BY l.start_date ASC, e.full_name ASC`,
      [cid, monthEnd, monthStart]
    );

    const [onLeaveToday] = await pool.query(
      `SELECT l.id, l.employee_id, l.leave_type, l.start_date, l.end_date, l.days, l.reason,
              e.emp_code, e.full_name, e.department, e.designation, e.avatar
       FROM leaves l
       JOIN employees e ON l.employee_id = e.id
       WHERE l.company_id = ? AND l.status = 'Approved' AND ? BETWEEN l.start_date AND l.end_date
       ORDER BY e.full_name ASC`,
      [cid, today]
    );

    res.json({ month, today, events, onLeaveToday });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch leave calendar.' });
  }
});

// GET /api/leaves?status=&employee_id=&leave_type=&month=&department=&search=
router.get('/', async (req, res) => {
  try {
    const {
      status = '',
      employee_id = '',
      leave_type = '',
      month = '',
      department = '',
      search = ''
    } = req.query;
    const pool = getPool();
    const cid = req.user.company_id;
    const where = ['l.company_id = ?'];
    const params = [cid];

    if (status.trim()) {
      where.push('l.status = ?');
      params.push(status.trim());
    }
    if (employee_id.trim()) {
      where.push('l.employee_id = ?');
      params.push(employee_id.trim());
    }
    if (leave_type.trim()) {
      where.push('l.leave_type = ?');
      params.push(leave_type.trim());
    }
    if (department.trim()) {
      where.push('e.department = ?');
      params.push(department.trim());
    }
    if (/^\d{4}-\d{2}$/.test(month.trim())) {
      const [y, m] = month.trim().split('-').map(Number);
      const mStart = `${month.trim()}-01`;
      const mEnd = `${month.trim()}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
      where.push('l.start_date <= ? AND l.end_date >= ?');
      params.push(mEnd, mStart);
    }
    if (search.trim()) {
      where.push('(LOWER(e.full_name) LIKE ? OR LOWER(e.emp_code) LIKE ? OR LOWER(l.reason) LIKE ?)');
      const pat = `%${search.trim().toLowerCase()}%`;
      params.push(pat, pat, pat);
    }

    const whereClause = 'WHERE ' + where.join(' AND ');
    const sql = `
      SELECT l.id, l.employee_id, l.leave_type, l.start_date, l.end_date, l.days,
             l.reason, l.status, l.admin_remark, l.created_at,
             e.emp_code, e.full_name, e.department, e.designation, e.avatar, e.email, e.phone
      FROM leaves l
      JOIN employees e ON l.employee_id = e.id
      ${whereClause}
      ORDER BY CASE WHEN l.status = 'Pending' THEN 0 ELSE 1 END, l.id DESC
    `;

    const [rows] = await pool.query(sql, params);
    res.json({ leaves: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch leave records.' });
  }
});

// POST /api/leaves  (Apply Leave)
router.post('/', async (req, res) => {
  try {
    const {
      employee_id,
      leave_type,
      start_date,
      end_date,
      reason,
      status = 'Pending',
      admin_remark = ''
    } = req.body;
    const errors = {};

    if (!employee_id) errors.employee_id = 'Please select an employee.';
    if (!leave_type) errors.leave_type = 'Please select a leave type.';
    if (!start_date) errors.start_date = 'Select start date.';
    if (!end_date) errors.end_date = 'Select end date.';
    if (!reason || reason.trim().length < 3) errors.reason = 'Please provide a valid reason (min 3 chars).';

    if (start_date && end_date) {
      const s = new Date(start_date);
      const e = new Date(end_date);
      if (isNaN(s) || isNaN(e) || e < s) {
        errors.end_date = 'End date cannot be earlier than start date.';
      }
    }

    if (Object.keys(errors).length) {
      return res.status(400).json({ message: 'Please correct the errors.', errors });
    }

    const pool = getPool();
    const cid = req.user.company_id;
    const [emp] = await pool.query('SELECT id, full_name FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!emp.length) {
      return res.status(404).json({ message: 'Selected employee does not exist in your company.' });
    }

    const [existingOverlap] = await pool.query(
      `SELECT id, start_date, end_date, status
       FROM leaves
       WHERE company_id = ? AND employee_id = ? AND status IN ('Pending', 'Approved')
         AND start_date <= ? AND end_date >= ?
       LIMIT 1`,
      [cid, employee_id, end_date, start_date]
    );
    if (existingOverlap.length) {
      const ex = existingOverlap[0];
      return res.status(400).json({
        message: `${emp[0].full_name} already has a ${ex.status.toLowerCase()} leave overlapping ${String(ex.start_date).slice(0, 10)} to ${String(ex.end_date).slice(0, 10)}.`
      });
    }

    const s = new Date(start_date);
    const e = new Date(end_date);
    const days = Math.round((e - s) / 864e5) + 1;
    const initialStatus = ['Pending', 'Approved'].includes(status) ? status : 'Pending';

    const [result] = await pool.query(
      `INSERT INTO leaves (company_id, employee_id, leave_type, start_date, end_date, days, reason, status, admin_remark)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cid, employee_id, leave_type, start_date, end_date, days, reason.trim(), initialStatus, admin_remark.trim() || null]
    );

    const notifTitle = initialStatus === 'Approved' ? 'Leave Pre-Approved' : 'Leave Submitted';
    const notifMsg = initialStatus === 'Approved'
      ? `HR has logged and approved your ${leave_type} (${days} day${days > 1 ? 's' : ''}: ${start_date} to ${end_date}).`
      : `A ${leave_type} request for ${days} day${days > 1 ? 's' : ''} (${start_date} to ${end_date}) has been submitted.`;
    await notifyEmployee(pool, cid, employee_id, notifTitle, notifMsg);

    res.status(201).json({
      message: `Leave ${initialStatus === 'Approved' ? 'approved & logged' : 'applied'} successfully for ${emp[0].full_name} (${days} day${days > 1 ? 's' : ''}).`,
      id: result.insertId
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not apply leave.' });
  }
});

// PUT /api/leaves/bulk-status
router.put('/bulk-status', async (req, res) => {
  try {
    const { ids = [], status, admin_remark = '' } = req.body;
    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ message: 'Select at least one leave request.' });
    }
    if (!['Approved', 'Rejected'].includes(status)) {
      return res.status(400).json({ message: "Status must be 'Approved' or 'Rejected'." });
    }

    const cleanIds = ids.map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!cleanIds.length) {
      return res.status(400).json({ message: 'Invalid leave IDs provided.' });
    }

    const pool = getPool();
    const cid = req.user.company_id;
    const placeholders = cleanIds.map(() => '?').join(',');
    const [targetLeaves] = await pool.query(
      `SELECT id, employee_id, leave_type, start_date, end_date, days FROM leaves WHERE company_id = ? AND id IN (${placeholders})`,
      [cid, ...cleanIds]
    );

    if (!targetLeaves.length) {
      return res.status(404).json({ message: 'No matching leave records found.' });
    }

    const remarkText = admin_remark.trim() || null;
    await pool.query(
      `UPDATE leaves SET status = ?, admin_remark = ? WHERE company_id = ? AND id IN (${placeholders})`,
      [status, remarkText, cid, ...cleanIds]
    );

    const remarkSuffix = remarkText ? ` Remark: ${remarkText}` : '';
    for (const lv of targetLeaves) {
      await notifyEmployee(
        pool,
        cid,
        lv.employee_id,
        `Leave ${status}`,
        `Your ${lv.leave_type} (${String(lv.start_date).slice(0, 10)} to ${String(lv.end_date).slice(0, 10)}) has been ${status.toLowerCase()}.${remarkSuffix}`
      );
    }

    res.json({
      message: `${targetLeaves.length} leave application${targetLeaves.length > 1 ? 's' : ''} ${status.toLowerCase()} successfully.`,
      updatedCount: targetLeaves.length
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update leave statuses.' });
  }
});

// PUT /api/leaves/:id/status
router.put('/:id/status', async (req, res) => {
  try {
    const { status, admin_remark = '' } = req.body;
    if (!['Approved', 'Rejected'].includes(status)) {
      return res.status(400).json({ message: "Status must be 'Approved' or 'Rejected'." });
    }

    const pool = getPool();
    const cid = req.user.company_id;
    const [[leaveRow]] = await pool.query(
      'SELECT id, employee_id, leave_type, start_date, end_date, days FROM leaves WHERE id = ? AND company_id = ?',
      [req.params.id, cid]
    );

    if (!leaveRow) {
      return res.status(404).json({ message: 'Leave record not found.' });
    }

    const remarkText = admin_remark.trim() || null;
    await pool.query(
      'UPDATE leaves SET status = ?, admin_remark = ? WHERE id = ? AND company_id = ?',
      [status, remarkText, req.params.id, cid]
    );

    const remarkSuffix = remarkText ? ` Remark: ${remarkText}` : '';
    await notifyEmployee(
      pool,
      cid,
      leaveRow.employee_id,
      `Leave ${status}`,
      `Your ${leaveRow.leave_type} request (${String(leaveRow.start_date).slice(0, 10)} to ${String(leaveRow.end_date).slice(0, 10)}) has been ${status.toLowerCase()}.${remarkSuffix}`
    );

    await logAudit(pool, req, { action: `LEAVE_${status.toUpperCase()}`, entityType: 'leave', entityId: req.params.id, details: `${leaveRow.leave_type} (${leaveRow.days}d)` });
    res.json({ message: `Leave application ${status.toLowerCase()} successfully.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update leave status.' });
  }
});

// DELETE /api/leaves/:id
router.delete('/:id', async (req, res) => {
  try {
    const pool = getPool();
    const [result] = await pool.query('DELETE FROM leaves WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id]);
    if (!result.affectedRows) {
      return res.status(404).json({ message: 'Leave record not found.' });
    }
    res.json({ message: 'Leave record deleted.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not delete leave record.' });
  }
});

module.exports = router;
