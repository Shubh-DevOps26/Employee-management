const express = require('express');
const { getPool } = require('../config/db');
const { requireAuth, hashPassword } = require('../utils/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(requireAuth());

const isPriv = (req) => ['admin', 'hr', 'super_admin'].includes(req.user.role);

/* ==================== 7. RECRUITMENT / ATS ==================== */
router.get('/jobs', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [jobs] = await pool.query(
      `SELECT j.*, (SELECT COUNT(*) FROM candidates c WHERE c.job_id = j.id AND c.company_id = j.company_id) AS candidate_count
       FROM job_openings j
       WHERE j.company_id = ?
       ORDER BY j.status ASC, j.id DESC`,
      [cid]
    );
    res.json({ jobs });
  } catch (err) {
    res.status(500).json({ message: 'Could not load job openings.' });
  }
});

router.post('/jobs', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { title = '', department = 'Engineering', employment_type = 'Full-Time', location = 'Hybrid', openings = 1, description = '' } = req.body;
    if (!title.trim()) return res.status(400).json({ message: 'Job title is required.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!empChk) return res.status(404).json({ message: 'Employee not found in your company.' });
    const [ins] = await pool.query(
      `INSERT INTO job_openings (company_id, title, department, employment_type, location, openings, description, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Open')`,
      [cid, title.trim(), department.trim(), employment_type, location.trim(), Math.max(1, Number(openings) || 1), (description || '').trim() || null]
    );
    await logAudit(pool, req, { action: 'CREATE_JOB', entityType: 'job_opening', entityId: ins.insertId, details: title.trim() });
    res.status(201).json({ message: `Job opening "${title.trim()}" published.`, id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not create job opening.' });
  }
});

router.put('/jobs/:id/status', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const status = req.body.status === 'Closed' ? 'Closed' : 'Open';
    const pool = getPool();
    await pool.query('UPDATE job_openings SET status = ? WHERE id = ? AND company_id = ?', [status, req.params.id, req.user.company_id || 1]);
    res.json({ message: `Job opening marked as ${status}.` });
  } catch (err) {
    res.status(500).json({ message: 'Could not update job.' });
  }
});

router.delete('/jobs/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM job_openings WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Job deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete job.' });
  }
});

router.get('/candidates', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [rows] = await pool.query(
      `SELECT c.*, j.title AS job_title, j.department AS job_dept
       FROM candidates c
       JOIN job_openings j ON c.job_id = j.id AND j.company_id = c.company_id
       WHERE c.company_id = ?
       ORDER BY c.id DESC`,
      [cid]
    );
    res.json({ candidates: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load candidates.' });
  }
});

router.post('/candidates', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { job_id, full_name = '', email = '', phone = '', experience = '1-3 yrs', notes = '' } = req.body;
    if (!job_id || !full_name.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({ message: 'Job, candidate name, and valid email are required.' });
    }
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[job]] = await pool.query('SELECT id FROM job_openings WHERE id = ? AND company_id = ?', [job_id, cid]);
    if (!job) return res.status(404).json({ message: 'Job opening not found.' });
    const [ins] = await pool.query(
      `INSERT INTO candidates (company_id, job_id, full_name, email, phone, experience, stage, notes)
       VALUES (?, ?, ?, ?, ?, ?, 'Applied', ?)`,
      [cid, job_id, full_name.trim(), email.trim().toLowerCase(), (phone || '').trim() || null, experience.trim(), (notes || '').trim() || null]
    );
    res.status(201).json({ message: 'Candidate added to pipeline.', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not add candidate.' });
  }
});

router.put('/candidates/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { stage, notes } = req.body;
    const valid = ['Applied', 'Screening', 'Interview', 'Offered', 'Hired', 'Rejected'];
    if (stage && !valid.includes(stage)) return res.status(400).json({ message: 'Invalid stage.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    await pool.query(
      'UPDATE candidates SET stage = COALESCE(?, stage), notes = COALESCE(?, notes) WHERE id = ? AND company_id = ?',
      [stage || null, notes !== undefined ? notes : null, req.params.id, cid]
    );
    res.json({ message: 'Candidate stage updated.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not update candidate.' });
  }
});

