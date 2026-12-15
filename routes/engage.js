const express = require('express');
const path = require('path');
const fs = require('fs');
const { getPool } = require('../config/db');
const { requireAuth, hashPassword } = require('../utils/auth');
const chatRealtime = require('../utils/chatRealtime');

const router = express.Router();
router.use(requireAuth());

const CHAT_UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'chat');
const ALLOWED_CHAT_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt', '.zip', '.ppt', '.pptx'
]);

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function getTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getSenderDisplay(user) {
  if (!user) return 'Team Member';
  if (user.full_name) return user.full_name;
  if (user.role === 'super_admin') return 'Platform Super Admin';
  if (user.role === 'admin') return 'System Administrator';
  if (user.role === 'hr') return 'HR Manager';
  return user.username || 'Team Member';
}

function getDaysUntil(dateStr) {
  if (!dateStr) return null;
  const parts = String(dateStr).slice(0, 10).split('-').map(Number);
  if (parts.length < 3 || !parts[1] || !parts[2]) return null;
  const [, m, d] = parts;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let target = new Date(now.getFullYear(), m - 1, d);
  if (target < today) {
    target = new Date(now.getFullYear() + 1, m - 1, d);
  }
  const diffDays = Math.round((target - today) / 86400000);
  return { diffDays, targetYear: target.getFullYear(), month: m, day: d };
}

async function notifyEmployee(pool, companyId, employeeId, title, message, type = 'info', linkUrl = '/engage') {
  if (!employeeId) return;
  try {
    await pool.query(
      'INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, ?, ?)',
      [companyId || 1, employeeId, title, message, type, linkUrl]
    );
  } catch (_) {}
}

// Ensure today's birthday/anniversary personal alert notifications exist (at most once per day per company)
async function syncTodayCelebrationAlerts(pool, companyId) {
  try {
    const cid = companyId || 1;
    const today = getTodayStr();
    const [emps] = await pool.query(
      "SELECT id, full_name, dob, joining_date FROM employees WHERE company_id = ? AND status IN ('Active', 'Probation')",
      [cid]
    );
    for (const emp of emps) {
      if (emp.dob) {
        const b = getDaysUntil(emp.dob);
        if (b && b.diffDays === 0) {
          const [exists] = await pool.query(
            "SELECT id FROM notifications WHERE company_id = ? AND employee_id = ? AND type = 'celebration' AND DATE(created_at) = ? AND title LIKE '%Birthday%' LIMIT 1",
            [cid, emp.id, today]
          );
          if (!exists.length) {
            await notifyEmployee(
              pool,
              cid,
              emp.id,
              'Happy Birthday! 🎂',
              `Wishing you a wonderful birthday, ${emp.full_name}! Your teammates can send you birthday wishes in the Team Hub.`,
              'celebration',
              '/engage?tab=celebrations'
            );
          }
        }
      }
      if (emp.joining_date) {
        const a = getDaysUntil(emp.joining_date);
        const joinYear = Number(String(emp.joining_date).slice(0, 4));
        if (a && a.diffDays === 0) {
          const years = a.targetYear - joinYear;
          if (years >= 1) {
            const [exists] = await pool.query(
              "SELECT id FROM notifications WHERE company_id = ? AND employee_id = ? AND type = 'celebration' AND DATE(created_at) = ? AND title LIKE '%Anniversary%' LIMIT 1",
              [cid, emp.id, today]
            );
            if (!exists.length) {
              await notifyEmployee(
                pool,
                cid,
                emp.id,
                `Happy ${years}-Year Work Anniversary! 🎉`,
                `Congratulations on completing ${years} year${years > 1 ? 's' : ''} with the team, ${emp.full_name}!`,
                'celebration',
                '/engage?tab=celebrations'
              );
            }
          }
        }
      }
    }
  } catch (_) {}
}

async function computeCelebrations(pool, companyId, currentUserId) {
  const cid = companyId || 1;
  const today = getTodayStr();
  const [emps] = await pool.query(
    `SELECT id, emp_code, full_name, department, designation, dob, joining_date, avatar
     FROM employees
     WHERE company_id = ? AND status IN ('Active', 'Probation')
     ORDER BY full_name ASC`,
    [cid]
  );

  const [wishedRows] = await pool.query(
    'SELECT employee_id, celebration_type FROM celebration_wishes WHERE company_id = ? AND sender_user_id = ? AND wish_date = ?',
    [cid, currentUserId, today]
  );
  const wishedSet = new Set(wishedRows.map(w => `${w.employee_id}:${w.celebration_type}`));

  const birthdays = [];
  const anniversaries = [];

  for (const emp of emps) {
    if (emp.dob) {
      const b = getDaysUntil(emp.dob);
      if (b && b.diffDays >= 0 && b.diffDays <= 30) {
        birthdays.push({
          employee_id: emp.id,
          emp_code: emp.emp_code,
          full_name: emp.full_name,
          department: emp.department,
          designation: emp.designation,
          avatar: emp.avatar,
          type: 'birthday',
          date_str: `${b.day} ${MONTH_NAMES[b.month - 1]}`,
          days_left: b.diffDays,
          wished_today: wishedSet.has(`${emp.id}:birthday`)
        });
      }
    }

    if (emp.joining_date) {
      const a = getDaysUntil(emp.joining_date);
      const joinYear = Number(String(emp.joining_date).slice(0, 4));
      if (a && a.diffDays >= 0 && a.diffDays <= 30) {
        const years = a.targetYear - joinYear;
        if (years >= 1) {
          anniversaries.push({
            employee_id: emp.id,
            emp_code: emp.emp_code,
            full_name: emp.full_name,
            department: emp.department,
            designation: emp.designation,
            avatar: emp.avatar,
            type: 'anniversary',
            years,
            date_str: `${a.day} ${MONTH_NAMES[a.month - 1]}`,
            days_left: a.diffDays,
            wished_today: wishedSet.has(`${emp.id}:anniversary`)
          });
        }
      }
    }
  }

  birthdays.sort((a, b) => a.days_left - b.days_left);
  anniversaries.sort((a, b) => a.days_left - b.days_left);

  const combined = [...birthdays, ...anniversaries].sort((a, b) => a.days_left - b.days_left);
  const todayList = combined.filter(c => c.days_left === 0);
  const upcomingList = combined.filter(c => c.days_left > 0);

  return { birthdays, anniversaries, today: todayList, upcoming: upcomingList };
}

