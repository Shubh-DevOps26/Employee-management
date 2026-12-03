const express = require('express');
const { getPool } = require('../config/db');
const { requireAuth, hashPassword, generateToken } = require('../utils/auth');

const router = express.Router();
router.use(requireAuth(['super_admin']));

// GET /api/saas/companies (Platform Overview + All Tenant Companies)
router.get('/companies', async (req, res) => {
  try {
    const pool = getPool();
    const [companies] = await pool.query(`
      SELECT c.*,
             (SELECT COUNT(*) FROM employees e WHERE e.company_id = c.id) AS employee_count,
             (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id) AS user_count,
             (SELECT u.email FROM users u WHERE u.company_id = c.id AND u.role = 'admin' ORDER BY u.id ASC LIMIT 1) AS admin_email
      FROM companies c
      ORDER BY c.id ASC
    `);

    const summary = {
      total_companies: companies.length,
      active_companies: companies.filter(c => c.status === 'Active').length,
      suspended_companies: companies.filter(c => c.status === 'Suspended').length,
      total_employees: companies.reduce((s, c) => s + Number(c.employee_count || 0), 0),
      total_users: companies.reduce((s, c) => s + Number(c.user_count || 0), 0)
    };

    res.json({ summary, companies });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not load companies.' });
  }
});

// POST /api/saas/companies (Super Admin creates a new tenant company + Admin)
router.post('/companies', async (req, res) => {
  try {
    const { name = '', industry = 'Technology', plan = 'Pro', admin_email = '', password = '' } = req.body;
    const cleanName = String(name).trim();
    const cleanEmail = String(admin_email).trim().toLowerCase();
    if (cleanName.length < 2) return res.status(400).json({ message: 'Company name is required.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ message: 'Valid Admin email is required.' });
    }

    const pool = getPool();
    const [dup] = await pool.query('SELECT id FROM users WHERE LOWER(email) = ?', [cleanEmail]);
    if (dup.length) return res.status(409).json({ message: 'Admin email is already registered.' });

    const prefix = cleanName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || 'COMP';
    const companyCode = `${prefix}${Math.floor(10 + Math.random() * 89)}`;
    const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') + '-' + Math.floor(100 + Math.random() * 899);

    const [compIns] = await pool.query(
      'INSERT INTO companies (company_code, name, slug, industry, plan, status) VALUES (?, ?, ?, ?, ?, ?)',
      [companyCode, cleanName, slug, industry.trim() || 'Technology', ['Free', 'Pro', 'Enterprise'].includes(plan) ? plan : 'Pro', 'Active']
    );
    const companyId = compIns.insertId;

    const { hash, salt } = hashPassword(password || 'Admin@123');
    const username = `${cleanEmail.split('@')[0].replace(/[^a-z0-9]/g, '')}_${companyId}`;
    await pool.query(
      "INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (?, NULL, ?, ?, ?, ?, 'admin')",
      [companyId, username, cleanEmail, hash, salt]
    );

    res.status(201).json({
      message: `Company "${cleanName}" (${companyCode}) created with Admin ${cleanEmail}!`,
      company_id: companyId,
      company_code: companyCode
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not create company.' });
  }
});

// PUT /api/saas/companies/:id (Update Plan / Status / Details)
router.put('/companies/:id', async (req, res) => {
  try {
    const { name, industry, plan, status } = req.body;
    const pool = getPool();
    const [[existing]] = await pool.query('SELECT * FROM companies WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ message: 'Company not found.' });

    const nextName = (name || existing.name).trim();
    const nextIndustry = (industry || existing.industry).trim();
    const nextPlan = ['Free', 'Pro', 'Enterprise'].includes(plan) ? plan : existing.plan;
    const nextStatus = ['Active', 'Suspended'].includes(status) ? status : existing.status;

    await pool.query(
      'UPDATE companies SET name = ?, industry = ?, plan = ?, status = ? WHERE id = ?',
      [nextName, nextIndustry, nextPlan, nextStatus, req.params.id]
    );

    res.json({ message: `Updated company "${nextName}".` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update company.' });
  }
});

// POST /api/saas/switch-company (Super Admin enters any company's workspace)
router.post('/switch-company', async (req, res) => {
  try {
    const companyId = Number(req.body.company_id);
    if (!companyId) return res.status(400).json({ message: 'company_id is required.' });

    const pool = getPool();
    const [[comp]] = await pool.query('SELECT * FROM companies WHERE id = ?', [companyId]);
    if (!comp) return res.status(404).json({ message: 'Company not found.' });

    const tokenPayload = {
      userId: req.user.id,
      companyId: comp.id,
      role: 'super_admin',
      employeeId: null,
      email: req.user.email,
      name: 'Platform Super Admin'
    };
    const token = generateToken(tokenPayload);

    res.cookie('auth_token', token, {
      maxAge: 7 * 86400 * 1000,
      httpOnly: false,
      sameSite: 'lax',
      path: '/'
    });

    res.json({
      message: `Switched workspace to ${comp.name} (${comp.company_code})`,
      token,
      company: comp
    });
  } catch (err) {
    res.status(500).json({ message: 'Could not switch workspace.' });
  }
});

// GET /api/saas/demo-requests (Landing Page Leads)
router.get('/demo-requests', async (req, res) => {
  try {
    const pool = getPool();
    const [leads] = await pool.query('SELECT * FROM demo_requests ORDER BY id DESC LIMIT 100');
    res.json({ leads });
  } catch (err) {
    res.status(500).json({ message: 'Could not load demo requests.' });
  }
});

// PUT /api/saas/demo-requests/:id
router.put('/demo-requests/:id', async (req, res) => {
  try {
    const status = ['New', 'Contacted', 'Converted'].includes(req.body.status) ? req.body.status : 'Contacted';
    const pool = getPool();
    await pool.query('UPDATE demo_requests SET status = ? WHERE id = ?', [status, req.params.id]);
    res.json({ message: `Lead marked as ${status}.` });
  } catch (err) {
    res.status(500).json({ message: 'Could not update lead.' });
  }
});

module.exports = router;