// 1-Click Hire: Converts Candidate -> Active Employee + User + Default Onboarding Checklist
router.post('/candidates/:id/hire', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { salary = 45000 } = req.body;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[cand]] = await pool.query(
      `SELECT c.*, j.title AS job_title, j.department AS job_dept
       FROM candidates c
       JOIN job_openings j ON c.job_id = j.id
       WHERE c.id = ? AND c.company_id = ?`,
      [req.params.id, cid]
    );
    if (!cand) return res.status(404).json({ message: 'Candidate not found.' });
    if (cand.hired_employee_id) return res.status(400).json({ message: 'Candidate has already been hired as an employee.' });

    const empCode = `EMP${Math.floor(100 + Math.random() * 899)}`;
    const [empIns] = await pool.query(
      `INSERT INTO employees (company_id, emp_code, full_name, email, phone, department, designation, salary, joining_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURDATE(), 'Active')`,
      [cid, empCode, cand.full_name, cand.email, cand.phone || '', cand.job_dept || 'Engineering', cand.job_title || 'Associate', Number(salary) || 45000]
    );
    const empId = empIns.insertId;

    await pool.query("UPDATE candidates SET stage = 'Hired', hired_employee_id = ? WHERE id = ? AND company_id = ?", [empId, cand.id, cid]);

    // Seed user account if email unused
    const [dupU] = await pool.query('SELECT id FROM users WHERE LOWER(email) = ?', [cand.email.toLowerCase()]);
    if (!dupU.length) {
      const { hash, salt } = hashPassword('Emp@123');
      const uname = `${cid}_${empCode.toLowerCase()}`;
      await pool.query(
        "INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, ?, 'employee')",
        [cid, empId, uname, cand.email.toLowerCase(), hash, salt]
      ).catch(() => { });
    }

    // Seed standard onboarding tasks
    const defaults = [
      ['Submit KYC & Government ID Documents', 'HR'],
      ['Sign Company NDA & Employment Agreement', 'Legal'],
      ['Provision Laptop, Email & Workspace Access', 'IT']
    ];
    for (const [taskTitle, cat] of defaults) {
      await pool.query(
        "INSERT INTO checklists (company_id, employee_id, checklist_type, task_title, category) VALUES (?, ?, 'Onboarding', ?, ?)",
        [cid, empId, taskTitle, cat]
      );
    }

    await logAudit(pool, req, { action: 'HIRE_CANDIDATE', entityType: 'employee', entityId: empId, details: `Hired ${cand.full_name} as ${cand.job_title} (${empCode})` });
    res.status(201).json({ message: `${cand.full_name} hired as ${empCode} with Onboarding checklist created!`, employee_id: empId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not complete hire.' });
  }
});

router.delete('/candidates/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM candidates WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Candidate deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete candidate.' });
  }
});

/* ==================== 8. ONBOARDING & OFFBOARDING CHECKLISTS ==================== */
router.get('/checklists', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    let query = `
      SELECT ch.*, e.full_name AS employee_name, e.emp_code, e.department
      FROM checklists ch
      JOIN employees e ON ch.employee_id = e.id AND e.company_id = ch.company_id
      WHERE ch.company_id = ?`;
    const params = [cid];
    if (!isPriv(req)) {
      if (!req.user.employee_id) return res.json({ checklists: [] });
      query += ' AND ch.employee_id = ?';
      params.push(req.user.employee_id);
    }
    query += ' ORDER BY ch.is_completed ASC, ch.id DESC';
    const [rows] = await pool.query(query, params);
    res.json({ checklists: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load checklists.' });
  }
});