// GET /api/engage/overview (Quick summary for Portal & Dashboard widgets)
router.get('/overview', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    await syncTodayCelebrationAlerts(pool, cid);
    const celebrations = await computeCelebrations(pool, cid, req.user.id);

    const [[unreadRow]] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM chat_messages WHERE company_id = ? AND recipient_user_id = ? AND is_read = FALSE',
      [cid, req.user.id]
    );

    const today = getTodayStr();
    const myEmpId = req.user.employee_id;
    let upcomingMeetings = [];
    if (myEmpId) {
      const [mRows] = await pool.query(
        `SELECT DISTINCT m.*, mp.rsvp_status AS my_rsvp
         FROM meetings m
         LEFT JOIN meeting_participants mp ON m.id = mp.meeting_id AND mp.employee_id = ?
         WHERE m.company_id = ?
           AND m.status = 'Scheduled'
           AND m.meeting_date >= ?
           AND (m.organizer_user_id = ? OR mp.employee_id = ?)
         ORDER BY m.meeting_date ASC, m.start_time ASC
         LIMIT 5`,
        [myEmpId, cid, today, req.user.id, myEmpId]
      );
      upcomingMeetings = mRows;
    } else {
      const [mRows] = await pool.query(
        `SELECT m.*, 'Accepted' AS my_rsvp
         FROM meetings m
         WHERE m.company_id = ? AND m.status = 'Scheduled' AND m.meeting_date >= ?
         ORDER BY m.meeting_date ASC, m.start_time ASC
         LIMIT 5`,
        [cid, today]
      );
      upcomingMeetings = mRows;
    }

    const [recentRecognitions] = await pool.query(
      `SELECT r.*, e.full_name AS recipient_name, e.emp_code AS recipient_code,
              e.department AS recipient_dept, e.designation AS recipient_role, e.avatar AS recipient_avatar
       FROM recognitions r
       JOIN employees e ON r.recipient_id = e.id AND e.company_id = r.company_id
       WHERE r.company_id = ?
       ORDER BY r.id DESC
       LIMIT 4`,
      [cid]
    );

    res.json({
      company: {
        id: cid,
        name: req.user.company_name || 'Organization',
        code: req.user.company_code || 'COMP01',
        plan: req.user.company_plan || 'starter'
      },
      celebrations,
      unreadChatCount: Number(unreadRow?.cnt) || 0,
      upcomingMeetings,
      recentRecognitions
    });
  } catch (err) {
    console.error('Engage overview error:', err);
    res.status(500).json({ message: 'Could not load collaboration overview.' });
  }
});

// GET /api/engage/directory (Team members for Chat DMs, Recognition & Meetings)
router.get('/directory', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;

    // Ensure every active/probation employee in this company has a user row so DM chat works seamlessly
    const [emps] = await pool.query(
      `SELECT e.id AS employee_id, e.emp_code, e.full_name, e.email, e.department, e.designation, e.avatar, e.status,
              u.id AS user_id, u.role, u.last_seen_at
       FROM employees e
       LEFT JOIN users u ON u.employee_id = e.id AND u.company_id = e.company_id
       WHERE e.company_id = ? AND e.status IN ('Active', 'Probation')
       ORDER BY e.full_name ASC`,
      [cid]
    );

    for (const emp of emps) {
      if (!emp.user_id && emp.email) {
        try {
          const [existingByEmail] = await pool.query(
            'SELECT id, company_id, role, last_seen_at FROM users WHERE LOWER(email) = ?',
            [emp.email.toLowerCase()]
          );
          if (existingByEmail.length) {
            if (Number(existingByEmail[0].company_id) === Number(cid)) {
              await pool.query('UPDATE users SET employee_id = ? WHERE id = ?', [emp.employee_id, existingByEmail[0].id]);
              emp.user_id = existingByEmail[0].id;
              emp.role = existingByEmail[0].role;
              emp.last_seen_at = existingByEmail[0].last_seen_at;
            }
          } else {
            const { hash, salt } = hashPassword('Emp@123');
            const baseU = emp.email.split('@')[0].replace(/[^a-z0-9]/gi, '').toLowerCase() || `emp_${emp.employee_id}`;
            let uname = baseU;
            let suffix = 1;
            while (true) {
              const [chk] = await pool.query('SELECT id FROM users WHERE username = ?', [uname]);
              if (!chk.length) break;
              uname = `${baseU}${suffix++}`;
            }
            const [ins] = await pool.query(
              'INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, ?, ?)',
              [cid, emp.employee_id, uname, emp.email.toLowerCase(), hash, salt, 'employee']
            );
            emp.user_id = ins.insertId;
            emp.role = 'employee';
            emp.last_seen_at = null;
          }
        } catch (_) {}
      }
    }

    // Also include Admin / HR users of this company who are not linked to an employee row
    const [staffUsers] = await pool.query(
      `SELECT id AS user_id, employee_id, username, email, full_name, role, last_seen_at
       FROM users
       WHERE company_id = ? AND employee_id IS NULL AND role IN ('admin', 'hr')`,
      [cid]
    );

    const staffEntries = staffUsers.map(u => ({
      user_id: u.user_id,
      employee_id: null,
      emp_code: u.role.toUpperCase(),
      full_name: u.full_name || (u.role === 'admin' ? 'Company Admin' : 'HR Manager'),
      email: u.email,
      department: 'Management',
      designation: u.role === 'admin' ? 'Admin' : 'Human Resources',
      avatar: null,
      role: u.role,
      last_seen_at: u.last_seen_at
    }));

    // Unread DM counts grouped by sender within this company
    const [unreadRows] = await pool.query(
      `SELECT sender_user_id, COUNT(*) AS unread_count
       FROM chat_messages
       WHERE company_id = ? AND recipient_user_id = ? AND is_read = FALSE
       GROUP BY sender_user_id`,
      [cid, req.user.id]
    );
    const unreadMap = {};
    unreadRows.forEach(r => { unreadMap[r.sender_user_id] = Number(r.unread_count) || 0; });

    const members = [...staffEntries, ...emps].map(m => {
      const online = m.user_id ? (m.user_id === req.user.id || chatRealtime.isUserOnline(m.user_id, cid)) : false;
      return {
        ...m,
        unread_count: unreadMap[m.user_id] || 0,
        is_self: m.user_id === req.user.id,
        online,
        last_seen_at: online ? chatRealtime.formatNowSql() : (m.last_seen_at || null)
      };
    });

    res.json({
      company: {
        id: cid,
        name: req.user.company_name || 'Organization',
        code: req.user.company_code || 'COMP01',
        plan: req.user.company_plan || 'starter'
      },
      members,
      employees: emps,
      onlineUserIds: chatRealtime.getOnlineUserIds(cid),
      currentUser: {
        user_id: req.user.id,
        employee_id: req.user.employee_id,
        full_name: getSenderDisplay(req.user),
        role: req.user.role,
        avatar: req.user.avatar
      }
    });
  } catch (err) {
    console.error('Directory error:', err);
    res.status(500).json({ message: 'Could not load team directory.' });
  }
});

