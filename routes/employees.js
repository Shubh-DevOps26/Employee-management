const express = require('express');
const path = require('path');
const fs = require('fs');
const { getPool } = require('../config/db');
const { appendEmployeeToFile } = require('../utils/fileLogger');
const { saveDocument } = require('../utils/documentStorage');
const { requireAuth } = require('../utils/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(requireAuth(['admin', 'hr', 'super_admin']));
const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'avatars');

async function processAvatar(avatarInput, oldAvatar = null) {
  if (!avatarInput || typeof avatarInput !== 'string') {
    return oldAvatar;
  }
  if (avatarInput === 'REMOVE' || avatarInput.trim() === '') {
    return null;
  }
  if (avatarInput.startsWith('/uploads/avatars/')) {
    return avatarInput;
  }
  const match = avatarInput.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
  if (match) {
    await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
    let ext = match[1].toLowerCase();
    if (ext === 'jpeg') ext = 'jpg';
    if (ext === 'svg+xml') ext = 'svg';
    const filename = `avatar_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
    const filePath = path.join(UPLOAD_DIR, filename);
    const buffer = Buffer.from(match[2], 'base64');
    await fs.promises.writeFile(filePath, buffer);
    return `/uploads/avatars/${filename}`;
  }
  return oldAvatar;
}

function validate(body) {
  const e = {};
  const validGenders = ['Male', 'Female', 'Other'];
  const validStatuses = ['Active', 'Probation', 'Resigned', 'Terminated'];

  const d = {
    emp_code: (body.emp_code || '').trim().toUpperCase(),
    full_name: (body.full_name || '').trim(),
    email: (body.email || '').trim().toLowerCase(),
    phone: (body.phone || '').trim(),
    department: (body.department || '').trim(),
    designation: (body.designation || '').trim(),
    gender: (body.gender || '').trim(),
    dob: (body.dob || '').trim() || null,
    salary: body.salary,
    joining_date: (body.joining_date || '').trim(),
    status: validStatuses.includes(body.status) ? body.status : 'Active',
    exit_date: (body.exit_date || '').trim() || null,
    avatar: (body.avatar || '').trim(),

    // Personal & Emergency Contact
    marital_status: (body.marital_status || '').trim() || null,
    blood_group: (body.blood_group || '').trim() || null,
    emergency_contact_name: (body.emergency_contact_name || '').trim() || null,
    emergency_contact_relation: (body.emergency_contact_relation || '').trim() || null,
    emergency_contact_phone: (body.emergency_contact_phone || '').trim() || null,

    // Address
    current_address: (body.current_address || '').trim() || null,
    permanent_address: (body.permanent_address || '').trim() || null,
    city: (body.city || '').trim() || null,
    state: (body.state || '').trim() || null,
    pincode: (body.pincode || '').trim() || null,

    // Bank Details
    bank_name: (body.bank_name || '').trim() || null,
    account_holder: (body.account_holder || '').trim() || null,
    account_number: (body.account_number || '').trim() || null,
    ifsc_code: (body.ifsc_code || '').trim().toUpperCase() || null,
    branch_name: (body.branch_name || '').trim() || null,

    // Hierarchy / Reporting Manager
    manager_id: body.manager_id ? Number(body.manager_id) : null
  };

  if (!/^[A-Z0-9-]{3,20}$/.test(d.emp_code)) e.emp_code = 'Employee ID: 3-20 letters/numbers (e.g. EMP101).';
  if (d.full_name.length < 3) e.full_name = 'Name must be at least 3 characters.';
  if (!emailRegex.test(d.email)) e.email = 'Enter a valid email.';
  if (!/^[0-9]{10}$/.test(d.phone)) e.phone = 'Phone must be 10 digits.';
  if (!d.department) e.department = 'Select a department.';
  if (d.designation.length < 2) e.designation = 'Enter designation.';
  if (!d.gender || !validGenders.includes(d.gender)) e.gender = 'Please select a gender (Male, Female, or Other).';
  const sal = Number(d.salary);
  if (!(sal > 0) || sal > 99999999) e.salary = 'Enter a valid salary.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.joining_date)) e.joining_date = 'Select joining date.';
  if (d.dob && !/^\d{4}-\d{2}-\d{2}$/.test(d.dob)) e.dob = 'Select a valid birth date.';
  d.salary = sal;

  return { data: d, errors: e };
}

// Helper for upcoming dates (within next 30 days)
function getDaysUntil(dateStr) {
  if (!dateStr) return null;
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let target = new Date(today.getFullYear(), m - 1, d);
  let nextYear = today.getFullYear();
  if (target < today) {
    nextYear = today.getFullYear() + 1;
    target = new Date(nextYear, m - 1, d);
  }
  const diffDays = Math.round((target - today) / 864e5);
  return { diffDays, targetYear: nextYear, day: d, month: m };
}

const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

// GET /api/employees?q=&department=&status=
router.get('/', async (req, res) => {
  try {
    const { q = '', department = '', status = '' } = req.query;
    const cid = req.user.company_id;
    const where = ['e.company_id = ?'];
    const params = [cid];
    if (q.trim()) {
      where.push('(e.full_name LIKE ? OR e.emp_code LIKE ? OR e.email LIKE ? OR e.designation LIKE ?)');
      const like = `%${q.trim()}%`;
      params.push(like, like, like, like);
    }
    if (department.trim()) {
      where.push('e.department = ?');
      params.push(department.trim());
    }
    if (status.trim()) {
      where.push('e.status = ?');
      params.push(status.trim());
    }
    const sql = `
      SELECT e.*, m.full_name AS manager_name, m.emp_code AS manager_code
      FROM employees e
      LEFT JOIN employees m ON e.manager_id = m.id AND m.company_id = e.company_id
      WHERE ${where.join(' AND ')}
      ORDER BY e.id DESC
    `;
    const [rows] = await getPool().query(sql, params);
    res.json({ employees: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch employees.' });
  }
});

// GET /api/employees/org-chart  (Reporting Hierarchy)
router.get('/org-chart', async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(`
      SELECT e.id, e.emp_code, e.full_name, e.email, e.phone, e.department,
             e.designation, e.gender, e.salary, e.joining_date, e.status, e.avatar,
             e.manager_id, m.full_name AS manager_name, m.emp_code AS manager_code
      FROM employees e
      LEFT JOIN employees m ON e.manager_id = m.id AND m.company_id = e.company_id
      WHERE e.company_id = ? AND e.status IN ('Active', 'Probation')
      ORDER BY e.department, e.full_name
    `, [req.user.company_id]);

    // Build hierarchy
    const empMap = {};
    rows.forEach(r => {
      empMap[r.id] = { ...r, children: [], directReportsCount: 0 };
    });

    const roots = [];
    rows.forEach(r => {
      if (r.manager_id && empMap[r.manager_id] && r.manager_id !== r.id) {
        empMap[r.manager_id].children.push(empMap[r.id]);
        empMap[r.manager_id].directReportsCount++;
      } else {
        roots.push(empMap[r.id]);
      }
    });

    res.json({ roots, all: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch org chart.' });
  }
});

// POST /api/employees/bulk-import  (Bulk Excel/CSV Import)
router.post('/bulk-import', async (req, res) => {
  try {
    const { employees: list = [], updateExisting = false } = req.body;
    if (!Array.isArray(list) || !list.length) {
      return res.status(400).json({ message: 'No employee records provided in import payload.' });
    }

    const pool = getPool();
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const errors = [];

    const validStatuses = ['Active', 'Probation', 'Resigned', 'Terminated'];
    const validGenders = ['Male', 'Female', 'Other'];

    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      const rowNum = i + 2; // considering header is line 1

      const empCode = String(row.emp_code || row.emp_id || row['Employee ID'] || row['Emp ID'] || '').trim().toUpperCase();
      const fullName = String(row.full_name || row.name || row['Full Name'] || row['Name'] || '').trim();
      const email = String(row.email || row['Email'] || '').trim().toLowerCase();
      const phone = String(row.phone || row.mobile || row['Phone'] || row['Phone Number'] || '').replace(/[^0-9]/g, '');
      const department = String(row.department || row.dept || row['Department'] || 'General').trim();
      const designation = String(row.designation || row.role || row['Designation'] || 'Staff').trim();
      const rawGender = String(row.gender || row['Gender'] || 'Male').trim();
      const gender = validGenders.includes(rawGender) ? rawGender : 'Male';
      const salary = Number(row.salary || row['Salary'] || row['Monthly Salary'] || 0);

      // Date parsing
      let rawJoining = row.joining_date || row['Joining Date'] || new Date().toISOString().slice(0, 10);
      if (typeof rawJoining === 'number') {
        // Excel serial date number conversion
        const d = new Date((rawJoining - 25569) * 86400 * 1000);
        rawJoining = d.toISOString().slice(0, 10);
      }
      const joiningDate = String(rawJoining).slice(0, 10);

      const rawStatus = String(row.status || row['Status'] || 'Active').trim();
      const status = validStatuses.includes(rawStatus) ? rawStatus : 'Active';

      // Validation
      if (!empCode || !fullName || !email) {
        errors.push(`Row ${rowNum}: Employee ID, Name, and Email are required.`);
        skipped++;
        continue;
      }
      if (!emailRegex.test(email)) {
        errors.push(`Row ${rowNum}: Invalid email (${email}).`);
        skipped++;
        continue;
      }

      // Check duplicates within this company
      const cid = req.user.company_id;
      const [existing] = await pool.query(
        'SELECT id FROM employees WHERE company_id = ? AND (emp_code = ? OR email = ?)',
        [cid, empCode, email]
      );

      const empRecord = {
        emp_code: empCode,
        full_name: fullName,
        email,
        phone: phone.slice(-10) || '9876543210',
        department,
        designation,
        gender,
        dob: row.dob ? String(row.dob).slice(0, 10) : null,
        salary: salary > 0 ? salary : 30000,
        joining_date: joiningDate,
        status,
        exit_date: row.exit_date ? String(row.exit_date).slice(0, 10) : null,
        marital_status: row.marital_status || null,
        blood_group: row.blood_group || null,
        emergency_contact_name: row.emergency_contact_name || null,
        emergency_contact_relation: row.emergency_contact_relation || null,
        emergency_contact_phone: row.emergency_contact_phone || null,
        current_address: row.current_address || null,
        permanent_address: row.permanent_address || null,
        city: row.city || null,
        state: row.state || null,
        pincode: row.pincode || null,
        bank_name: row.bank_name || null,
        account_holder: row.account_holder || fullName,
        account_number: row.account_number || null,
        ifsc_code: row.ifsc_code ? String(row.ifsc_code).toUpperCase() : null,
        branch_name: row.branch_name || null
      };

      if (existing.length) {
        if (updateExisting) {
          await pool.query(`
            UPDATE employees SET
              full_name = ?, phone = ?, department = ?, designation = ?,
              gender = ?, salary = ?, status = ?
            WHERE id = ? AND company_id = ?
          `, [empRecord.full_name, empRecord.phone, empRecord.department, empRecord.designation,
              empRecord.gender, empRecord.salary, empRecord.status, existing[0].id, cid]);
          updated++;
        } else {
          skipped++;
        }
      } else {
        const [, dbRes] = await Promise.all([
          appendEmployeeToFile(empRecord),
          pool.query(`
            INSERT INTO employees
              (company_id, emp_code, full_name, email, phone, department, designation, gender, dob, salary, joining_date, status, exit_date,
               marital_status, blood_group, emergency_contact_name, emergency_contact_relation, emergency_contact_phone,
               current_address, permanent_address, city, state, pincode, bank_name, account_holder, account_number, ifsc_code, branch_name)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [
            cid, empRecord.emp_code, empRecord.full_name, empRecord.email, empRecord.phone,
            empRecord.department, empRecord.designation, empRecord.gender, empRecord.dob,
            empRecord.salary, empRecord.joining_date, empRecord.status, empRecord.exit_date,
            empRecord.marital_status, empRecord.blood_group, empRecord.emergency_contact_name,
            empRecord.emergency_contact_relation, empRecord.emergency_contact_phone,
            empRecord.current_address, empRecord.permanent_address, empRecord.city,
            empRecord.state, empRecord.pincode, empRecord.bank_name, empRecord.account_holder,
            empRecord.account_number, empRecord.ifsc_code, empRecord.branch_name
          ])
        ]);

        const newEmpId = dbRes && dbRes[0] ? dbRes[0].insertId : null;
        if (newEmpId) {
          try {
            const { hashPassword } = require('../utils/auth');
            const { hash, salt } = hashPassword('Emp@123');
            const username = `${cid}_${empRecord.emp_code.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
            await pool.query(
              "INSERT IGNORE INTO users (company_id, employee_id, username, email, full_name, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, ?, ?, 'employee')",
              [cid, newEmpId, username, empRecord.email, empRecord.full_name, hash, salt]
            );
            await pool.query(
              "INSERT INTO notifications (company_id, employee_id, title, message, type) VALUES (?, ?, ?, ?, 'info')",
              [cid, newEmpId, 'Welcome to Employee Portal', `Welcome ${empRecord.full_name}! Your self-service portal is active. You can check-in, apply leaves, and view payslips here. Default password is Emp@123.`]
            );
          } catch (_) {}
        }
        imported++;
      }
    }

    res.json({
      message: `Bulk import completed: ${imported} added, ${updated} updated, ${skipped} skipped.`,
      imported,
      updated,
      skipped,
      errors
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error processing bulk import.' });
  }
});

// GET /api/employees/stats
router.get('/stats', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id;
    const { start_date = '', end_date = '' } = req.query;

    // 1. Overall Headcount & Salary Totals
    const [[totals]] = await pool.query(`
      SELECT 
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN status IN ('Active', 'Probation') THEN 1 ELSE 0 END), 0) AS active_total,
        COALESCE(SUM(CASE WHEN status = 'Probation' THEN 1 ELSE 0 END), 0) AS probation_total,
        COALESCE(SUM(CASE WHEN status IN ('Resigned', 'Terminated') THEN 1 ELSE 0 END), 0) AS departed_total,
        COALESCE(AVG(CASE WHEN status IN ('Active', 'Probation') THEN salary ELSE NULL END), 0) AS avg_salary,
        COALESCE(SUM(CASE WHEN status IN ('Active', 'Probation') THEN salary ELSE 0 END), 0) AS total_salary
      FROM employees
      WHERE company_id = ?
    `, [cid]);

    // 2. Gender Ratio Breakdown
    const [[genderStats]] = await pool.query(`
      SELECT 
        COALESCE(SUM(CASE WHEN gender = 'Male' THEN 1 ELSE 0 END), 0) AS male,
        COALESCE(SUM(CASE WHEN gender = 'Female' THEN 1 ELSE 0 END), 0) AS female,
        COALESCE(SUM(CASE WHEN gender = 'Other' THEN 1 ELSE 0 END), 0) AS other,
        COUNT(*) AS total_count
      FROM employees
      WHERE company_id = ?
    `, [cid]);

    const gTotal = genderStats.total_count || 1;
    const genderRatio = {
      male: Number(genderStats.male),
      female: Number(genderStats.female),
      other: Number(genderStats.other),
      malePct: Math.round((Number(genderStats.male) / gTotal) * 100),
      femalePct: Math.round((Number(genderStats.female) / gTotal) * 100),
      otherPct: Math.round((Number(genderStats.other) / gTotal) * 100)
    };

    // 3. Department-wise Headcount & Salary
    const [byDept] = await pool.query(`
      SELECT 
        department,
        COUNT(*) AS total_count,
        COALESCE(SUM(CASE WHEN status IN ('Active', 'Probation') THEN 1 ELSE 0 END), 0) AS active_count,
        ROUND(COALESCE(AVG(salary), 0)) AS avg_salary,
        ROUND(COALESCE(SUM(salary), 0)) AS total_salary
      FROM employees
      WHERE company_id = ?
      GROUP BY department
      ORDER BY total_count DESC
    `, [cid]);

    const departments = byDept.map(d => ({
      department: d.department,
      count: Number(d.total_count) || 0,
      total_count: Number(d.total_count) || 0,
      active_count: Number(d.active_count) || 0,
      avg_salary: Number(d.avg_salary) || 0,
      total_salary: Number(d.total_salary) || 0
    }));

    // 4. Joining Trend (With optional date range filter)
    const trendParams = [cid];
    let trendWhere = 'WHERE company_id = ?';
    if (start_date && end_date) {
      trendWhere += ' AND joining_date >= ? AND joining_date <= ?';
      trendParams.push(start_date, end_date);
    } else if (start_date) {
      trendWhere += ' AND joining_date >= ?';
      trendParams.push(start_date);
    } else if (end_date) {
      trendWhere += ' AND joining_date <= ?';
      trendParams.push(end_date);
    }

    const [rawTrend] = await pool.query(`
      SELECT 
        DATE_FORMAT(joining_date, '%Y-%m') AS ym,
        COUNT(*) AS joiners,
        COALESCE(SUM(salary), 0) AS added_payroll
      FROM employees
      ${trendWhere}
      GROUP BY ym
      ORDER BY ym ASC
    `, trendParams);

    let cumulativeHeadcount = 0;
    const joiningTrend = rawTrend.map(t => {
      const j = Number(t.joiners) || 0;
      cumulativeHeadcount += j;
      return {
        ym: t.ym,
        month: t.ym,
        joiners: j,
        count: j,
        cumulative_headcount: cumulativeHeadcount,
        added_payroll: Number(t.added_payroll) || 0
      };
    });

    // 5. Attrition Rate Calculation
    const [[attritionStats]] = await pool.query(`
      SELECT 
        COALESCE(SUM(CASE WHEN status IN ('Resigned', 'Terminated') THEN 1 ELSE 0 END), 0) AS departed,
        COUNT(*) AS total_ever,
        COALESCE(SUM(CASE WHEN status IN ('Active', 'Probation') THEN 1 ELSE 0 END), 0) AS current_active
      FROM employees
      WHERE company_id = ?
    `, [cid]);
    const totalEver = attritionStats.total_ever || 1;
    const departed = attritionStats.departed || 0;
    const attritionRate = totalEver > 0 ? ((departed / totalEver) * 100).toFixed(1) : 0;

    // 6. Upcoming Birthdays and Work Anniversaries (Next 30 days)
    const [allActiveEmps] = await pool.query(`
      SELECT id, emp_code, full_name, department, designation, dob, joining_date, avatar
      FROM employees
      WHERE company_id = ? AND status IN ('Active', 'Probation')
    `, [cid]);

    const upcomingBirthdays = [];
    const upcomingAnniversaries = [];

    for (const emp of allActiveEmps) {
      if (emp.dob) {
        const b = getDaysUntil(emp.dob);
        if (b && b.diffDays >= 0 && b.diffDays <= 30) {
          upcomingBirthdays.push({
            id: emp.id,
            emp_code: emp.emp_code,
            full_name: emp.full_name,
            department: emp.department,
            designation: emp.designation,
            avatar: emp.avatar,
            date_str: `${b.day} ${MONTH_NAMES[b.month - 1]}`,
            days_left: b.diffDays
          });
        }
      }

      if (emp.joining_date) {
        const a = getDaysUntil(emp.joining_date);
        const joinYear = Number(String(emp.joining_date).slice(0, 4));
        if (a && a.diffDays >= 0 && a.diffDays <= 30) {
          const years = a.targetYear - joinYear;
          if (years >= 1) {
            upcomingAnniversaries.push({
              id: emp.id,
              emp_code: emp.emp_code,
              full_name: emp.full_name,
              department: emp.department,
              designation: emp.designation,
              avatar: emp.avatar,
              years,
              date_str: `${a.day} ${MONTH_NAMES[a.month - 1]}`,
              days_left: a.diffDays
            });
          }
        }
      }
    }

    upcomingBirthdays.sort((a, b) => a.days_left - b.days_left);
    upcomingAnniversaries.sort((a, b) => a.days_left - b.days_left);

    // 7. Pending Leave Requests Widget Data
    const [pendingLeaves] = await pool.query(`
      SELECT l.id, l.employee_id, l.leave_type, l.start_date, l.end_date, l.days,
             l.reason, l.status, l.created_at,
             e.emp_code, e.full_name, e.department, e.designation, e.avatar
      FROM leaves l
      JOIN employees e ON l.employee_id = e.id
      WHERE l.company_id = ? AND l.status = 'Pending'
      ORDER BY l.id DESC
      LIMIT 6
    `, [cid]);

    // 8. Extended Enterprise Dashboard Quadrant Cards (Attendance Today, Ops, ATS, Expenses/Assets, Payroll, Holidays)
    let attendanceToday = { present: 0, half_day: 0, absent: 0 };
    let opsSummary = { tasks_open: 0, tasks_done: 0, meetings_today: 0, open_tickets: 0 };
    let recruitmentSummary = { open_jobs: 0, candidates: 0, hired: 0, letters_issued: 0 };
    let financeSummary = { expenses_total: 0, expenses_pending: 0, expenses_queued: 0, assets_total: 0, payroll_paid: 0, payroll_total: 0 };
    let upcomingHolidays = [];

    try {
      const [[attRow]] = await pool.query(
        `SELECT
          COALESCE(SUM(CASE WHEN status = 'Present' THEN 1 ELSE 0 END), 0) AS present_cnt,
          COALESCE(SUM(CASE WHEN status = 'Half Day' THEN 1 ELSE 0 END), 0) AS half_cnt,
          COALESCE(SUM(CASE WHEN status = 'Absent' THEN 1 ELSE 0 END), 0) AS absent_cnt
         FROM attendance WHERE company_id = ? AND date = CURDATE()`,
        [cid]
      );
      attendanceToday = {
        present: Number(attRow?.present_cnt || 0),
        half_day: Number(attRow?.half_cnt || 0),
        absent: Number(attRow?.absent_cnt || 0)
      };

      const [[taskAgg]] = await pool.query(
        `SELECT
          COALESCE(SUM(CASE WHEN status <> 'Done' THEN 1 ELSE 0 END), 0) AS open_cnt,
          COALESCE(SUM(CASE WHEN status = 'Done' THEN 1 ELSE 0 END), 0) AS done_cnt
         FROM tasks WHERE company_id = ?`,
        [cid]
      );
      const [[meetAgg]] = await pool.query(
        'SELECT COUNT(*) AS cnt FROM meetings WHERE company_id = ? AND meeting_date >= CURDATE()',
        [cid]
      );
      const [[ticketAgg]] = await pool.query(
        "SELECT COUNT(*) AS cnt FROM support_tickets WHERE company_id = ? AND status IN ('Open','In Progress')",
        [cid]
      );
      opsSummary = {
        tasks_open: Number(taskAgg?.open_cnt || 0),
        tasks_done: Number(taskAgg?.done_cnt || 0),
        meetings_today: Number(meetAgg?.cnt || 0),
        open_tickets: Number(ticketAgg?.cnt || 0)
      };

      const [[jobAgg]] = await pool.query("SELECT COALESCE(SUM(CASE WHEN status = 'Open' THEN 1 ELSE 0 END), 0) AS open_cnt FROM job_openings WHERE company_id = ?", [cid]);
      const [[candAgg]] = await pool.query("SELECT COUNT(*) AS total_cnt, COALESCE(SUM(CASE WHEN hired_employee_id IS NOT NULL OR stage = 'Hired' THEN 1 ELSE 0 END), 0) AS hired_cnt FROM candidates WHERE company_id = ?", [cid]);
      const [[letterAgg]] = await pool.query('SELECT COUNT(*) AS cnt FROM hr_letters WHERE company_id = ?', [cid]);
      recruitmentSummary = {
        open_jobs: Number(jobAgg?.open_cnt || 0),
        candidates: Number(candAgg?.total_cnt || 0),
        hired: Number(candAgg?.hired_cnt || 0),
        letters_issued: Number(letterAgg?.cnt || 0)
      };

      const [[expAgg]] = await pool.query(
        `SELECT
          COALESCE(SUM(amount), 0) AS total_amt,
          COALESCE(SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END), 0) AS pending_cnt,
          COALESCE(SUM(CASE WHEN reimbursement_status = 'Queued for Payroll' THEN amount ELSE 0 END), 0) AS queued_amt
         FROM expenses WHERE company_id = ?`,
        [cid]
      );
      const [[assetAgg]] = await pool.query('SELECT COUNT(*) AS cnt FROM assets WHERE company_id = ?', [cid]);
      const curYm = new Date().toISOString().slice(0, 7);
      const [[payAgg]] = await pool.query(
        `SELECT COUNT(*) AS total_cnt, COALESCE(SUM(CASE WHEN status = 'Paid' THEN 1 ELSE 0 END), 0) AS paid_cnt
         FROM payroll WHERE company_id = ? AND month = ?`,
        [cid, curYm]
      );
      financeSummary = {
        expenses_total: Number(expAgg?.total_amt || 0),
        expenses_pending: Number(expAgg?.pending_cnt || 0),
        expenses_queued: Number(expAgg?.queued_amt || 0),
        assets_total: Number(assetAgg?.cnt || 0),
        payroll_paid: Number(payAgg?.paid_cnt || 0),
        payroll_total: Number(payAgg?.total_cnt || 0)
      };

      const [holRows] = await pool.query(
        'SELECT title, holiday_date, holiday_type FROM company_holidays WHERE company_id = ? AND holiday_date >= CURDATE() ORDER BY holiday_date ASC LIMIT 6',
        [cid]
      );
      upcomingHolidays = holRows || [];
    } catch (_) {}

    res.json({
      ...totals,
      attrition_rate: attritionRate,
      genderRatio,
      departments,
      joiningTrend,
      upcomingBirthdays,
      upcomingAnniversaries,
      pendingLeaves,
      attendanceToday,
      opsSummary,
      recruitmentSummary,
      financeSummary,
      upcomingHolidays
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch statistics.' });
  }
});

// GET /api/employees/:id
router.get('/:id', async (req, res) => {
  try {
    const sql = `
      SELECT e.*, m.full_name AS manager_name, m.emp_code AS manager_code
      FROM employees e
      LEFT JOIN employees m ON e.manager_id = m.id AND m.company_id = e.company_id
      WHERE e.id = ? AND e.company_id = ?
    `;
    const [rows] = await getPool().query(sql, [req.params.id, req.user.company_id]);
    if (!rows.length) return res.status(404).json({ message: 'Employee not found.' });

    // Also get documents
    const [docs] = await getPool().query(
      'SELECT * FROM employee_documents WHERE employee_id = ? ORDER BY id DESC',
      [req.params.id]
    );

    res.json({ employee: rows[0], documents: docs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch employee.' });
  }
});

// GET /api/employees/:id/documents
router.get('/:id/documents', async (req, res) => {
  try {
    const pool = getPool();
    const [[emp]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id]);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });
    const [docs] = await pool.query(
      'SELECT * FROM employee_documents WHERE employee_id = ? ORDER BY id DESC',
      [req.params.id]
    );
    res.json({ documents: docs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch documents.' });
  }
});

// POST /api/employees/:id/documents
router.post('/:id/documents', async (req, res) => {
  try {
    const { doc_type, file_name, base64 } = req.body;
    if (!doc_type || !base64) {
      return res.status(400).json({ message: 'Document type and file content are required.' });
    }
    const pool = getPool();
    const [emp] = await pool.query('SELECT id, full_name FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id]);
    if (!emp.length) return res.status(404).json({ message: 'Employee not found.' });

    const saved = await saveDocument({
      base64,
      originalName: file_name || `${doc_type}.pdf`,
      docType: doc_type,
      employeeId: req.params.id
    });

    const [insertResult] = await pool.query(`
      INSERT INTO employee_documents (employee_id, doc_type, file_name, file_url, file_size, storage_type)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [req.params.id, doc_type, saved.file_name, saved.file_url, saved.file_size, saved.storage_type]);

    res.status(201).json({
      message: `${doc_type} uploaded successfully.`,
      document: {
        id: insertResult.insertId,
        employee_id: req.params.id,
        doc_type,
        file_name: saved.file_name,
        file_url: saved.file_url,
        file_size: saved.file_size,
        storage_type: saved.storage_type
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message || 'Could not upload document.' });
  }
});