router.post('/checklists', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { employee_id, checklist_type = 'Onboarding', task_title = '', category = 'HR', due_date = null } = req.body;
    if (!employee_id || !task_title.trim()) return res.status(400).json({ message: 'Employee and task title are required.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!empChk) return res.status(404).json({ message: 'Employee not found in your company.' });
    const [ins] = await pool.query(
      'INSERT INTO checklists (company_id, employee_id, checklist_type, task_title, category, due_date) VALUES (?, ?, ?, ?, ?, ?)',
      [cid, employee_id, checklist_type === 'Offboarding' ? 'Offboarding' : 'Onboarding', task_title.trim(), category.trim(), due_date || null]
    );
    res.status(201).json({ message: 'Checklist item added.', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not add checklist task.' });
  }
});

router.post('/checklists/template', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { employee_id, checklist_type = 'Onboarding' } = req.body;
    if (!employee_id) return res.status(400).json({ message: 'Select an employee first.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!empChk) return res.status(404).json({ message: 'Employee not found in your company.' });
    const type = checklist_type === 'Offboarding' ? 'Offboarding' : 'Onboarding';
    const items = type === 'Onboarding'
      ? [
        ['Collect ID Proof, PAN & Education Certificates', 'HR'],
        ['Sign Offer Letter, NDA & Code of Conduct', 'Legal'],
        ['Setup Laptop, Official Email & Workspace Access', 'IT'],
        ['Complete Team Orientation & Buddy Meet', 'Team']
      ]
      : [
        ['Knowledge Transfer & Project Handover Sign-Off', 'Team'],
        ['Collect Company Laptop, ID Card & Access Keys', 'IT'],
        ['Revoke System & SaaS Workspace Credentials', 'Security'],
        ['Process Full & Final Settlement + Experience Letter', 'Payroll']
      ];
    for (const [title, cat] of items) {
      await pool.query(
        'INSERT INTO checklists (company_id, employee_id, checklist_type, task_title, category) VALUES (?, ?, ?, ?, ?)',
        [cid, employee_id, type, title, cat]
      );
    }
    await logAudit(pool, req, { action: 'APPLY_CHECKLIST_TEMPLATE', entityType: 'checklist', entityId: employee_id, details: `${type} checklist (${items.length} items)` });
    res.status(201).json({ message: `Added ${items.length} ${type} tasks!` });
  } catch (err) {
    res.status(500).json({ message: 'Could not apply checklist template.' });
  }
});

router.put('/checklists/:id/toggle', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[item]] = await pool.query('SELECT * FROM checklists WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!item) return res.status(404).json({ message: 'Checklist item not found.' });
    if (!isPriv(req) && Number(item.employee_id) !== Number(req.user.employee_id)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    const nextDone = !item.is_completed;
    await pool.query(
      'UPDATE checklists SET is_completed = ?, completed_at = ? WHERE id = ? AND company_id = ?',
      [nextDone, nextDone ? new Date() : null, item.id, cid]
    );
    res.json({ is_completed: nextDone });
  } catch (err) {
    res.status(500).json({ message: 'Could not toggle checklist item.' });
  }
});

router.delete('/checklists/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM checklists WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Checklist item removed.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete item.' });
  }
});

/* ==================== 9. HOLIDAY CALENDAR & COMPANY POLICIES ==================== */
router.get('/holidays', async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT * FROM company_holidays WHERE company_id = ? ORDER BY holiday_date ASC',
      [req.user.company_id || 1]
    );
    res.json({ holidays: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load holidays.' });
  }
});

router.post('/holidays', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { title = '', holiday_date = '', holiday_type = 'Public' } = req.body;
    if (!title.trim() || !holiday_date) return res.status(400).json({ message: 'Holiday title and date are required.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!empChk) return res.status(404).json({ message: 'Employee not found in your company.' });
    const [ins] = await pool.query(
      'INSERT INTO company_holidays (company_id, title, holiday_date, holiday_type) VALUES (?, ?, ?, ?)',
      [cid, title.trim(), holiday_date, ['Public', 'Optional', 'Company'].includes(holiday_type) ? holiday_type : 'Public']
    );
    res.status(201).json({ message: `Holiday "${title.trim()}" added.`, id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not add holiday.' });
  }
});

router.delete('/holidays/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM company_holidays WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Holiday deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete holiday.' });
  }
});

router.get('/policies', async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT * FROM company_policies WHERE company_id = ? ORDER BY id DESC',
      [req.user.company_id || 1]
    );
    res.json({ policies: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load policies.' });
  }
});

router.post('/policies', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { title = '', category = 'General HR', summary = '', doc_url = '' } = req.body;
    if (!title.trim() || !summary.trim()) return res.status(400).json({ message: 'Policy title and summary are required.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[empChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!empChk) return res.status(404).json({ message: 'Employee not found in your company.' });
    const [ins] = await pool.query(
      'INSERT INTO company_policies (company_id, title, category, summary, doc_url) VALUES (?, ?, ?, ?, ?)',
      [cid, title.trim(), category.trim(), summary.trim(), (doc_url || '').trim() || null]
    );
    await logAudit(pool, req, { action: 'PUBLISH_POLICY', entityType: 'policy', entityId: ins.insertId, details: title.trim() });
    res.status(201).json({ message: `Policy "${title.trim()}" published.`, id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not publish policy.' });
  }
});

router.delete('/policies/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM company_policies WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id || 1]);
    res.json({ message: 'Policy deleted.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not delete policy.' });
  }
});