/* ==================== 1. BIRTHDAY & ANNIVERSARY ALERTS ==================== */
router.get('/celebrations', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    await syncTodayCelebrationAlerts(pool, cid);
    const data = await computeCelebrations(pool, cid, req.user.id);
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch celebrations.' });
  }
});

router.post('/celebrations/wish', async (req, res) => {
  try {
    const { employee_id, celebration_type = 'birthday', message = '', share_in_chat = true } = req.body;
    if (!employee_id || !['birthday', 'anniversary'].includes(celebration_type)) {
      return res.status(400).json({ message: 'Invalid celebration wish payload.' });
    }

    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[emp]] = await pool.query('SELECT id, full_name FROM employees WHERE id = ? AND company_id = ?', [employee_id, cid]);
    if (!emp) return res.status(404).json({ message: 'Employee not found in your workspace.' });

    const today = getTodayStr();
    const senderName = getSenderDisplay(req.user);
    const defaultMsg = celebration_type === 'birthday'
      ? `Happy Birthday, ${emp.full_name}! Wishing you joy, health, and success! 🎂🎉`
      : `Congratulations on your work anniversary, ${emp.full_name}! Thank you for your incredible contributions! 🎉🏆`;
    const wishText = (message || '').trim() || defaultMsg;

    await pool.query(
      `INSERT INTO celebration_wishes (company_id, employee_id, sender_user_id, sender_name, celebration_type, wish_date, message)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE message = VALUES(message)`,
      [cid, employee_id, req.user.id, senderName, celebration_type, today, wishText]
    );

    const title = celebration_type === 'birthday'
      ? `🎂 Birthday Wish from ${senderName}`
      : `🎉 Anniversary Wish from ${senderName}`;
    await notifyEmployee(pool, cid, employee_id, title, wishText, 'celebration', '/engage?tab=celebrations');

    if (share_in_chat) {
      const [chatIns] = await pool.query(
        `INSERT INTO chat_messages (company_id, sender_user_id, sender_name, sender_role, sender_avatar, recipient_user_id, channel, message, delivery_status, delivered_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'celebrations', ?, 'delivered', NOW())`,
        [cid, req.user.id, senderName, req.user.role, req.user.avatar || null, wishText]
      );
      const [[savedMsg]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [chatIns.insertId]);
      if (savedMsg) {
        chatRealtime.broadcastCompany(cid, 'new_message', { message: { ...savedMsg, read_by: [] } });
      }
    }

    res.status(201).json({ message: `Celebration wish sent to ${emp.full_name}!` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not send wish.' });
  }
});

/* ==================== 2. EMPLOYEE RECOGNITION ==================== */
router.get('/recognitions', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [feed] = await pool.query(
      `SELECT r.*,
              e.full_name AS recipient_name, e.emp_code AS recipient_code,
              e.department AS recipient_dept, e.designation AS recipient_designation, e.avatar AS recipient_avatar,
              CASE WHEN rl.id IS NOT NULL THEN 1 ELSE 0 END AS liked_by_me
       FROM recognitions r
       JOIN employees e ON r.recipient_id = e.id AND e.company_id = r.company_id
       LEFT JOIN recognition_likes rl ON rl.recognition_id = r.id AND rl.user_id = ?
       WHERE r.company_id = ?
       ORDER BY r.id DESC
       LIMIT 50`,
      [req.user.id, cid]
    );

    const [leaderboard] = await pool.query(
      `SELECT e.id AS employee_id, e.emp_code, e.full_name, e.department, e.designation, e.avatar,
              COALESCE(SUM(r.points), 0) AS total_points,
              COUNT(r.id) AS badges_count
       FROM employees e
       JOIN recognitions r ON r.recipient_id = e.id AND r.company_id = e.company_id
       WHERE e.company_id = ?
       GROUP BY e.id, e.emp_code, e.full_name, e.department, e.designation, e.avatar
       ORDER BY total_points DESC, badges_count DESC
       LIMIT 10`,
      [cid]
    );

    res.json({ feed, leaderboard });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not fetch recognitions.' });
  }
});

