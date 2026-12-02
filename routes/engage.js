const express = require('express');
const { getPool } = require('../config/db');
const { requireAuth, hashPassword } = require('../utils/auth');

const router = express.Router();
router.use(requireAuth());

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

async function notifyEmployee(pool, employeeId, title, message, type = 'info', linkUrl = '/engage') {
  if (!employeeId) return;
  try {
    await pool.query(
      'INSERT INTO notifications (employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, ?)',
      [employeeId, title, message, type, linkUrl]
    );
  } catch (_) {}
}

// Ensure today's birthday/anniversary personal alert notifications exist (at most once per day)
async function syncTodayCelebrationAlerts(pool) {
  try {
    const today = getTodayStr();
    const [emps] = await pool.query(
      "SELECT id, full_name, dob, joining_date FROM employees WHERE status IN ('Active', 'Probation')"
    );
    for (const emp of emps) {
      if (emp.dob) {
        const b = getDaysUntil(emp.dob);
        if (b && b.diffDays === 0) {
          const [exists] = await pool.query(
            "SELECT id FROM notifications WHERE employee_id = ? AND type = 'celebration' AND DATE(created_at) = ? AND title LIKE '%Birthday%' LIMIT 1",
            [emp.id, today]
          );
          if (!exists.length) {
            await notifyEmployee(
              pool,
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
              "SELECT id FROM notifications WHERE employee_id = ? AND type = 'celebration' AND DATE(created_at) = ? AND title LIKE '%Anniversary%' LIMIT 1",
              [emp.id, today]
            );
            if (!exists.length) {
              await notifyEmployee(
                pool,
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

async function computeCelebrations(pool, currentUserId) {
  const today = getTodayStr();
  const [emps] = await pool.query(
    `SELECT id, emp_code, full_name, department, designation, dob, joining_date, avatar
     FROM employees
     WHERE status IN ('Active', 'Probation')
     ORDER BY full_name ASC`
  );

  const [wishedRows] = await pool.query(
    'SELECT employee_id, celebration_type FROM celebration_wishes WHERE sender_user_id = ? AND wish_date = ?',
    [currentUserId, today]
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
    await syncTodayCelebrationAlerts(pool);
    const celebrations = await computeCelebrations(pool, req.user.id);

    const [[unreadRow]] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM chat_messages WHERE recipient_user_id = ? AND is_read = FALSE',
      [req.user.id]
    );

    const today = getTodayStr();
    const myEmpId = req.user.employee_id;
    let upcomingMeetings = [];
    if (myEmpId) {
      const [mRows] = await pool.query(
        `SELECT DISTINCT m.*, mp.rsvp_status AS my_rsvp
         FROM meetings m
         LEFT JOIN meeting_participants mp ON m.id = mp.meeting_id AND mp.employee_id = ?
         WHERE m.status = 'Scheduled'
           AND m.meeting_date >= ?
           AND (m.organizer_user_id = ? OR mp.employee_id = ?)
         ORDER BY m.meeting_date ASC, m.start_time ASC
         LIMIT 5`,
        [myEmpId, today, req.user.id, myEmpId]
      );
      upcomingMeetings = mRows;
    } else {
      const [mRows] = await pool.query(
        `SELECT m.*, 'Accepted' AS my_rsvp
         FROM meetings m
         WHERE m.status = 'Scheduled' AND m.meeting_date >= ?
         ORDER BY m.meeting_date ASC, m.start_time ASC
         LIMIT 5`,
        [today]
      );
      upcomingMeetings = mRows;
    }

    const [recentRecognitions] = await pool.query(
      `SELECT r.*, e.full_name AS recipient_name, e.emp_code AS recipient_code,
              e.department AS recipient_dept, e.designation AS recipient_role, e.avatar AS recipient_avatar
       FROM recognitions r
       JOIN employees e ON r.recipient_id = e.id
       ORDER BY r.id DESC
       LIMIT 4`
    );

    res.json({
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

    // Ensure every active/probation employee has a user row so DM chat works seamlessly
    const [emps] = await pool.query(
      `SELECT e.id AS employee_id, e.emp_code, e.full_name, e.email, e.department, e.designation, e.avatar, e.status,
              u.id AS user_id, u.role
       FROM employees e
       LEFT JOIN users u ON u.employee_id = e.id
       WHERE e.status IN ('Active', 'Probation')
       ORDER BY e.full_name ASC`
    );

    for (const emp of emps) {
      if (!emp.user_id && emp.email) {
        try {
          const [existingByEmail] = await pool.query('SELECT id, role FROM users WHERE LOWER(email) = ?', [emp.email.toLowerCase()]);
          if (existingByEmail.length) {
            await pool.query('UPDATE users SET employee_id = ? WHERE id = ?', [emp.employee_id, existingByEmail[0].id]);
            emp.user_id = existingByEmail[0].id;
            emp.role = existingByEmail[0].role;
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
              'INSERT INTO users (employee_id, username, email, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, ?)',
              [emp.employee_id, uname, emp.email.toLowerCase(), hash, salt, 'employee']
            );
            emp.user_id = ins.insertId;
            emp.role = 'employee';
          }
        } catch (_) {}
      }
    }

    // Also include Admin / HR users who are not linked to an employee row
    const [staffUsers] = await pool.query(
      `SELECT id AS user_id, employee_id, username, email, role
       FROM users
       WHERE employee_id IS NULL AND role IN ('admin', 'hr')`
    );

    const staffEntries = staffUsers.map(u => ({
      user_id: u.user_id,
      employee_id: null,
      emp_code: u.role.toUpperCase(),
      full_name: u.role === 'admin' ? 'System Administrator' : 'HR Manager',
      email: u.email,
      department: 'Management',
      designation: u.role === 'admin' ? 'Admin' : 'Human Resources',
      avatar: null,
      role: u.role
    }));

    // Unread DM counts grouped by sender
    const [unreadRows] = await pool.query(
      `SELECT sender_user_id, COUNT(*) AS unread_count
       FROM chat_messages
       WHERE recipient_user_id = ? AND is_read = FALSE
       GROUP BY sender_user_id`,
      [req.user.id]
    );
    const unreadMap = {};
    unreadRows.forEach(r => { unreadMap[r.sender_user_id] = Number(r.unread_count) || 0; });

    const members = [...staffEntries, ...emps].map(m => ({
      ...m,
      unread_count: unreadMap[m.user_id] || 0,
      is_self: m.user_id === req.user.id
    }));

    res.json({
      members,
      employees: emps,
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
    await syncTodayCelebrationAlerts(pool);
    const data = await computeCelebrations(pool, req.user.id);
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
    const [[emp]] = await pool.query('SELECT id, full_name FROM employees WHERE id = ?', [employee_id]);
    if (!emp) return res.status(404).json({ message: 'Employee not found.' });

    const today = getTodayStr();
    const senderName = getSenderDisplay(req.user);
    const defaultMsg = celebration_type === 'birthday'
      ? `Happy Birthday, ${emp.full_name}! Wishing you joy, health, and success! 🎂🎉`
      : `Congratulations on your work anniversary, ${emp.full_name}! Thank you for your incredible contributions! 🎉🏆`;
    const wishText = (message || '').trim() || defaultMsg;

    await pool.query(
      `INSERT INTO celebration_wishes (employee_id, sender_user_id, sender_name, celebration_type, wish_date, message)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE message = VALUES(message)`,
      [employee_id, req.user.id, senderName, celebration_type, today, wishText]
    );

    const title = celebration_type === 'birthday'
      ? `🎂 Birthday Wish from ${senderName}`
      : `🎉 Anniversary Wish from ${senderName}`;
    await notifyEmployee(pool, employee_id, title, wishText, 'celebration', '/engage?tab=celebrations');

    if (share_in_chat) {
      await pool.query(
        `INSERT INTO chat_messages (sender_user_id, sender_name, sender_role, sender_avatar, recipient_user_id, channel, message)
         VALUES (?, ?, ?, ?, NULL, 'celebrations', ?)`,
        [req.user.id, senderName, req.user.role, req.user.avatar || null, wishText]
      );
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
    const [feed] = await pool.query(
      `SELECT r.*,
              e.full_name AS recipient_name, e.emp_code AS recipient_code,
              e.department AS recipient_dept, e.designation AS recipient_designation, e.avatar AS recipient_avatar,
              CASE WHEN rl.id IS NOT NULL THEN 1 ELSE 0 END AS liked_by_me
       FROM recognitions r
       JOIN employees e ON r.recipient_id = e.id
       LEFT JOIN recognition_likes rl ON rl.recognition_id = r.id AND rl.user_id = ?
       ORDER BY r.id DESC
       LIMIT 50`,
      [req.user.id]
    );

    const [leaderboard] = await pool.query(
      `SELECT e.id AS employee_id, e.emp_code, e.full_name, e.department, e.designation, e.avatar,
              COALESCE(SUM(r.points), 0) AS total_points,
              COUNT(r.id) AS badges_count
       FROM employees e
       JOIN recognitions r ON r.recipient_id = e.id
       GROUP BY e.id, e.emp_code, e.full_name, e.department, e.designation, e.avatar
       ORDER BY total_points DESC, badges_count DESC
       LIMIT 10`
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
    const [[emp]] = await pool.query('SELECT id, full_name FROM employees WHERE id = ?', [recipient_id]);
    if (!emp) return res.status(404).json({ message: 'Recipient employee not found.' });

    const senderName = getSenderDisplay(req.user);
    const pts = Math.min(100, Math.max(10, Number(points) || 25));

    const [ins] = await pool.query(
      `INSERT INTO recognitions (recipient_id, sender_user_id, sender_name, sender_role, badge_type, badge_emoji, points, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [recipient_id, req.user.id, senderName, req.user.role, badge_type, badge_emoji, pts, message.trim()]
    );

    await notifyEmployee(
      pool,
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
    const recId = Number(req.params.id);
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
    await pool.query('UPDATE recognitions SET likes_count = ? WHERE id = ?', [likesCount, recId]);

    res.json({ liked, likes_count: likesCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not update like.' });
  }
});

router.delete('/recognitions/:id', async (req, res) => {
  try {
    const pool = getPool();
    const [[row]] = await pool.query('SELECT sender_user_id FROM recognitions WHERE id = ?', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Recognition not found.' });
    if (!['admin', 'hr'].includes(req.user.role) && row.sender_user_id !== req.user.id) {
      return res.status(403).json({ message: 'Only HR/Admin or the sender can delete this recognition.' });
    }
    await pool.query('DELETE FROM recognitions WHERE id = ?', [req.params.id]);
    res.json({ message: 'Recognition deleted.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not delete recognition.' });
  }
});

/* ==================== 3. INTERNAL CHAT ==================== */
router.get('/chat/unread', async (req, res) => {
  try {
    const pool = getPool();
    const [rows] = await pool.query(
      `SELECT sender_user_id, COUNT(*) AS unread_count
       FROM chat_messages
       WHERE recipient_user_id = ? AND is_read = FALSE
       GROUP BY sender_user_id`,
      [req.user.id]
    );
    const total = rows.reduce((sum, r) => sum + (Number(r.unread_count) || 0), 0);
    res.json({ total, bySender: rows });
  } catch (err) {
    res.status(500).json({ message: 'Could not check unread messages.' });
  }
});

router.get('/chat/messages', async (req, res) => {
  try {
    const { channel = 'general', dm_user_id = '', after_id = '0' } = req.query;
    const pool = getPool();
    const afterNum = Number(after_id) || 0;

    let rows = [];
    if (dm_user_id) {
      const targetUserId = Number(dm_user_id);
      const [dmRows] = await pool.query(
        `SELECT cm.*, COALESCE(e.avatar, cm.sender_avatar) AS avatar_live
         FROM chat_messages cm
         LEFT JOIN users u ON cm.sender_user_id = u.id
         LEFT JOIN employees e ON u.employee_id = e.id
         WHERE cm.id > ?
           AND ((cm.sender_user_id = ? AND cm.recipient_user_id = ?)
             OR (cm.sender_user_id = ? AND cm.recipient_user_id = ?))
         ORDER BY cm.id ASC
         LIMIT 120`,
        [afterNum, req.user.id, targetUserId, targetUserId, req.user.id]
      );
      rows = dmRows;

      // Mark messages from targetUserId to current user as read
      await pool.query(
        'UPDATE chat_messages SET is_read = TRUE WHERE sender_user_id = ? AND recipient_user_id = ? AND is_read = FALSE',
        [targetUserId, req.user.id]
      );
    } else {
      const cleanChannel = ['general', 'announcements', 'celebrations'].includes(channel) ? channel : 'general';
      const [chRows] = await pool.query(
        `SELECT cm.*, COALESCE(e.avatar, cm.sender_avatar) AS avatar_live
         FROM chat_messages cm
         LEFT JOIN users u ON cm.sender_user_id = u.id
         LEFT JOIN employees e ON u.employee_id = e.id
         WHERE cm.id > ? AND cm.recipient_user_id IS NULL AND cm.channel = ?
         ORDER BY cm.id ASC
         LIMIT 120`,
        [afterNum, cleanChannel]
      );
      rows = chRows;
    }

    res.json({
      messages: rows.map(m => ({
        ...m,
        sender_avatar: m.avatar_live || m.sender_avatar,
        is_mine: m.sender_user_id === req.user.id
      }))
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not load chat messages.' });
  }
});

router.post('/chat/messages', async (req, res) => {
  try {
    const { channel = 'general', recipient_user_id = null, message = '' } = req.body;
    const text = String(message || '').trim();
    if (!text) return res.status(400).json({ message: 'Message cannot be empty.' });

    const pool = getPool();
    const senderName = getSenderDisplay(req.user);
    const targetRecipient = recipient_user_id ? Number(recipient_user_id) : null;
    const targetChannel = targetRecipient
      ? 'dm'
      : (['general', 'announcements', 'celebrations'].includes(channel) ? channel : 'general');

    if (targetChannel === 'announcements' && !['admin', 'hr'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only Admin or HR can post in #announcements.' });
    }

    const [ins] = await pool.query(
      `INSERT INTO chat_messages (sender_user_id, sender_name, sender_role, sender_avatar, recipient_user_id, channel, message)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [req.user.id, senderName, req.user.role, req.user.avatar || null, targetRecipient, targetChannel, text]
    );

    const [[saved]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [ins.insertId]);
    res.status(201).json({
      message: {
        ...saved,
        is_mine: true
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not send message.' });
  }
});

/* ==================== 4. MEETING SCHEDULER ==================== */
router.get('/meetings', async (req, res) => {
  try {
    const { filter = 'upcoming' } = req.query;
    const pool = getPool();
    const today = getTodayStr();
    const myEmpId = req.user.employee_id;

    let where = '';
    const params = [];
    if (filter === 'upcoming') {
      where = "WHERE m.meeting_date >= ? AND m.status = 'Scheduled'";
      params.push(today);
    } else if (filter === 'past') {
      where = "WHERE (m.meeting_date < ? OR m.status != 'Scheduled')";
      params.push(today);
    }

    // Employees only see meetings they organize or are invited to; Admin/HR see all meetings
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
       JOIN employees e ON mp.employee_id = e.id
       WHERE mp.meeting_id IN (${placeholders})
       ORDER BY e.full_name ASC`,
      meetIds
    );

    const partMap = {};
    parts.forEach(p => {
      if (!partMap[p.meeting_id]) partMap[p.meeting_id] = [];
      partMap[p.meeting_id].push(p);
    });

    const enriched = meetings
      .map(m => {
        const pList = partMap[m.id] || [];
        const myPart = myEmpId ? pList.find(p => p.employee_id === myEmpId) : null;
        return {
          ...m,
          participants: pList,
          my_rsvp: myPart ? myPart.rsvp_status : (m.organizer_user_id === req.user.id ? 'Organizer' : null),
          is_organizer: m.organizer_user_id === req.user.id,
          can_manage: m.organizer_user_id === req.user.id || ['admin', 'hr'].includes(req.user.role),
          is_invited: !!myPart
        };
      })
      .filter(m => {
        if (['admin', 'hr'].includes(req.user.role)) return true;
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
    const organizerName = getSenderDisplay(req.user);

    // Clean participant list and always include organizer if they have an employee_id
    const cleanIds = Array.from(new Set(
      (Array.isArray(participant_ids) ? participant_ids : []).map(Number).filter(n => n > 0)
    ));
    if (req.user.employee_id && !cleanIds.includes(req.user.employee_id)) {
      cleanIds.push(req.user.employee_id);
    }

    // Detect scheduling conflicts for invited participants
    let conflicts = [];
    if (cleanIds.length) {
      const ph = cleanIds.map(() => '?').join(',');
      const [cRows] = await pool.query(
        `SELECT m.title, m.start_time, m.end_time, e.full_name
         FROM meetings m
         JOIN meeting_participants mp ON m.id = mp.meeting_id
         JOIN employees e ON mp.employee_id = e.id
         WHERE m.meeting_date = ?
           AND m.status = 'Scheduled'
           AND m.start_time < ?
           AND m.end_time > ?
           AND mp.employee_id IN (${ph})`,
        [meeting_date, end_time, start_time, ...cleanIds]
      );
      conflicts = cRows || [];
    }

    const [ins] = await pool.query(
      `INSERT INTO meetings (title, description, meeting_date, start_time, end_time, meeting_type, location_or_link, organizer_user_id, organizer_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [title.trim(), (description || '').trim() || null, meeting_date, start_time, end_time, meeting_type, (location_or_link || '').trim() || null, req.user.id, organizerName]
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
    const [[meet]] = await pool.query('SELECT * FROM meetings WHERE id = ?', [req.params.id]);
    if (!meet) return res.status(404).json({ message: 'Meeting not found.' });
    if (meet.organizer_user_id !== req.user.id && !['admin', 'hr'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only the organizer or HR/Admin can update this meeting.' });
    }

    await pool.query('UPDATE meetings SET status = ? WHERE id = ?', [status, req.params.id]);
    if (status === 'Cancelled') {
      const [parts] = await pool.query('SELECT employee_id FROM meeting_participants WHERE meeting_id = ?', [req.params.id]);
      for (const p of parts) {
        await notifyEmployee(
          pool,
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
    const [[meet]] = await pool.query('SELECT organizer_user_id FROM meetings WHERE id = ?', [req.params.id]);
    if (!meet) return res.status(404).json({ message: 'Meeting not found.' });
    if (meet.organizer_user_id !== req.user.id && !['admin', 'hr'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only the organizer or HR/Admin can delete this meeting.' });
    }
    await pool.query('DELETE FROM meetings WHERE id = ?', [req.params.id]);
    res.json({ message: 'Meeting deleted.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Could not delete meeting.' });
  }
});

module.exports = router;