/* ==================== 10. HR HELPDESK / SUPPORT TICKETS ==================== */
router.get('/tickets', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    let query = `
      SELECT t.*, e.full_name AS employee_name, e.emp_code, e.department
      FROM support_tickets t
      JOIN employees e ON t.employee_id = e.id AND e.company_id = t.company_id
      WHERE t.company_id = ?`;
    const params = [cid];
    if (!isPriv(req)) {
      if (!req.user.employee_id) return res.json({ tickets: [] });
      query += ' AND t.employee_id = ?';
      params.push(req.user.employee_id);
    }
    query += ' ORDER BY FIELD(t.status, "Open", "In Progress", "Resolved", "Closed"), t.id DESC';
    const [rows] = await pool.query(query, params);
    res.json({ tickets: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not load support tickets.' });
  }
});

router.post('/tickets', async (req, res) => {
  try {
    const { subject = '', category = 'HR', priority = 'Medium', description = '', employee_id = null } = req.body;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const targetEmpId = isPriv(req) && employee_id ? Number(employee_id) : req.user.employee_id;
    if (!targetEmpId) return res.status(400).json({ message: 'Linked employee record is required to raise a ticket.' });
    if (!subject.trim() || !description.trim()) return res.status(400).json({ message: 'Subject and description are required.' });
    const [ins] = await pool.query(
      `INSERT INTO support_tickets (company_id, employee_id, subject, category, priority, description, status)
       VALUES (?, ?, ?, ?, ?, ?, 'Open')`,
      [cid, targetEmpId, subject.trim(), category, priority, description.trim()]
    );
    await logAudit(pool, req, {
      action: 'CREATE_TICKET',
      entityType: 'support_ticket',
      entityId: ins.insertId,
      details: `[${priority}] ${category}: ${subject.trim()}`
    });
    res.status(201).json({ message: 'Helpdesk ticket raised! HR/IT will respond soon.', id: ins.insertId });
  } catch (err) {
    res.status(500).json({ message: 'Could not create ticket.' });
  }
});

router.put('/tickets/:id', requireAuth(['admin', 'hr', 'super_admin']), async (req, res) => {
  try {
    const { status = 'In Progress', admin_reply = '' } = req.body;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[t]] = await pool.query('SELECT * FROM support_tickets WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!t) return res.status(404).json({ message: 'Ticket not found.' });
    const nextStatus = ['Open', 'In Progress', 'Resolved', 'Closed'].includes(status) ? status : t.status;
    const replier = req.user.full_name || req.user.role.toUpperCase();
    await pool.query(
      'UPDATE support_tickets SET status = ?, admin_reply = ?, replied_by_name = ? WHERE id = ? AND company_id = ?',
      [nextStatus, (admin_reply || '').trim() || t.admin_reply, replier, t.id, cid]
    );
    await pool.query(
      "INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, 'info', '/hr-suite?tab=tickets')",
      [cid, t.employee_id, `Ticket ${nextStatus}: ${t.subject}`, (admin_reply || '').trim() || `Ticket status changed to ${nextStatus}.`]
    ).catch(() => { });
    await logAudit(pool, req, { action: 'REPLY_TICKET', entityType: 'support_ticket', entityId: t.id, details: `${t.subject} → ${nextStatus}` });
    res.json({ message: `Ticket updated (${nextStatus}).` });
  } catch (err) {
    res.status(500).json({ message: 'Could not update ticket.' });
  }
});

/* ==================== 11. ACTIVITY AUDIT LOGS (ADMIN ONLY) ==================== */
router.get('/audit-logs', requireAuth(['admin', 'super_admin']), async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const q = String(req.query.q || '').trim();
    const entity = String(req.query.entity || '').trim();
    let sql = 'SELECT * FROM audit_logs WHERE company_id = ?';
    const params = [cid];
    if (entity) { sql += ' AND entity_type = ?'; params.push(entity); }
    if (q) {
      sql += ' AND (actor_name LIKE ? OR action LIKE ? OR details LIKE ?)';
      const like = `%${q}%`;
      params.push(like, like, like);
    }
    sql += ' ORDER BY id DESC LIMIT 150';
    const [logs] = await pool.query(sql, params);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ message: 'Could not load audit logs.' });
  }
});

module.exports = router;