router.post('/recognitions', async (req, res) => {
  try {
    const {
      recipient_id,
      badge_type = 'Star Performer',
      badge_emoji = '🌟',
      points = 25,
      message = ''
    } = req.body;

    if (!recipient_id) return res.status(400).json({ message: 'Please select an employee to recognize.' });
    if (!message || message.trim().length < 4) {
      return res.status(400).json({ message: 'Please write an appreciation message (min 4 characters).' });
    }
    if (req.user.employee_id && Number(recipient_id) === Number(req.user.employee_id)) {
      return res.status(400).json({ message: 'You cannot give recognition points to yourself.' });
    }

    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[emp]] = await pool.query('SELECT id, full_name FROM employees WHERE id = ? AND company_id = ?', [recipient_id, cid]);
    if (!emp) return res.status(404).json({ message: 'Recipient employee not found in your workspace.' });

    const senderName = getSenderDisplay(req.user);
    const pts = Math.min(100, Math.max(10, Number(points) || 25));

    const [ins] = await pool.query(
      `INSERT INTO recognitions (company_id, recipient_id, sender_user_id, sender_name, sender_role, badge_type, badge_emoji, points, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cid, recipient_id, req.user.id, senderName, req.user.role, badge_type, badge_emoji, pts, message.trim()]
    );

    await notifyEmployee(
      pool,
      cid,
      recipient_id,
      `${badge_emoji} You received a "${badge_type}" badge!`,
      `${senderName} awarded you +${pts} recognition points: "${message.trim()}"`,
      'recognition',
      '/engage?tab=recognition'
    );

    res.status(201).json({
      message: `Kudos (${badge_emoji} ${badge_type}) sent to ${emp.full_name}!`,
      id: ins.insertId
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not send recognition.' });
  }
});

router.post('/recognitions/:id/like', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const recId = Number(req.params.id);
    const [[owned]] = await pool.query('SELECT id FROM recognitions WHERE id = ? AND company_id = ?', [recId, cid]);
    if (!owned) return res.status(404).json({ message: 'Recognition not found.' });

    const [existing] = await pool.query(
      'SELECT id FROM recognition_likes WHERE recognition_id = ? AND user_id = ?',
      [recId, req.user.id]
    );

    let liked = false;
    if (existing.length) {
      await pool.query('DELETE FROM recognition_likes WHERE id = ?', [existing[0].id]);
    } else {
      await pool.query('INSERT INTO recognition_likes (recognition_id, user_id) VALUES (?, ?)', [recId, req.user.id]);
      liked = true;
    }

    const [[cntRow]] = await pool.query('SELECT COUNT(*) AS cnt FROM recognition_likes WHERE recognition_id = ?', [recId]);
    const likesCount = Number(cntRow?.cnt) || 0;
    await pool.query('UPDATE recognitions SET likes_count = ? WHERE id = ? AND company_id = ?', [likesCount, recId, cid]);

    res.json({ liked, likes_count: likesCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update like.' });
  }
});

router.delete('/recognitions/:id', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[row]] = await pool.query('SELECT sender_user_id FROM recognitions WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!row) return res.status(404).json({ message: 'Recognition not found.' });
    if (!['admin', 'hr', 'super_admin'].includes(req.user.role) && row.sender_user_id !== req.user.id) {
      return res.status(403).json({ message: 'Only HR/Admin or the sender can delete this recognition.' });
    }
    await pool.query('DELETE FROM recognitions WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    res.json({ message: 'Recognition deleted.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not delete recognition.' });
  }
});

/* ==================== 3. INTERNAL CHAT (REAL-TIME SSE + PRESENCE + TYPING + RECEIPTS + FILES) ==================== */
async function saveChatAttachment(att) {
  if (!att || !att.base64) return null;
  let mimeType = att.type || 'application/octet-stream';
  let buffer;
  const match = String(att.base64).match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    mimeType = match[1];
    buffer = Buffer.from(match[2], 'base64');
  } else {
    buffer = Buffer.from(att.base64, 'base64');
  }

  if (buffer.length > 7 * 1024 * 1024) {
    throw new Error('Attachment exceeds 7MB limit.');
  }

  const rawName = path.basename(String(att.name || 'attachment')).replace(/[^a-zA-Z0-9._-]/g, '_');
  let ext = path.extname(rawName).toLowerCase();
  if (!ext) {
    if (mimeType.includes('png')) ext = '.png';
    else if (mimeType.includes('jpeg') || mimeType.includes('jpg')) ext = '.jpg';
    else if (mimeType.includes('gif')) ext = '.gif';
    else if (mimeType.includes('webp')) ext = '.webp';
    else if (mimeType.includes('pdf')) ext = '.pdf';
    else if (mimeType.includes('text')) ext = '.txt';
  }
  if (!ALLOWED_CHAT_EXT.has(ext)) {
    throw new Error(`File type "${ext || mimeType}" is not permitted for chat sharing.`);
  }

  await fs.promises.mkdir(CHAT_UPLOAD_DIR, { recursive: true });
  const safeName = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`;
  await fs.promises.writeFile(path.join(CHAT_UPLOAD_DIR, safeName), buffer);

  return {
    url: `/uploads/chat/${safeName}`,
    name: rawName || safeName,
    type: mimeType,
    size: buffer.length
  };
}

async function markMessagesDeliveredForUser(pool, userId, companyId) {
  try {
    const cid = companyId || 1;
    const [pending] = await pool.query(
      "SELECT id, sender_user_id FROM chat_messages WHERE company_id = ? AND recipient_user_id = ? AND delivery_status = 'sent'",
      [cid, userId]
    );
    if (!pending.length) return;
    const nowSql = chatRealtime.formatNowSql();
    const ids = pending.map(p => p.id);
    const ph = ids.map(() => '?').join(',');
    await pool.query(
      `UPDATE chat_messages SET delivery_status = 'delivered', delivered_at = ? WHERE company_id = ? AND id IN (${ph})`,
      [nowSql, cid, ...ids]
    );

    const bySender = {};
    pending.forEach(p => {
      if (!bySender[p.sender_user_id]) bySender[p.sender_user_id] = [];
      bySender[p.sender_user_id].push(p.id);
    });
    for (const [senderId, msgIds] of Object.entries(bySender)) {
      chatRealtime.sendToUsers([senderId], 'status_update', {
        message_ids: msgIds,
        delivery_status: 'delivered',
        delivered_at: nowSql
      }, cid);
    }
  } catch (_) {}
}

async function recordReadReceiptsForMessages(pool, messageRows, readerUser) {
  const toMark = (messageRows || []).filter(m => Number(m.sender_user_id) !== Number(readerUser.id));
  if (!toMark.length) return;

  const cid = readerUser.company_id || 1;
  const readerName = getSenderDisplay(readerUser);
  const readerAvatar = readerUser.avatar || null;
  const nowSql = chatRealtime.formatNowSql();
  const newlyReadIds = [];

  for (const m of toMark) {
    try {
      const [ins] = await pool.query(
        'INSERT IGNORE INTO chat_read_receipts (message_id, user_id, reader_name, reader_avatar) VALUES (?, ?, ?, ?)',
        [m.id, readerUser.id, readerName, readerAvatar]
      );
      if (ins.affectedRows > 0) newlyReadIds.push(m.id);
    } catch (_) {}
  }

  // Upgrade delivery_status to 'read' on DMs addressed to reader & channels once read by at least 1 other member
  const dmIds = toMark.filter(m => Number(m.recipient_user_id) === Number(readerUser.id) && m.delivery_status !== 'read').map(m => m.id);
  const chIds = toMark.filter(m => !m.recipient_user_id && m.delivery_status !== 'read').map(m => m.id);
  const upgradeIds = [...dmIds, ...chIds];

  if (upgradeIds.length) {
    const ph = upgradeIds.map(() => '?').join(',');
    await pool.query(
      `UPDATE chat_messages
       SET is_read = TRUE, delivery_status = 'read',
           delivered_at = COALESCE(delivered_at, ?),
           read_at = COALESCE(read_at, ?)
       WHERE company_id = ? AND id IN (${ph})`,
      [nowSql, nowSql, cid, ...upgradeIds]
    );
  }

  if (newlyReadIds.length || upgradeIds.length) {
    const affectedIds = Array.from(new Set([...newlyReadIds, ...upgradeIds]));
    const senderIds = Array.from(new Set(toMark.map(m => Number(m.sender_user_id))));
    const payload = {
      message_ids: affectedIds,
      reader: {
        user_id: readerUser.id,
        reader_name: readerName,
        reader_avatar: readerAvatar,
        read_at: nowSql
      }
    };
    // Notify senders (for DMs) or broadcast to room participants within same company
    if (toMark[0]?.recipient_user_id) {
      chatRealtime.sendToUsers([...senderIds, readerUser.id], 'read_receipt', payload, cid);
    } else {
      chatRealtime.broadcastCompany(cid, 'read_receipt', payload);
    }
  }
}

// GET /api/engage/chat/stream (Server-Sent Events for Real-time Chat, Presence, Typing & Read Receipts)
router.get('/chat/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const pool = getPool();
  const uid = req.user.id;
  const cid = req.user.company_id || 1;
  try {
    await pool.query('UPDATE users SET last_seen_at = NOW() WHERE id = ?', [uid]);
  } catch (_) {}

  const cleanup = chatRealtime.addClient(uid, cid, res, async (ts) => {
    try { await pool.query('UPDATE users SET last_seen_at = ? WHERE id = ?', [ts, uid]); } catch (_) {}
  });

  // Immediately upgrade any pending 'sent' DMs in this company to 'delivered'
  await markMessagesDeliveredForUser(pool, uid, cid);

  chatRealtime.sendEvent(res, 'connected', {
    user_id: uid,
    company_id: cid,
    onlineUserIds: chatRealtime.getOnlineUserIds(cid)
  });

  req.on('close', cleanup);
});

// POST /api/engage/chat/typing
router.post('/chat/typing', async (req, res) => {
  const { channel = 'general', recipient_user_id = null, is_typing = true } = req.body;
  const cid = req.user.company_id || 1;
  const senderName = getSenderDisplay(req.user);
  const targetUser = recipient_user_id ? Number(recipient_user_id) : null;
  const payload = {
    sender_user_id: req.user.id,
    sender_name: senderName,
    channel: targetUser ? 'dm' : channel,
    recipient_user_id: targetUser,
    is_typing: !!is_typing
  };

  if (targetUser) {
    try {
      const [[peer]] = await getPool().query('SELECT id FROM users WHERE id = ? AND company_id = ? LIMIT 1', [targetUser, cid]);
      if (!peer) return res.status(404).json({ ok: false });
    } catch (_) {}
    chatRealtime.sendToUsers([targetUser], 'typing', payload, cid);
  } else {
    chatRealtime.broadcastCompany(cid, 'typing', payload, req.user.id);
  }
  res.json({ ok: true });
});

// POST /api/engage/chat/read (Explicitly mark visible room messages as read)
router.post('/chat/read', async (req, res) => {
  try {
    const { channel = 'general', dm_user_id = null, message_ids = [] } = req.body;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    let rows = [];

    if (Array.isArray(message_ids) && message_ids.length) {
      const clean = message_ids.map(Number).filter(n => n > 0);
      if (clean.length) {
        const ph = clean.map(() => '?').join(',');
        const [r] = await pool.query(`SELECT id, sender_user_id, recipient_user_id, delivery_status FROM chat_messages WHERE company_id = ? AND id IN (${ph})`, [cid, ...clean]);
        rows = r;
      }
    } else if (dm_user_id) {
      const [r] = await pool.query(
        'SELECT id, sender_user_id, recipient_user_id, delivery_status FROM chat_messages WHERE company_id = ? AND sender_user_id = ? AND recipient_user_id = ? AND delivery_status != "read"',
        [cid, Number(dm_user_id), req.user.id]
      );
      rows = r;
    } else {
      const [r] = await pool.query(
        'SELECT id, sender_user_id, recipient_user_id, delivery_status FROM chat_messages WHERE company_id = ? AND recipient_user_id IS NULL AND channel = ? ORDER BY id DESC LIMIT 50',
        [cid, channel]
      );
      rows = r;
    }

    await recordReadReceiptsForMessages(pool, rows, req.user);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not record read receipt.' });
  }
});

router.get('/chat/unread', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [rows] = await pool.query(
      `SELECT sender_user_id, COUNT(*) AS unread_count
       FROM chat_messages
       WHERE company_id = ? AND recipient_user_id = ? AND is_read = FALSE
       GROUP BY sender_user_id`,
      [cid, req.user.id]
    );
    const total = rows.reduce((sum, r) => sum + (Number(r.unread_count) || 0), 0);
    res.json({ total, bySender: rows, onlineUserIds: chatRealtime.getOnlineUserIds(cid) });
  } catch (err) {
    res.status(500).json({ message: 'Could not check unread messages.' });
  }
});

