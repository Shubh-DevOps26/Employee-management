const express = require('express');
const path = require('path');
const fs = require('fs');
const { getPool } = require('../config/db');
const { hashPassword, verifyPassword, generateToken, requireAuth, formatNameFromEmail } = require('../utils/auth');
const { logAudit } = require('../utils/audit');

const router = express.Router();

function makeCompanySlug(name) {
  return String(name || 'company')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'company';
}

async function generateUniqueCompanyCode(pool, name) {
  const prefix = (String(name || 'COMP').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || 'COMP');
  for (let i = 0; i < 15; i++) {
    const code = `${prefix}${Math.floor(10 + Math.random() * 89)}`;
    const [chk] = await pool.query('SELECT id FROM companies WHERE company_code = ?', [code]);
    if (!chk.length) return code;
  }
  return `CO${Date.now().toString().slice(-6)}`;
}

// POST /api/auth/register-company (Multi-Company SaaS Onboarding)
router.post('/register-company', async (req, res) => {
  try {
    const {
      company_name = '',
      industry = 'Technology',
      admin_name = '',
      admin_email = '',
      password = ''
    } = req.body;

    const cleanCompany = String(company_name).trim();
    const cleanEmail = String(admin_email).trim().toLowerCase();
    const cleanAdminName = String(admin_name).trim() || formatNameFromEmail(cleanEmail);
    const pass = String(password);

    if (cleanCompany.length < 2) {
      return res.status(400).json({ message: 'Company name is required (min 2 characters).' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ message: 'Please enter a valid admin email address.' });
    }
    if (pass.length < 4) {
      return res.status(400).json({ message: 'Password must be at least 4 characters.' });
    }

    const pool = getPool();
    const [dupUser] = await pool.query('SELECT id FROM users WHERE LOWER(email) = ?', [cleanEmail]);
    if (dupUser.length) {
      return res.status(409).json({ message: 'This email is already registered. Please sign in instead.' });
    }

    const companyCode = await generateUniqueCompanyCode(pool, cleanCompany);
    let slug = makeCompanySlug(cleanCompany);
    let slugIdx = 1;
    while (true) {
      const [sChk] = await pool.query('SELECT id FROM companies WHERE slug = ?', [slug]);
      if (!sChk.length) break;
      slug = `${makeCompanySlug(cleanCompany)}-${slugIdx++}`;
    }

    const [compIns] = await pool.query(
      `INSERT INTO companies (company_code, name, slug, industry, plan, status)
       VALUES (?, ?, ?, ?, 'Pro', 'Active')`,
      [companyCode, cleanCompany, slug, String(industry || 'Technology').trim()]
    );
    const companyId = compIns.insertId;

    const { hash, salt } = hashPassword(pass);
    const baseUser = cleanEmail.split('@')[0].replace(/[^a-z0-9]/g, '') || 'admin';
    let username = `${baseUser}_${companyId}`;
    let uIdx = 1;
    while (true) {
      const [uChk] = await pool.query('SELECT id FROM users WHERE username = ?', [username]);
      if (!uChk.length) break;
      username = `${baseUser}_${companyId}_${uIdx++}`;
    }

    const [userIns] = await pool.query(
      `INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role)
       VALUES (?, NULL, ?, ?, ?, ?, 'admin')`,
      [companyId, username, cleanEmail, hash, salt]
    );
    const userId = userIns.insertId;

    // Seed welcome message in new company's #general chat channel
    try {
      await pool.query(
        `INSERT INTO chat_messages (company_id, sender_user_id, sender_name, sender_role, channel, message, delivery_status)
         VALUES (?, ?, ?, 'admin', 'general', ?, 'delivered')`,
        [companyId, userId, cleanAdminName, `Welcome to ${cleanCompany}'s team workspace! Share company code "${companyCode}" with your HR and employees to join.`]
      );
    } catch (_) {}

    const tokenPayload = {
      userId,
      companyId,
      role: 'admin',
      employeeId: null,
      email: cleanEmail,
      name: cleanAdminName
    };
    const token = generateToken(tokenPayload);

    res.cookie('auth_token', token, {
      maxAge: 7 * 86400 * 1000,
      httpOnly: false,
      sameSite: 'lax',
      path: '/'
    });

    res.status(201).json({
      message: `Company "${cleanCompany}" created! Workspace Code: ${companyCode}`,
      token,
      user: {
        id: userId,
        company_id: companyId,
        company_name: cleanCompany,
        company_code: companyCode,
        company_plan: 'Pro',
        employee_id: null,
        username,
        email: cleanEmail,
        role: 'admin',
        full_name: cleanAdminName,
        department: 'Administration',
        designation: 'Company Admin',
        avatar: null
      }
    });
  } catch (err) {
    console.error('Register company error:', err);
    res.status(500).json({ message: 'Could not register company. Please try again.' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { emailOrUsername = '', password = '', role = 'employee', company_code = '' } = req.body;
    const input = String(emailOrUsername).trim().toLowerCase();
    const pass = String(password);
    const cleanCode = String(company_code || '').trim().toUpperCase();
    const selectedRole = ['super_admin', 'admin', 'hr', 'employee'].includes(String(role).toLowerCase())
      ? String(role).toLowerCase()
      : 'employee';

    if (!input) {
      return res.status(400).json({ message: 'Email address is required.' });
    }
    if (!pass) {
      return res.status(400).json({ message: 'Password is required.' });
    }

    const isEmailFormat = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input);
    const isEmpCodeOrUser = /^[a-zA-Z0-9_\-\.]+$/.test(input) && !input.includes('@');
    if (!isEmailFormat && !isEmpCodeOrUser) {
      return res.status(400).json({ message: 'Please enter a valid email address (e.g. devaghanekar@gmail.com).' });
    }

    const pool = getPool();
    const expectedName = formatNameFromEmail(input);

    // Check if user already exists
    const [existingUsers] = await pool.query(
      `SELECT u.*, c.company_code, c.name AS company_name, c.status AS company_status
       FROM users u
       LEFT JOIN companies c ON u.company_id = c.id
       WHERE LOWER(u.email) = ? OR LOWER(u.username) = ?
       LIMIT 1`,
      [input, input]
    );

    let targetUserId = null;

    if (existingUsers.length > 0) {
      const existing = existingUsers[0];

      // Super Admin requires exact password check
      if (existing.role === 'super_admin') {
        const ok = verifyPassword(pass, existing.password_hash, existing.salt);
        if (!ok) {
          return res.status(401).json({ message: 'Invalid Super Admin password.' });
        }
        targetUserId = existing.id;
      } else {
        if (existing.company_status === 'Suspended') {
          return res.status(403).json({ message: `Workspace "${existing.company_name}" is currently suspended.` });
        }
        if (cleanCode && existing.company_code && cleanCode !== existing.company_code.toUpperCase()) {
          return res.status(403).json({
            message: `This email belongs to workspace "${existing.company_name}" (${existing.company_code}).`
          });
        }

        // Preserve user's company_id strictly
        targetUserId = existing.id;

        // If user has an employee_id, keep their profile aligned; if switching role on default demo company #1
        const { hash, salt } = hashPassword(pass);
        if (existing.company_id === 1 && selectedRole !== 'super_admin') {
          if (selectedRole === 'employee' && !existing.employee_id) {
            const empCode = `EMP${Math.floor(100 + Math.random() * 900)}`;
            const [insEmp] = await pool.query(
              `INSERT INTO employees (company_id, emp_code, full_name, email, phone, department, designation, salary, joining_date, status)
               VALUES (1, ?, ?, ?, '', 'IT', 'Software Engineer', 0.00, CURDATE(), 'Active')`,
              [empCode, expectedName, input]
            );
            await pool.query('UPDATE users SET employee_id = ?, role = ?, password_hash = ?, salt = ? WHERE id = ?', [insEmp.insertId, 'employee', hash, salt, targetUserId]);
          } else if (['admin', 'hr'].includes(selectedRole) && !existing.employee_id) {
            await pool.query('UPDATE users SET role = ?, password_hash = ?, salt = ? WHERE id = ?', [selectedRole, hash, salt, targetUserId]);
          } else {
            await pool.query('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?', [hash, salt, targetUserId]);
          }
        } else {
          await pool.query('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?', [hash, salt, targetUserId]);
        }
      }
    } else {
      // New user login: resolve target company_id (via company_code or default company 1)
      let targetCompanyId = 1;
      if (cleanCode) {
        const [compRows] = await pool.query(
          'SELECT id, status, name FROM companies WHERE UPPER(company_code) = ? LIMIT 1',
          [cleanCode]
        );
        if (!compRows.length) {
          return res.status(404).json({ message: `Company code "${cleanCode}" not found. Check code or register a new company.` });
        }
        if (compRows[0].status === 'Suspended') {
          return res.status(403).json({ message: `Workspace "${compRows[0].name}" is suspended.` });
        }
        targetCompanyId = compRows[0].id;
      }

      const effectiveRole = selectedRole === 'super_admin' ? 'admin' : selectedRole;
      const { hash, salt } = hashPassword(pass);
      const baseUsername = input.split('@')[0].replace(/[^a-z0-9]/g, '') || `u_${targetCompanyId}`;
      let username = baseUsername;
      let suffix = 1;
      while (true) {
        const [uCheck] = await pool.query('SELECT id FROM users WHERE username = ?', [username]);
        if (!uCheck.length) break;
        username = `${baseUsername}${suffix++}`;
      }

      if (effectiveRole === 'employee') {
        // Check if HR already added an employee row in this company with this email
        const [preAddedEmp] = await pool.query(
          'SELECT id FROM employees WHERE company_id = ? AND LOWER(email) = ? LIMIT 1',
          [targetCompanyId, input]
        );
        let targetEmpId;
        if (preAddedEmp.length) {
          targetEmpId = preAddedEmp[0].id;
        } else {
          const empCode = `EMP${Math.floor(100 + Math.random() * 900)}`;
          const [insEmp] = await pool.query(
            `INSERT INTO employees (company_id, emp_code, full_name, email, phone, department, designation, salary, joining_date, status)
             VALUES (?, ?, ?, ?, '', 'IT', 'Software Engineer', 0.00, CURDATE(), 'Active')`,
            [targetCompanyId, empCode, expectedName, input]
          );
          targetEmpId = insEmp.insertId;
        }
        const [insUser] = await pool.query(
          'INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [targetCompanyId, targetEmpId, username, input, hash, salt, 'employee']
        );
        targetUserId = insUser.insertId;
      } else {
        const [insUser] = await pool.query(
          'INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (?, NULL, ?, ?, ?, ?, ?)',
          [targetCompanyId, username, input, hash, salt, effectiveRole]
        );
        targetUserId = insUser.insertId;
      }
    }

    const [finalRows] = await pool.query(
      `SELECT u.id, u.company_id, u.employee_id, u.username, u.email, u.role,
              e.emp_code, e.full_name, e.department, e.designation, e.avatar, e.status,
              c.name AS company_name, c.company_code, c.plan AS company_plan, c.logo_url AS company_logo
       FROM users u
       LEFT JOIN employees e ON u.employee_id = e.id
       LEFT JOIN companies c ON u.company_id = c.id
       WHERE u.id = ?`,
      [targetUserId]
    );

    if (!finalRows.length) {
      return res.status(500).json({ message: 'Failed to initialize session. Please try again.' });
    }

    const user = finalRows[0];
    if (user.employee_id && (user.status === 'Terminated' || user.status === 'Resigned')) {
      return res.status(403).json({ message: 'This employee account is no longer active. Please contact HR.' });
    }

    const displayName = user.full_name || (
      user.role === 'super_admin' ? 'Platform Super Admin'
      : user.role === 'admin' ? 'Company Admin'
      : user.role === 'hr' ? 'HR Manager'
      : user.username
    );

    const tokenPayload = {
      userId: user.id,
      companyId: user.company_id || 1,
      role: user.role,
      employeeId: user.employee_id,
      email: user.email,
      name: displayName
    };

    const token = generateToken(tokenPayload);

    res.cookie('auth_token', token, {
      maxAge: 7 * 86400 * 1000,
      httpOnly: false,
      sameSite: 'lax',
      path: '/'
    });

    res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        company_id: user.company_id || 1,
        company_name: user.company_name || 'Default Organization',
        company_code: user.company_code || 'COMP01',
        company_plan: user.company_plan || 'Pro',
        company_logo: user.company_logo || null,
        employee_id: user.employee_id,
        username: user.username,
        email: user.email,
        role: user.role,
        full_name: displayName,
        department: user.department || (user.role === 'admin' ? 'Administration' : 'Human Resources'),
        designation: user.designation || (user.role === 'admin' ? 'Administrator' : 'HR Officer'),
        avatar: user.avatar || null,
        emp_code: user.emp_code || null
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Server error during login. Please try again.' });
  }
});

// GET /api/auth/me
router.get('/me', (req, res) => {
  if (!req.user) {
    return res.status(401).json({ message: 'Not logged in.' });
  }
  res.json({ user: req.user });
});

// GET /api/auth/company-lookup (Public safe preview so new Employees/HR know which company they are joining)
router.get('/company-lookup', async (req, res) => {
  try {
    const code = String(req.query.code || '').trim().toUpperCase();
    const email = String(req.query.email || '').trim().toLowerCase();
    const pool = getPool();

    if (email && !code) {
      const [userRows] = await pool.query(
        `SELECT u.role, c.id, c.company_code, c.name, c.industry, c.status
         FROM users u
         JOIN companies c ON u.company_id = c.id
         WHERE LOWER(u.email) = ? AND u.role != 'super_admin'
         LIMIT 1`,
        [email]
      );
      if (userRows.length) {
        const r = userRows[0];
        return res.json({
          found: true,
          source: 'account',
          company: {
            id: r.id,
            company_code: r.company_code,
            name: r.name,
            industry: r.industry,
            status: r.status
          }
        });
      }
    }

    if (code) {
      const [[comp]] = await pool.query(
        'SELECT id, company_code, name, industry, status FROM companies WHERE UPPER(company_code) = ? LIMIT 1',
        [code]
      );
      if (!comp) {
        return res.json({
          found: false,
          source: 'code',
          message: `No company workspace found for code "${code}".`
        });
      }
      return res.json({ found: true, source: 'code', company: comp });
    }

    const [[defComp]] = await pool.query(
      'SELECT id, company_code, name, industry, status FROM companies WHERE id = 1 LIMIT 1'
    );
    res.json({
      found: !!defComp,
      source: 'default',
      company: defComp || { id: 1, company_code: 'COMP01', name: 'Default Organization', industry: 'Technology', status: 'Active' }
    });
  } catch (err) {
    console.error('Company lookup error:', err);
    res.status(500).json({ found: false, message: 'Could not look up company workspace.' });
  }
});

// GET /api/auth/company-info
router.get('/company-info', requireAuth(), async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[comp]] = await pool.query('SELECT * FROM companies WHERE id = ?', [cid]);
    const [[empRow]] = await pool.query('SELECT COUNT(*) AS cnt FROM employees WHERE company_id = ?', [cid]);
    const [[userRow]] = await pool.query(
      `SELECT COUNT(*) AS total_users,
              COALESCE(SUM(CASE WHEN role = 'hr' THEN 1 ELSE 0 END), 0) AS hr_count,
              COALESCE(SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END), 0) AS admin_count
       FROM users WHERE company_id = ?`,
      [cid]
    );
    res.json({
      company: comp || null,
      stats: {
        employee_count: Number(empRow?.cnt || 0),
        user_count: Number(userRow?.total_users || 0),
        hr_count: Number(userRow?.hr_count || 0),
        admin_count: Number(userRow?.admin_count || 0)
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Could not load company profile.' });
  }
});

// PUT /api/auth/company-info (Company Admin updates their own company name, industry & custom logo)
router.put('/company-info', requireAuth(['admin', 'super_admin']), async (req, res) => {
  try {
    const { name = '', industry = '', logo = undefined } = req.body;
    if (name.trim().length < 2) return res.status(400).json({ message: 'Company name must be at least 2 characters.' });
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[existing]] = await pool.query('SELECT logo_url FROM companies WHERE id = ?', [cid]);
    let nextLogo = existing ? existing.logo_url : null;

    if (logo === 'REMOVE') {
      nextLogo = null;
    } else if (typeof logo === 'string' && logo.startsWith('data:image/')) {
      const match = logo.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
      if (match) {
        let ext = '.' + match[1].toLowerCase().replace('jpeg', 'jpg');
        if (!['.png', '.jpg', '.gif', '.webp', '.svg+xml'].includes(ext)) ext = '.png';
        if (ext === '.svg+xml') ext = '.svg';
        const buffer = Buffer.from(match[2], 'base64');
        if (buffer.length > 3 * 1024 * 1024) {
          return res.status(400).json({ message: 'Company logo must be under 3MB.' });
        }
        const logoDir = path.join(__dirname, '..', 'public', 'uploads', 'logos');
        await fs.promises.mkdir(logoDir, { recursive: true });
        const fname = `company_${cid}_${Date.now()}${ext}`;
        await fs.promises.writeFile(path.join(logoDir, fname), buffer);
        nextLogo = `/uploads/logos/${fname}`;
      }
    }

    await pool.query(
      'UPDATE companies SET name = ?, industry = ?, logo_url = ? WHERE id = ?',
      [name.trim(), industry.trim() || 'Technology', nextLogo, cid]
    );
    const [[updated]] = await pool.query('SELECT * FROM companies WHERE id = ?', [cid]);
    await logAudit(pool, req, { action: 'UPDATE_COMPANY_SETTINGS', entityType: 'company', entityId: cid, details: `Updated ${name.trim()} branding/profile` });
    res.json({ message: 'Company settings & branding updated.', company: updated || null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update company profile.' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  res.clearCookie('auth_token', { path: '/' });
  res.json({ message: 'Logged out successfully.' });
});

// POST /api/auth/change-password
router.post('/change-password', requireAuth(), async (req, res) => {
  try {
    const { currentPassword = '', newPassword = '' } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: 'Current and new password are required.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ message: 'New password must be at least 6 characters.' });
    }

    const pool = getPool();
    const [[user]] = await pool.query('SELECT password_hash, salt FROM users WHERE id = ?', [req.user.id]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    const isMatch = verifyPassword(currentPassword, user.password_hash, user.salt);
    if (!isMatch) {
      return res.status(400).json({ message: 'Incorrect current password.' });
    }

    const { hash, salt } = hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?', [hash, salt, req.user.id]);

    res.json({ message: 'Password changed successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to update password.' });
  }
});

// POST /api/auth/forgot-password
router.post('/forgot-password', async (req, res) => {
  try {
    const { email = '' } = req.body;
    const cleanEmail = String(email).trim().toLowerCase();
    if (!cleanEmail) {
      return res.status(400).json({ message: 'Please provide your registered email address.' });
    }

    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.email, e.full_name
       FROM users u
       LEFT JOIN employees e ON u.employee_id = e.id
       WHERE LOWER(u.email) = ?`,
      [cleanEmail]
    );

    const genericMsg = 'If your email is registered with us, password reset instructions have been sent to your inbox.';
    if (!rows.length) {
      return res.json({ message: genericMsg });
    }

    const user = rows[0];
    const { sendMail } = require('../utils/mailer');
    const resetMsg = `Hello ${user.full_name || user.username},\n\nA password reset request was received for your Workplace Portal account (${user.email}).\n\nPlease contact your Company Admin or HR team for assistance.\n\nBest regards,\nHR & Workplace Operations`;

    try {
      await sendMail(user.email, 'Password Reset Instructions - Workplace Portal', resetMsg);
    } catch (_) {}

    res.json({ message: genericMsg });
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ message: 'Unable to process password reset. Please contact HR.' });
  }
});

// GET /api/auth/demo-accounts
router.get('/demo-accounts', async (req, res) => {
  try {
    const isProd = process.env.NODE_ENV === 'production';
    if (isProd) {
      return res.json({
        enabled: false,
        message: 'Demo accounts are disabled in production environment.'
      });
    }

    const pool = getPool();
    const [employees] = await pool.query(
      `SELECT u.email, u.username, u.role, e.full_name, e.designation, e.department, e.avatar
       FROM users u
       JOIN employees e ON u.employee_id = e.id
       WHERE u.role = 'employee' AND u.company_id = 1 AND e.status IN ('Active', 'Probation')
       ORDER BY e.id DESC
       LIMIT 4`
    );

    res.json({
      enabled: true,
      admin: { email: 'admin@company.com', pass: 'Admin@123', role: 'admin' },
      hr: { email: 'hr@company.com', pass: 'Hr@123', role: 'hr' },
      super_admin: { email: 'superadmin@saas.com', pass: 'Super@123', role: 'super_admin' },
      employees: employees.map(e => ({
        email: e.email,
        pass: 'Emp@123',
        name: e.full_name,
        role: 'employee',
        designation: e.designation,
        department: e.department
      }))
    });
  } catch (err) {
    res.json({
      enabled: !process.env.NODE_ENV || process.env.NODE_ENV !== 'production',
      admin: { email: 'admin@company.com', pass: 'Admin@123' },
      hr: { email: 'hr@company.com', pass: 'Hr@123' },
      employees: []
    });
  }
});

// POST /api/auth/request-demo (Landing page Demo / Contact Us lead form)
router.post('/request-demo', async (req, res) => {
  try {
    const {
      full_name = '',
      email = '',
      phone = '',
      company_name = '',
      team_size = '1-25',
      message = ''
    } = req.body;

    if (!String(full_name).trim() || String(full_name).trim().length < 2) {
      return res.status(400).json({ message: 'Please enter your full name.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({ message: 'Please enter a valid work email address.' });
    }

    const pool = getPool();
    await pool.query(
      `INSERT INTO demo_requests (full_name, email, phone, company_name, team_size, message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        String(full_name).trim(),
        String(email).trim().toLowerCase(),
        String(phone || '').trim() || null,
        String(company_name || '').trim() || null,
        String(team_size || '1-25').trim(),
        String(message || '').trim() || null
      ]
    );

    res.status(201).json({
      message: `Thank you, ${String(full_name).trim()}! Your free demo request has been received. You can also create a free instant workspace right now.`
    });
  } catch (err) {
    console.error('Demo request error:', err);
    res.status(500).json({ message: 'Could not submit demo request. Please try again.' });
  }
});

module.exports = router;