// DELETE /api/employees/:id/documents/:docId
router.delete('/:id/documents/:docId', async (req, res) => {
  try {
    const pool = getPool();
    const [[emp]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id]);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });
    const [result] = await pool.query(
      'DELETE FROM employee_documents WHERE id = ? AND employee_id = ?',
      [req.params.docId, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Document not found.' });
    res.json({ message: 'Document deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not delete document.' });
  }
});

// POST /api/employees/:id/avatar  (Quick Avatar Upload)
router.post('/:id/avatar', async (req, res) => {
  try {
    const { avatar } = req.body;
    const pool = getPool();
    const [rows] = await pool.query('SELECT avatar FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id]);
    if (!rows.length) return res.status(404).json({ message: 'Employee not found.' });

    const avatarUrl = await processAvatar(avatar, rows[0].avatar);
    await pool.query('UPDATE employees SET avatar = ? WHERE id = ? AND company_id = ?', [avatarUrl, req.params.id, req.user.company_id]);

    res.json({ message: 'Profile photo updated.', avatar: avatarUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update profile photo.' });
  }
});

// POST /api/employees  -> text file + MySQL dono me CONCURRENTLY save
router.post('/', async (req, res) => {
  try {
    const { data, errors } = validate(req.body);
    if (Object.keys(errors).length)
      return res.status(400).json({ message: 'Please fix the errors.', errors });

    const pool = getPool();
    const cid = req.user.company_id;
    const [dup] = await pool.query(
      'SELECT emp_code, email FROM employees WHERE company_id = ? AND (emp_code = ? OR email = ?)',
      [cid, data.emp_code, data.email]
    );
    if (dup.length) {
      const msg = dup[0].emp_code === data.emp_code
        ? 'Employee ID already exists in your company.' : 'Email already exists in your company.';
      return res.status(409).json({ message: msg });
    }
    const [otherUserEmail] = await pool.query(
      'SELECT id, company_id FROM users WHERE LOWER(email) = ? AND company_id != ? LIMIT 1',
      [data.email, cid]
    );
    if (otherUserEmail.length) {
      return res.status(409).json({ message: 'This email is already registered under another company workspace.' });
    }
    if (data.manager_id) {
      const [[mgrChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [data.manager_id, cid]);
      if (!mgrChk) data.manager_id = null;
    }

    const avatarUrl = await processAvatar(data.avatar, null);
    data.avatar = avatarUrl;

    // Concurrent processing: file append + DB insert ek saath
    const [, dbResult] = await Promise.all([
      appendEmployeeToFile(data),
      pool.query(
        `INSERT INTO employees
         (company_id, emp_code, full_name, email, phone, department, designation, gender, dob, salary, joining_date, status, exit_date, avatar,
          marital_status, blood_group, emergency_contact_name, emergency_contact_relation, emergency_contact_phone,
          current_address, permanent_address, city, state, pincode, bank_name, account_holder, account_number, ifsc_code, branch_name, manager_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [cid, data.emp_code, data.full_name, data.email, data.phone, data.department,
         data.designation, data.gender, data.dob, data.salary, data.joining_date,
         data.status, data.exit_date, data.avatar,
         data.marital_status, data.blood_group, data.emergency_contact_name, data.emergency_contact_relation, data.emergency_contact_phone,
         data.current_address, data.permanent_address, data.city, data.state, data.pincode,
         data.bank_name, data.account_holder, data.account_number, data.ifsc_code, data.branch_name, data.manager_id]
      )
    ]);

    const empId = dbResult[0].insertId;

    // Auto-create login credentials and welcome notification for new employee
    try {
      const { hashPassword } = require('../utils/auth');
      const { hash, salt } = hashPassword('Emp@123');
      const baseU = `${cid}_${data.emp_code.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
      let username = baseU;
      let uIdx = 1;
      while (true) {
        const [chk] = await pool.query('SELECT id FROM users WHERE username = ?', [username]);
        if (!chk.length) break;
        username = `${baseU}_${uIdx++}`;
      }
      const [existingU] = await pool.query('SELECT id, company_id FROM users WHERE LOWER(email) = ? LIMIT 1', [data.email]);
      if (!existingU.length) {
        await pool.query(
          "INSERT INTO users (company_id, employee_id, username, email, full_name, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, ?, ?, 'employee')",
          [cid, empId, username, data.email, data.full_name, hash, salt]
        );
      } else if (Number(existingU[0].company_id) === Number(cid)) {
        await pool.query('UPDATE users SET employee_id = ?, full_name = COALESCE(full_name, ?) WHERE id = ? AND company_id = ?', [empId, data.full_name, existingU[0].id, cid]);
      }
      await pool.query(
        "INSERT INTO notifications (company_id, employee_id, title, message, type) VALUES (?, ?, ?, ?, 'info')",
        [cid, empId, 'Welcome to Employee Portal', `Welcome ${data.full_name}! Your self-service portal for ${req.user.company_name || 'your company'} is active.`]
      );
    } catch (_) {}

    await logAudit(pool, req, { action: 'CREATE_EMPLOYEE', entityType: 'employee', entityId: empId, details: `${data.emp_code} · ${data.full_name}` });
    res.status(201).json({
      message: 'Employee saved to your company directory.',
      id: empId,
      avatar: avatarUrl
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not save employee.' });
  }
});

// PUT /api/employees/:id
router.put('/:id', async (req, res) => {
  try {
    const { data, errors } = validate(req.body);
    if (Object.keys(errors).length)
      return res.status(400).json({ message: 'Please fix the errors.', errors });

    const pool = getPool();
    const cid = req.user.company_id;
    const [dup] = await pool.query(
      'SELECT id FROM employees WHERE company_id = ? AND (emp_code = ? OR email = ?) AND id <> ?',
      [cid, data.emp_code, data.email, req.params.id]
    );
    if (dup.length)
      return res.status(409).json({ message: 'Another employee in your company already has this ID or email.' });

    const [existing] = await pool.query('SELECT avatar FROM employees WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!existing.length) return res.status(404).json({ message: 'Employee not found.' });
    if (data.manager_id) {
      if (Number(data.manager_id) === Number(req.params.id)) {
        data.manager_id = null;
      } else {
        const [[mgrChk]] = await pool.query('SELECT id FROM employees WHERE id = ? AND company_id = ?', [data.manager_id, cid]);
        if (!mgrChk) data.manager_id = null;
      }
    }
    const oldAvatar = existing[0].avatar;
    const avatarUrl = await processAvatar(data.avatar, oldAvatar);

    const [result] = await pool.query(
      `UPDATE employees SET 
         emp_code=?, full_name=?, email=?, phone=?, department=?,
         designation=?, gender=?, dob=?, salary=?, joining_date=?,
         status=?, exit_date=?, avatar=?,
         marital_status=?, blood_group=?, emergency_contact_name=?, emergency_contact_relation=?, emergency_contact_phone=?,
         current_address=?, permanent_address=?, city=?, state=?, pincode=?,
         bank_name=?, account_holder=?, account_number=?, ifsc_code=?, branch_name=?, manager_id=?
       WHERE id=? AND company_id=?`,
      [data.emp_code, data.full_name, data.email, data.phone, data.department,
       data.designation, data.gender, data.dob, data.salary, data.joining_date,
       data.status, data.exit_date, avatarUrl,
       data.marital_status, data.blood_group, data.emergency_contact_name, data.emergency_contact_relation, data.emergency_contact_phone,
       data.current_address, data.permanent_address, data.city, data.state, data.pincode,
       data.bank_name, data.account_holder, data.account_number, data.ifsc_code, data.branch_name, data.manager_id,
       req.params.id, cid]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Employee not found.' });
    try {
      await pool.query('UPDATE users SET email = ?, full_name = ? WHERE employee_id = ? AND company_id = ?', [data.email, data.full_name, req.params.id, cid]);
    } catch (_) {}
    await logAudit(pool, req, { action: 'UPDATE_EMPLOYEE', entityType: 'employee', entityId: req.params.id, details: `${data.emp_code} · ${data.full_name} (${data.status})` });
    res.json({ message: 'Employee updated successfully.', avatar: avatarUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update employee.' });
  }
});

// DELETE /api/employees/:id
router.delete('/:id', async (req, res) => {
  try {
    const [result] = await getPool().query('DELETE FROM employees WHERE id = ? AND company_id = ?', [req.params.id, req.user.company_id]);
    if (!result.affectedRows) return res.status(404).json({ message: 'Employee not found.' });
    try {
      await getPool().query("DELETE FROM users WHERE employee_id = ? AND company_id = ? AND role = 'employee'", [req.params.id, req.user.company_id]);
    } catch (_) {}
    await logAudit(getPool(), req, { action: 'DELETE_EMPLOYEE', entityType: 'employee', entityId: req.params.id, details: `Deleted employee #${req.params.id}` });
    res.json({ message: 'Employee deleted.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not delete employee.' });
  }
});

module.exports = router;