router.get('/chat/messages', async (req, res) => {
  try {
    const { channel = 'general', dm_user_id = '', after_id = '0' } = req.query;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const afterNum = Number(after_id) || 0;

    let rows = [];
    if (dm_user_id) {
      const targetUserId = Number(dm_user_id);
      const [[peer]] = await pool.query('SELECT id FROM users WHERE id = ? AND company_id = ? LIMIT 1', [targetUserId, cid]);
      if (!peer) return res.status(404).json({ message: 'Team member not found in your company workspace.' });
      const [dmRows] = await pool.query(
        `SELECT cm.*, COALESCE(e.avatar, cm.sender_avatar) AS avatar_live
         FROM chat_messages cm
         LEFT JOIN users u ON cm.sender_user_id = u.id
         LEFT JOIN employees e ON u.employee_id = e.id AND e.company_id = cm.company_id
         WHERE cm.company_id = ? AND cm.id > ?
           AND ((cm.sender_user_id = ? AND cm.recipient_user_id = ?)
             OR (cm.sender_user_id = ? AND cm.recipient_user_id = ?))
         ORDER BY cm.id ASC
         LIMIT 150`,
        [cid, afterNum, req.user.id, targetUserId, targetUserId, req.user.id]
      );
      rows = dmRows;
    } else {
      const cleanChannel = ['general', 'announcements', 'celebrations'].includes(channel) ? channel : 'general';
      const [chRows] = await pool.query(
        `SELECT cm.*, COALESCE(e.avatar, cm.sender_avatar) AS avatar_live
         FROM chat_messages cm
         LEFT JOIN users u ON cm.sender_user_id = u.id
         LEFT JOIN employees e ON u.employee_id = e.id AND e.company_id = cm.company_id
         WHERE cm.company_id = ? AND cm.id > ? AND cm.recipient_user_id IS NULL AND cm.channel = ?
         ORDER BY cm.id ASC
         LIMIT 150`,
        [cid, afterNum, cleanChannel]
      );
      rows = chRows;
    }

    // Record per-user read receipts for fetched messages
    await recordReadReceiptsForMessages(pool, rows, req.user);

    // Fetch per-user read receipts for all returned messages
    const receiptMap = {};
    if (rows.length) {
      const msgIds = rows.map(r => r.id);
      const ph = msgIds.map(() => '?').join(',');
      const [rcRows] = await pool.query(
        `SELECT message_id, user_id, reader_name, reader_avatar, read_at
         FROM chat_read_receipts
         WHERE message_id IN (${ph})
         ORDER BY read_at ASC`,
        msgIds
      );
      rcRows.forEach(rc => {
        if (!receiptMap[rc.message_id]) receiptMap[rc.message_id] = [];
        receiptMap[rc.message_id].push(rc);
      });
    }

    res.json({
      messages: rows.map(m => {
        const readBy = (receiptMap[m.id] || []).filter(rc => Number(rc.user_id) !== Number(m.sender_user_id));
        return {
          ...m,
          sender_avatar: m.avatar_live || m.sender_avatar,
          is_mine: m.sender_user_id === req.user.id,
          delivery_status: (m.delivery_status === 'read' || readBy.length > 0) ? 'read' : (m.delivery_status || 'sent'),
          read_by: readBy
        };
      })
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not load chat messages.' });
  }
});

router.post('/chat/messages', async (req, res) => {
  try {
    const { channel = 'general', recipient_user_id = null, message = '', attachment = null } = req.body;
    const text = String(message || '').trim();
    if (!text && (!attachment || !attachment.base64)) {
      return res.status(400).json({ message: 'Message or file attachment is required.' });
    }

    const pool = getPool();
    const cid = req.user.company_id || 1;
    const senderName = getSenderDisplay(req.user);
    const targetRecipient = recipient_user_id ? Number(recipient_user_id) : null;
    const targetChannel = targetRecipient
      ? 'dm'
      : (['general', 'announcements', 'celebrations'].includes(channel) ? channel : 'general');

    if (targetChannel === 'announcements' && !['admin', 'hr', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only Admin or HR can post in #announcements.' });
    }

    if (targetRecipient) {
      const [[peer]] = await pool.query(
        'SELECT id FROM users WHERE id = ? AND company_id = ? LIMIT 1',
        [targetRecipient, cid]
      );
      if (!peer) {
        return res.status(404).json({ message: 'Recipient not found in your company workspace.' });
      }
    }

    let savedAtt = null;
    if (attachment && attachment.base64) {
      savedAtt = await saveChatAttachment(attachment);
    }

    // Check real-time delivery status immediately within this company
    const onlinePeers = chatRealtime.getOnlineUserIds(cid).filter(id => Number(id) !== Number(req.user.id));
    const isDeliveredNow = targetRecipient
      ? chatRealtime.isUserOnline(targetRecipient, cid)
      : onlinePeers.length > 0;
    const deliveryStatus = isDeliveredNow ? 'delivered' : 'sent';
    const deliveredAt = isDeliveredNow ? chatRealtime.formatNowSql() : null;

    const [ins] = await pool.query(
      `INSERT INTO chat_messages
        (company_id, sender_user_id, sender_name, sender_role, sender_avatar, recipient_user_id, channel, message,
         delivery_status, delivered_at, attachment_url, attachment_name, attachment_type, attachment_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cid, req.user.id, senderName, req.user.role, req.user.avatar || null,
        targetRecipient, targetChannel, text || null,
        deliveryStatus, deliveredAt,
        savedAtt ? savedAtt.url : null,
        savedAtt ? savedAtt.name : null,
        savedAtt ? savedAtt.type : null,
        savedAtt ? savedAtt.size : 0
      ]
    );

    const [[saved]] = await pool.query(
      `SELECT cm.*, COALESCE(e.avatar, cm.sender_avatar) AS avatar_live
       FROM chat_messages cm
       LEFT JOIN users u ON cm.sender_user_id = u.id
       LEFT JOIN employees e ON u.employee_id = e.id AND e.company_id = cm.company_id
       WHERE cm.id = ? AND cm.company_id = ?`,
      [ins.insertId, cid]
    );

    const msgObj = {
      ...saved,
      sender_avatar: saved.avatar_live || saved.sender_avatar,
      read_by: []
    };

    // Push in real time over SSE within company only
    if (targetRecipient) {
      chatRealtime.sendToUsers([targetRecipient, req.user.id], 'new_message', { message: msgObj }, cid);
    } else {
      chatRealtime.broadcastCompany(cid, 'new_message', { message: msgObj });
    }

    res.status(201).json({
      message: { ...msgObj, is_mine: true }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message || 'Could not send message.' });
  }
});

/* ==================== 4. MEETING SCHEDULER ==================== */
router.get('/meetings', async (req, res) => {
  try {
    const { filter = 'upcoming' } = req.query;
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const today = getTodayStr();
    const myEmpId = req.user.employee_id;

    let where = 'WHERE m.company_id = ?';
    const params = [cid];
    if (filter === 'upcoming') {
      where += " AND m.meeting_date >= ? AND m.status = 'Scheduled'";
      params.push(today);
    } else if (filter === 'past') {
      where += " AND (m.meeting_date < ? OR m.status != 'Scheduled')";
      params.push(today);
    }

    // Employees only see meetings they organize or are invited to; Admin/HR see all meetings in company
    const [meetings] = await pool.query(
      `SELECT m.* FROM meetings m ${where} ORDER BY m.meeting_date ASC, m.start_time ASC`,
      params
    );

    if (!meetings.length) return res.json({ meetings: [] });

    const meetIds = meetings.map(m => m.id);
    const placeholders = meetIds.map(() => '?').join(',');
    const [parts] = await pool.query(
      `SELECT mp.meeting_id, mp.employee_id, mp.rsvp_status,
              e.emp_code, e.full_name, e.department, e.designation, e.avatar
       FROM meeting_participants mp
       JOIN employees e ON mp.employee_id = e.id AND e.company_id = ?
       WHERE mp.meeting_id IN (${placeholders})
       ORDER BY e.full_name ASC`,
      [cid, ...meetIds]
    );

    const partMap = {};
    parts.forEach(p => {
      if (!partMap[p.meeting_id]) partMap[p.meeting_id] = [];
      partMap[p.meeting_id].push(p);
    });

    const isPriv = ['admin', 'hr', 'super_admin'].includes(req.user.role);
    const enriched = meetings
      .map(m => {
        const pList = partMap[m.id] || [];
        const myPart = myEmpId ? pList.find(p => p.employee_id === myEmpId) : null;
        return {
          ...m,
          participants: pList,
          my_rsvp: myPart ? myPart.rsvp_status : (m.organizer_user_id === req.user.id ? 'Organizer' : null),
          is_organizer: m.organizer_user_id === req.user.id,
          can_manage: m.organizer_user_id === req.user.id || isPriv,
          is_invited: !!myPart
        };
      })
      .filter(m => {
        if (isPriv) return true;
        return m.is_organizer || m.is_invited;
      });

    res.json({ meetings: enriched });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not load meetings.' });
  }
});

router.post('/meetings', async (req, res) => {
  try {
    const {
      title = '',
      description = '',
      meeting_date,
      start_time,
      end_time,
      meeting_type = 'Team Sync',
      location_or_link = '',
      participant_ids = []
    } = req.body;

    if (!title.trim()) return res.status(400).json({ message: 'Meeting title is required.' });
    if (!meeting_date || !start_time || !end_time) {
      return res.status(400).json({ message: 'Meeting date, start time, and end time are required.' });
    }
    if (end_time <= start_time) {
      return res.status(400).json({ message: 'End time must be after start time.' });
    }

    const pool = getPool();
    const cid = req.user.company_id || 1;
    const organizerName = getSenderDisplay(req.user);

    // Clean participant list (must belong to same company) and include organizer if they have an employee_id
    const rawIds = Array.from(new Set(
      (Array.isArray(participant_ids) ? participant_ids : []).map(Number).filter(n => n > 0)
    ));
    if (req.user.employee_id && !rawIds.includes(req.user.employee_id)) {
      rawIds.push(req.user.employee_id);
    }

    let cleanIds = [];
    if (rawIds.length) {
      const ph = rawIds.map(() => '?').join(',');
      const [validEmps] = await pool.query(
        `SELECT id FROM employees WHERE company_id = ? AND id IN (${ph})`,
        [cid, ...rawIds]
      );
      cleanIds = validEmps.map(e => e.id);
    }

    // Detect scheduling conflicts for invited participants within company
    let conflicts = [];
    if (cleanIds.length) {
      const ph = cleanIds.map(() => '?').join(',');
      const [cRows] = await pool.query(
        `SELECT m.title, m.start_time, m.end_time, e.full_name
         FROM meetings m
         JOIN meeting_participants mp ON m.id = mp.meeting_id
         JOIN employees e ON mp.employee_id = e.id AND e.company_id = m.company_id
         WHERE m.company_id = ?
           AND m.meeting_date = ?
           AND m.status = 'Scheduled'
           AND m.start_time < ?
           AND m.end_time > ?
           AND mp.employee_id IN (${ph})`,
        [cid, meeting_date, end_time, start_time, ...cleanIds]
      );
      conflicts = cRows || [];
    }

    const [ins] = await pool.query(
      `INSERT INTO meetings (company_id, title, description, meeting_date, start_time, end_time, meeting_type, location_or_link, organizer_user_id, organizer_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cid, title.trim(), (description || '').trim() || null, meeting_date, start_time, end_time, meeting_type, (location_or_link || '').trim() || null, req.user.id, organizerName]
    );
    const meetingId = ins.insertId;

    for (const empId of cleanIds) {
      const rsvp = empId === req.user.employee_id ? 'Accepted' : 'Pending';
      await pool.query(
        'INSERT IGNORE INTO meeting_participants (meeting_id, employee_id, rsvp_status) VALUES (?, ?, ?)',
        [meetingId, empId, rsvp]
      );
      if (empId !== req.user.employee_id) {
        await notifyEmployee(
          pool,
          cid,
          empId,
          `📅 Meeting Invite: ${title.trim()}`,
          `${organizerName} invited you to "${title.trim()}" on ${meeting_date} (${start_time} – ${end_time}).`,
          'meeting',
          '/engage?tab=meetings'
        );
      }
    }

    res.status(201).json({
      message: conflicts.length
        ? `Meeting scheduled (${conflicts.length} attendee conflict noted).`
        : `Meeting "${title.trim()}" scheduled & invites sent!`,
      id: meetingId,
      conflicts
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not schedule meeting.' });
  }
});

router.put('/meetings/:id/rsvp', async (req, res) => {
  try {
    const { rsvp_status } = req.body;
    if (!['Accepted', 'Declined'].includes(rsvp_status)) {
      return res.status(400).json({ message: 'RSVP must be Accepted or Declined.' });
    }
    if (!req.user.employee_id) {
      return res.status(400).json({ message: 'Only linked employee accounts can RSVP.' });
    }
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[meet]] = await pool.query('SELECT id FROM meetings WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!meet) return res.status(404).json({ message: 'Meeting not found.' });

    const [resUp] = await pool.query(
      'UPDATE meeting_participants SET rsvp_status = ? WHERE meeting_id = ? AND employee_id = ?',
      [rsvp_status, req.params.id, req.user.employee_id]
    );
    if (!resUp.affectedRows) {
      return res.status(404).json({ message: 'You are not listed as a participant in this meeting.' });
    }
    res.json({ message: `Meeting RSVP updated to ${rsvp_status}.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update RSVP.' });
  }
});

router.put('/meetings/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!['Scheduled', 'Completed', 'Cancelled'].includes(status)) {
      return res.status(400).json({ message: 'Invalid meeting status.' });
    }
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[meet]] = await pool.query('SELECT * FROM meetings WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!meet) return res.status(404).json({ message: 'Meeting not found.' });
    if (meet.organizer_user_id !== req.user.id && !['admin', 'hr', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only the organizer or HR/Admin can update this meeting.' });
    }

    await pool.query('UPDATE meetings SET status = ? WHERE id = ? AND company_id = ?', [status, req.params.id, cid]);
    if (status === 'Cancelled') {
      const [parts] = await pool.query('SELECT employee_id FROM meeting_participants WHERE meeting_id = ?', [req.params.id]);
      for (const p of parts) {
        await notifyEmployee(
          pool,
          cid,
          p.employee_id,
          `Meeting Cancelled: ${meet.title}`,
          `"${meet.title}" scheduled for ${meet.meeting_date} at ${meet.start_time} was cancelled.`,
          'meeting',
          '/engage?tab=meetings'
        );
      }
    }

    res.json({ message: `Meeting marked as ${status}.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update meeting status.' });
  }
});

router.delete('/meetings/:id', async (req, res) => {
  try {
    const pool = getPool();
    const cid = req.user.company_id || 1;
    const [[meet]] = await pool.query('SELECT organizer_user_id FROM meetings WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    if (!meet) return res.status(404).json({ message: 'Meeting not found.' });
    if (meet.organizer_user_id !== req.user.id && !['admin', 'hr', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only the organizer or HR/Admin can delete this meeting.' });
    }
    await pool.query('DELETE FROM meetings WHERE id = ? AND company_id = ?', [req.params.id, cid]);
    res.json({ message: 'Meeting deleted.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not delete meeting.' });
  }
});

module.exports = router;
