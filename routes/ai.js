const express = require('express');
const http = require('http');
const https = require('https');
const tls = require('tls');
const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') {
  try { dns.setDefaultResultOrder('ipv4first'); } catch (_) {}
}
const { getPool } = require('../config/db');
const { requireAuth } = require('../utils/auth');
const { sendEmail } = require('../utils/mailer');
const { sendWhatsApp, normalizePhone } = require('../utils/whatsapp');
const { logAudit } = require('../utils/audit');
const chatRealtime = require('../utils/chatRealtime');

const router = express.Router();
router.use(requireAuth());

const isPriv = (req) => ['admin', 'hr', 'super_admin'].includes(req.user.role);

function localDateStr(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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

async function gatherCompanyContext(pool, req) {
  const cid = req.user.company_id || 1;
  const companyName = req.user.company_name || 'Your Company';
  const companyCode = req.user.company_code || 'COMP01';
  const myEmpId = await resolveMyEmpId(pool, req);

  const [employees] = await pool.query(
    "SELECT id, emp_code, full_name, email, phone, department, designation, salary, joining_date, status FROM employees WHERE company_id = ? AND status IN ('Active', 'Probation') ORDER BY full_name ASC",
    [cid]
  );
  const [holidays] = await pool.query(
    'SELECT title, holiday_date, holiday_type FROM company_holidays WHERE company_id = ? AND holiday_date >= CURDATE() ORDER BY holiday_date ASC LIMIT 6',
    [cid]
  );
  const [policies] = await pool.query(
    'SELECT title, category, summary FROM company_policies WHERE company_id = ? ORDER BY id DESC LIMIT 6',
    [cid]
  );

  const base = { cid, companyName, companyCode, employees, holidays, policies, myEmpId, isPrivileged: isPriv(req) };

  if (!isPriv(req) && myEmpId) {
    const emp = employees.find(e => e.id === myEmpId) || { id: myEmpId, full_name: req.user.full_name || 'Employee' };
    const [[leaveRow]] = await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN status = 'Approved' THEN days ELSE 0 END), 0) AS used_days,
              COALESCE(SUM(CASE WHEN status = 'Pending' THEN days ELSE 0 END), 0) AS pending_days
       FROM leaves WHERE company_id = ? AND employee_id = ? AND YEAR(start_date) = YEAR(CURDATE())`,
      [cid, myEmpId]
    );
    const [[payslip]] = await pool.query(
      'SELECT month, gross_salary, net_salary, status FROM payroll WHERE company_id = ? AND employee_id = ? ORDER BY month DESC LIMIT 1',
      [cid, myEmpId]
    );
    const [[attToday]] = await pool.query(
      'SELECT status, check_in_time, check_out_time, work_hours FROM attendance WHERE company_id = ? AND employee_id = ? AND date = CURDATE()',
      [cid, myEmpId]
    );
    const [myTasks] = await pool.query(
      "SELECT title, priority, status, due_date FROM tasks WHERE company_id = ? AND assigned_to_emp_id = ? AND status != 'Done' ORDER BY due_date ASC LIMIT 6",
      [cid, myEmpId]
    );
    const [[letterStats]] = await pool.query(
      "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'Issued' THEN 1 ELSE 0 END), 0) AS unsigned_cnt FROM hr_letters WHERE company_id = ? AND employee_id = ?",
      [cid, myEmpId]
    );
    const used = Number(leaveRow?.used_days || 0);
    return {
      ...base,
      mode: 'employee',
      employee: emp,
      leaves: { allowance: 18, used, remaining: Math.max(0, 18 - used), pending: Number(leaveRow?.pending_days || 0) },
      payslip: payslip || null,
      attendanceToday: attToday || null,
      tasks: myTasks,
      letters: { total: Number(letterStats?.total || 0), unsigned: Number(letterStats?.unsigned_cnt || 0) }
    };
  }

  const [[empAgg]] = await pool.query(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status = 'Active' THEN 1 ELSE 0 END), 0) AS active_cnt,
            COALESCE(SUM(salary), 0) AS monthly_gross
     FROM employees WHERE company_id = ?`,
    [cid]
  );
  const [[pendingLeaves]] = await pool.query("SELECT COUNT(*) AS cnt FROM leaves WHERE company_id = ? AND status = 'Pending'", [cid]);
  const [[pendingExpenses]] = await pool.query("SELECT COUNT(*) AS cnt, COALESCE(SUM(amount),0) AS amt FROM expenses WHERE company_id = ? AND status = 'Pending'", [cid]);
  const [[openTickets]] = await pool.query("SELECT COUNT(*) AS cnt FROM support_tickets WHERE company_id = ? AND status IN ('Open','In Progress')", [cid]);
  const [[todayPresent]] = await pool.query("SELECT COUNT(*) AS cnt FROM attendance WHERE company_id = ? AND date = CURDATE() AND status IN ('Present','Half Day')", [cid]);
  const [deptRows] = await pool.query(
    "SELECT department, COUNT(*) AS cnt FROM employees WHERE company_id = ? AND status IN ('Active','Probation') GROUP BY department ORDER BY cnt DESC LIMIT 6",
    [cid]
  );

  return {
    ...base,
    mode: 'admin',
    headcount: Number(empAgg?.total || 0),
    activeCount: Number(empAgg?.active_cnt || 0),
    monthlyGross: Number(empAgg?.monthly_gross || 0),
    todayPresent: Number(todayPresent?.cnt || 0),
    pendingLeaves: Number(pendingLeaves?.cnt || 0),
    pendingExpenses: { count: Number(pendingExpenses?.cnt || 0), amount: Number(pendingExpenses?.amt || 0) },
    openTickets: Number(openTickets?.cnt || 0),
    departments: deptRows
  };
}

function findEmployeeInText(text, employees) {
  const low = String(text || '').toLowerCase();
  const emailMatch = low.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  if (emailMatch) {
    const byEmail = employees.find(e => String(e.email || '').toLowerCase() === emailMatch[0]);
    if (byEmail) return byEmail;
  }
  const codeMatch = low.match(/\b(emp\d+)\b/i);
  if (codeMatch) {
    const byCode = employees.find(e => String(e.emp_code || '').toLowerCase() === codeMatch[1].toLowerCase());
    if (byCode) return byCode;
  }
  // Exact full_name match first, then first/last name token match
  for (const e of employees) {
    if (e.full_name && low.includes(e.full_name.toLowerCase())) return e;
  }
  for (const e of employees) {
    const parts = String(e.full_name || '').toLowerCase().split(/\s+/).filter(p => p.length >= 3);
    if (parts.some(p => new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(low))) return e;
  }
  return null;
}

function extractDateFromText(text, fallbackDays = 0) {
  const iso = String(text || '').match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const low = String(text || '').toLowerCase();
  if (/\b(tomorrow|kal)\b/.test(low)) return localDateStr(1);
  if (/\b(today|aaj)\b/.test(low)) return localDateStr(0);
  return localDateStr(fallbackDays);
}

function extractTimeRange(text) {
  const tMatches = [...String(text || '').matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/gi)];
  const times = [];
  for (const m of tMatches) {
    let h = parseInt(m[1], 10);
    const min = m[2] ? parseInt(m[2], 10) : 0;
    const ap = (m[3] || '').toLowerCase();
    if (!m[2] && !ap) continue; // skip random numbers that aren't times
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
      times.push(`${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`);
    }
  }
  if (times.length >= 2) return { start: times[0], end: times[1] };
  if (times.length === 1) {
    const startH = parseInt(times[0].slice(0, 2), 10);
    const endH = Math.min(23, startH + 1);
    return { start: times[0], end: `${String(endH).padStart(2, '0')}:${times[0].slice(3)}` };
  }
  return { start: '11:00', end: '12:00' };
}

function extractSalaryFromText(text) {
  const m = String(text || '').match(/(?:salary|ctc|package|pay|rupees|rs|₹)\s*(?:of|is|:|=|at)?\s*₹?\s*(\d[\d,]*)(k)?/i);
  if (!m) return null;
  let n = Number(m[1].replace(/,/g, ''));
  if (m[2] && m[2].toLowerCase() === 'k') n *= 1000;
  return n > 0 ? n : null;
}

function buildLetterBody(letterType, emp, companyName, salary, desig, effDate) {
  const role = desig || emp.designation || 'Software Engineer';
  const salStr = Number(salary || emp.salary || 0).toLocaleString('en-IN');
  const joinStr = emp.joining_date ? String(emp.joining_date).slice(0, 10) : effDate;
  if (letterType === 'Increment Letter') {
    return `Dear ${emp.full_name},\n\nWe are pleased to appreciate your dedication and contributions to ${companyName}. Effective ${effDate}, your revised compensation & role details are:\n\n• Designation: ${role} (${emp.department})\n• Revised Monthly Gross Compensation: ₹${salStr}\n\nWarm regards,\nHuman Resources — ${companyName}`;
  }
  if (letterType === 'Experience Letter' || letterType === 'Relieving Letter') {
    return `TO WHOMSOEVER IT MAY CONCERN\n\nThis certifies that ${emp.full_name} (${emp.emp_code}) worked with ${companyName} in ${emp.department} as ${emp.designation} from ${joinStr} to ${effDate}.\n\nWe wish them great success ahead.\n\nAuthorized Signatory,\n${companyName}`;
  }
  if (letterType === 'Bonafide Letter') {
    return `TO WHOMSOEVER IT MAY CONCERN\n\nThis certifies that ${emp.full_name} (${emp.emp_code}) is a bonafide employee of ${companyName} working as ${emp.designation} (${emp.department}) since ${joinStr}.\n\nAuthorized Signatory,\n${companyName}`;
  }
  return `Dear ${emp.full_name},\n\nWe are delighted to offer you the position of ${role} in the ${emp.department} department at ${companyName}, effective ${effDate}.\n\n• Employee Code: ${emp.emp_code}\n• Monthly Gross Compensation: ₹${salStr}\n\nPlease digitally sign below to accept this Offer Letter!\n\nSincerely,\nHuman Resources — ${companyName}`;
}

/* ==================== ACTION EXECUTOR ENGINE ==================== */
async function executeAiAction(action, params = {}, pool, req, ctx, history = []) {
  const cid = ctx.cid;
  const senderName = req.user.full_name || req.user.username || (req.user.role === 'admin' ? 'Company Admin' : 'Team Member');

  if (action === 'send_whatsapp') {
    let toPhone = normalizePhone(params.to || '');
    let empMatch = null;
    if (params.employee_name) {
      empMatch = findEmployeeInText(params.employee_name, ctx.employees);
    }
    if (!empMatch && !toPhone && params.raw_prompt) {
      empMatch = findEmployeeInText(params.raw_prompt, ctx.employees);
    }
    if (!toPhone && empMatch?.phone) {
      toPhone = normalizePhone(empMatch.phone);
    }

    let message = String(params.message || '').trim();
    if (!message && history.length) {
      const prevBot = [...history].reverse().find(h => h.reply && h.reply.length > 20);
      if (prevBot) message = prevBot.reply.replace(/\*\*/g, '');
    }
    if (!message) {
      message = `Hello${empMatch ? ' ' + empMatch.full_name : ''}, this is a quick update from ${senderName} (${ctx.companyName}) via WorkPulse.`;
    }

    const [[companyRow]] = await pool.query(
      'SELECT id, name, whatsapp_number, whatsapp_phone_id, whatsapp_api_token, whatsapp_auto_alerts FROM companies WHERE id = ?',
      [cid]
    );
    const waRes = await sendWhatsApp({
      company: companyRow || { name: ctx.companyName },
      toPhone,
      text: message,
      context: 'ai_copilot'
    });
    await logAudit(pool, req, {
      action: 'AI_SEND_WHATSAPP',
      entityType: 'whatsapp',
      entityId: toPhone || empMatch?.full_name || 'share_link',
      details: message.slice(0, 120)
    });

    const targetLabel = empMatch ? `${empMatch.full_name}${toPhone ? ` (+${toPhone})` : ''}` : (toPhone ? `+${toPhone}` : 'Selected WhatsApp Contact');
    return {
      ok: true,
      actionTag: waRes.sentViaCloudApi ? '💬 WhatsApp Sent (API)' : '💬 WhatsApp Ready',
      link: { label: '💬 Open in WhatsApp', url: waRes.waLink },
      message: waRes.sentViaCloudApi
        ? `💬 **WhatsApp message delivered via Cloud API!**\n• **To:** ${targetLabel}\n• **Message:** ${message}`
        : `💬 **WhatsApp message ready & logged!**\n• **To:** ${targetLabel}\n• **Message:** ${message}\n• **Tip:** Click **💬 Open in WhatsApp** below to send immediately on WhatsApp Web/App (saved in \`data/sent_whatsapp.txt\`).`
    };
  }

  if (action === 'send_email') {
    let to = String(params.to || '').trim();
    if (!to && params.employee_name) {
      const match = findEmployeeInText(params.employee_name, ctx.employees);
      if (match) to = match.email;
    }
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return { ok: false, message: 'Email bhejne ke liye valid recipient email address chahiye (jaise: *"rahul@company.com ko meeting reminder mail bhejo"*).' };
    }
    let subject = String(params.subject || '').trim() || `Message from ${senderName} — ${ctx.companyName}`;
    let body = String(params.body || '').trim();
    if (!body && history.length) {
      const prevBot = [...history].reverse().find(h => h.reply && h.reply.length > 30);
      if (prevBot) body = prevBot.reply.replace(/\*\*/g, '');
    }
    if (!body) {
      body = `Hello,\n\nThis is a quick message sent via ${ctx.companyName} WorkPulse AI on behalf of ${senderName}.\n\nBest regards,\n${senderName}\n${ctx.companyName}`;
    }
    const mailRes = await sendEmail({
      to,
      subject,
      text: body,
      html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#0f172a"><p>${body.replace(/\n/g, '<br/>')}</p><hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0"/><small style="color:#64748b">Sent via ${ctx.companyName} · WorkPulse SaaS</small></div>`
    });
    await logAudit(pool, req, { action: 'AI_SEND_EMAIL', entityType: 'email', entityId: to, details: subject });
    return {
      ok: true,
      actionTag: '✉️ Email Dispatched',
      link: null,
      message: mailRes.sentViaRealSmtp
        ? `✉️ **Email successfully sent via SMTP!**\n• **To:** ${to}\n• **Subject:** ${subject}`
        : `✉️ **Email dispatched & recorded locally!**\n• **To:** ${to}\n• **Subject:** ${subject}\n• **Status:** Saved in \`data/sent_emails.txt\` *(live inbox delivery ke liye \`.env\` mein SMTP credentials configure karein)*`
    };
  }

  if (action === 'issue_letter') {
    if (!ctx.isPrivileged) {
      return { ok: false, message: '🔒 Digital Offer/Increment/Experience Letters sirf **Admin ya HR** issue kar sakte hain.' };
    }
    const emp = params.employee_id
      ? ctx.employees.find(e => e.id === Number(params.employee_id))
      : findEmployeeInText(`${params.employee_name || ''} ${params.raw_prompt || ''}`, ctx.employees);
    if (!emp) {
      const names = ctx.employees.slice(0, 5).map(e => e.full_name).join(', ') || 'No active employees';
      return { ok: false, message: `Kis employee ke liye letter issue karna hai? Active employees: **${names}**` };
    }
    const validTypes = ['Offer Letter', 'Increment Letter', 'Experience Letter', 'Relieving Letter', 'Bonafide Letter'];
    const letterType = validTypes.find(t => t.toLowerCase() === String(params.letter_type || '').toLowerCase()) || 'Offer Letter';
    const effDate = params.effective_date || localDateStr(0);
    const newSalary = params.salary ? Number(params.salary) : null;
    const newDesig = params.designation ? String(params.designation).trim() : '';
    const refNo = `${ctx.companyCode}-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const title = `${letterType} — ${emp.full_name}`;
    const bodyText = String(params.body_text || '').trim() || buildLetterBody(letterType, emp, ctx.companyName, newSalary, newDesig, effDate);

    const [ins] = await pool.query(
      `INSERT INTO hr_letters (company_id, employee_id, letter_type, title, reference_no, effective_date, new_salary, new_designation, body_text, hr_signer_name, status, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Issued', ?)`,
      [cid, emp.id, letterType, title, refNo, effDate, newSalary, newDesig || null, bodyText, senderName, req.user.id]
    );
    if (params.apply_increment && (newSalary || newDesig)) {
      await pool.query(
        'UPDATE employees SET salary = COALESCE(?, salary), designation = COALESCE(?, designation) WHERE id = ? AND company_id = ?',
        [newSalary, newDesig || null, emp.id, cid]
      );
    }
    await pool.query(
      "INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, 'info', '/hr-suite?tab=letters')",
      [cid, emp.id, `📜 New ${letterType} Issued`, `${senderName} issued "${title}" (${refNo}). View & E-Sign in HR Suite.`]
    ).catch(() => {});
    if (emp.email) {
      await sendEmail({
        to: emp.email,
        subject: `${letterType} Issued — ${ctx.companyName} (${refNo})`,
        text: bodyText
      }).catch(() => {});
    }
    await logAudit(pool, req, { action: 'AI_ISSUE_LETTER', entityType: 'hr_letter', entityId: ins.insertId, details: `${title} (${refNo})` });
    return {
      ok: true,
      actionTag: `📜 ${letterType} Issued`,
      link: { label: 'Open Digital Letters & PDF', url: '/hr-suite?tab=letters' },
      message: `📜 **${letterType} successfully generated & issued!**\n• **Employee:** ${emp.full_name} (${emp.emp_code})\n• **Ref No:** \`${refNo}\`${newSalary ? `\n• **Salary:** ₹${newSalary.toLocaleString('en-IN')}` : ''}\n• **Email & Notification:** Sent to ${emp.email}`
    };
  }

  if (action === 'create_task') {
    if (!ctx.isPrivileged) {
      return { ok: false, message: '🔒 Team tasks assign karne ka access sirf **Admin ya HR** ke paas hai.' };
    }
    const title = String(params.title || '').trim();
    if (!title) return { ok: false, message: 'Task title batayein (jaise: *"Assign task Q4 Report to Ankur"*).' };
    const emp = params.employee_id
      ? ctx.employees.find(e => e.id === Number(params.employee_id))
      : findEmployeeInText(`${params.employee_name || ''} ${params.raw_prompt || ''}`, ctx.employees);
    const priority = ['Low', 'Medium', 'High', 'Urgent'].includes(params.priority) ? params.priority : 'Medium';
    const dueDate = params.due_date || null;
    const [ins] = await pool.query(
      "INSERT INTO tasks (company_id, title, project_name, assigned_to_emp_id, assigned_by_user_id, priority, status, due_date) VALUES (?, ?, ?, ?, ?, ?, 'Pending', ?)",
      [cid, title, params.project_name || 'General', emp ? emp.id : null, req.user.id, priority, dueDate]
    );
    if (emp) {
      await pool.query(
        "INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, 'info', '/operations?tab=tasks')",
        [cid, emp.id, `📌 New Task: ${title}`, `${senderName} assigned you "${title}" (${priority}).`]
      ).catch(() => {});
    }
    await logAudit(pool, req, { action: 'AI_CREATE_TASK', entityType: 'task', entityId: ins.insertId, details: title });
    return {
      ok: true,
      actionTag: '✅ Task Created',
      link: { label: 'View Tasks Board', url: '/operations?tab=tasks' },
      message: `✅ **Task created!**\n• **Task:** ${title}\n• **Assigned To:** ${emp ? `${emp.full_name} (${emp.emp_code})` : 'Unassigned'}\n• **Priority:** ${priority}${dueDate ? `\n• **Due Date:** ${dueDate}` : ''}`
    };
  }

  if (action === 'apply_leave') {
    if (!ctx.myEmpId) return { ok: false, message: 'Leave apply karne ke liye aapka account employee profile se linked hona chahiye.' };
    const leaveType = ['Casual Leave', 'Sick Leave', 'Paid Leave', 'Unpaid Leave'].includes(params.leave_type) ? params.leave_type : 'Casual Leave';
    const startDate = params.start_date || localDateStr(1);
    const endDate = params.end_date || startDate;
    const days = Math.max(1, Math.round((new Date(endDate) - new Date(startDate)) / 86400000) + 1);
    const reason = String(params.reason || 'Personal leave via AI Copilot').trim();
    const [ins] = await pool.query(
      "INSERT INTO leaves (company_id, employee_id, leave_type, start_date, end_date, days, reason, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending')",
      [cid, ctx.myEmpId, leaveType, startDate, endDate, days, reason]
    );
    await logAudit(pool, req, { action: 'AI_APPLY_LEAVE', entityType: 'leave', entityId: ins.insertId, details: `${leaveType} (${days}d)` });
    return {
      ok: true,
      actionTag: '🌴 Leave Submitted',
      link: { label: 'Open Portal Leaves', url: '/portal' },
      message: `🌴 **Leave application submitted for approval!**\n• **Type:** ${leaveType}\n• **Dates:** ${startDate} to ${endDate} (**${days} day(s)**)\n• **Reason:** ${reason}\n• **Status:** Pending HR Approval`
    };
  }

  if (action === 'update_leave_status') {
    if (!ctx.isPrivileged) return { ok: false, message: '🔒 Leaves Approve/Reject sirf **Admin ya HR** kar sakte hain.' };
    const nextStatus = params.status === 'Rejected' ? 'Rejected' : 'Approved';
    if (params.approve_all) {
      const [resUp] = await pool.query("UPDATE leaves SET status = ?, admin_remark = 'Processed via WorkPulse AI' WHERE company_id = ? AND status = 'Pending'", [nextStatus, cid]);
      await logAudit(pool, req, { action: `AI_BULK_LEAVE_${nextStatus.toUpperCase()}`, entityType: 'leave', details: `${resUp.affectedRows} leaves` });
      return {
        ok: true,
        actionTag: `🌴 ${resUp.affectedRows} Leaves ${nextStatus}`,
        link: { label: 'Open Leave Management', url: '/leaves' },
        message: `🌴 **${resUp.affectedRows} pending leave request(s)** have been marked **${nextStatus}**!`
      };
    }
    const emp = params.employee_name ? findEmployeeInText(params.employee_name, ctx.employees) : null;
    const [pending] = await pool.query(
      emp
        ? "SELECT l.id, l.employee_id, l.leave_type, e.full_name FROM leaves l JOIN employees e ON l.employee_id=e.id WHERE l.company_id = ? AND l.employee_id = ? AND l.status = 'Pending' ORDER BY l.id DESC LIMIT 1"
        : "SELECT l.id, l.employee_id, l.leave_type, e.full_name FROM leaves l JOIN employees e ON l.employee_id=e.id WHERE l.company_id = ? AND l.status = 'Pending' ORDER BY l.id DESC LIMIT 1",
      emp ? [cid, emp.id] : [cid]
    );
    if (!pending.length) return { ok: false, message: 'Abhi koi matching **Pending Leave** nahi mili.' };
    const lv = pending[0];
    await pool.query("UPDATE leaves SET status = ?, admin_remark = 'Processed via WorkPulse AI' WHERE id = ? AND company_id = ?", [nextStatus, lv.id, cid]);
    await pool.query(
      "INSERT INTO notifications (company_id, employee_id, title, message, type) VALUES (?, ?, ?, ?, 'leave')",
      [cid, lv.employee_id, `Leave ${nextStatus}`, `Your ${lv.leave_type} request was ${nextStatus.toLowerCase()} by ${senderName}.`]
    ).catch(() => {});
    await logAudit(pool, req, { action: `AI_LEAVE_${nextStatus.toUpperCase()}`, entityType: 'leave', entityId: lv.id, details: `${lv.full_name} · ${lv.leave_type}` });
    return {
      ok: true,
      actionTag: `🌴 Leave ${nextStatus}`,
      link: { label: 'View Leaves', url: '/leaves' },
      message: `✅ **${lv.full_name}** ki **${lv.leave_type}** request **${nextStatus}** kar di gayi hai!`
    };
  }

  if (action === 'attendance_punch') {
    if (!ctx.myEmpId) return { ok: false, message: 'Attendance punch karne ke liye aapka account employee profile se linked hona chahiye.' };
    const today = localDateStr(0);
    const timeStr = new Date().toLocaleTimeString('en-US', { hour12: true, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const [[existing]] = await pool.query('SELECT id, check_in_time, check_out_time FROM attendance WHERE company_id = ? AND employee_id = ? AND date = ?', [cid, ctx.myEmpId, today]);

    if (params.mode === 'out') {
      if (!existing || !existing.check_in_time) return { ok: false, message: 'Aapne aaj check-in nahi kiya hai, pehle Check-In karein.' };
      if (existing.check_out_time) return { ok: false, message: `Aap already **${existing.check_out_time}** par Check-Out kar chuke hain.` };
      await pool.query('UPDATE attendance SET check_out_time = ?, work_hours = COALESCE(work_hours, 8.0) WHERE id = ? AND company_id = ?', [timeStr, existing.id, cid]);
      return { ok: true, actionTag: '⏱️ Checked Out', link: { label: 'Open Portal', url: '/portal' }, message: `⏱️ **Checked Out at ${timeStr}!** Have a great evening!` };
    }
    if (existing && existing.check_in_time) {
      return { ok: false, message: `Aap aaj already **${existing.check_in_time}** par Check-In kar chuke hain.` };
    }
    if (existing) {
      await pool.query("UPDATE attendance SET status = 'Present', check_in_time = ?, notes = 'AI Copilot Punch' WHERE id = ? AND company_id = ?", [timeStr, existing.id, cid]);
    } else {
      await pool.query("INSERT INTO attendance (company_id, employee_id, date, status, check_in_time, notes) VALUES (?, ?, ?, 'Present', ?, 'AI Copilot Punch')", [cid, ctx.myEmpId, today, timeStr]);
    }
    return { ok: true, actionTag: '⏱️ Checked In', link: { label: 'Open Portal', url: '/portal' }, message: `⏱️ **Attendance Checked In at ${timeStr}!** Status: Present.` };
  }

  if (action === 'schedule_meeting') {
    const title = String(params.title || 'Team Sync').trim();
    const mDate = params.meeting_date || localDateStr(1);
    const sTime = params.start_time || '11:00';
    const eTime = params.end_time || '12:00';
    const [ins] = await pool.query(
      `INSERT INTO meetings (company_id, title, meeting_date, start_time, end_time, meeting_type, organizer_user_id, organizer_name)
       VALUES (?, ?, ?, ?, ?, 'Team Sync', ?, ?)`,
      [cid, title, mDate, sTime, eTime, req.user.id, senderName]
    );
    const meetId = ins.insertId;
    const matched = [];
    if (Array.isArray(params.invitees) && params.invitees.length) {
      for (const name of params.invitees) {
        const emp = findEmployeeInText(name, ctx.employees);
        if (emp && !matched.some(x => x.id === emp.id)) matched.push(emp);
      }
    } else if (params.raw_prompt) {
      for (const emp of ctx.employees) {
        if (findEmployeeInText(params.raw_prompt, [emp])) matched.push(emp);
      }
    }
    for (const emp of matched) {
      await pool.query('INSERT IGNORE INTO meeting_participants (meeting_id, employee_id, rsvp_status) VALUES (?, ?, ?)', [meetId, emp.id, 'Pending']);
      await pool.query(
        "INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, 'meeting', '/engage?tab=meetings')",
        [cid, emp.id, `📅 Meeting Invite: ${title}`, `${senderName} invited you on ${mDate} (${sTime}–${eTime}).`]
      ).catch(() => {});
    }
    await logAudit(pool, req, { action: 'AI_SCHEDULE_MEETING', entityType: 'meeting', entityId: meetId, details: `${title} on ${mDate}` });
    return {
      ok: true,
      actionTag: '🗓️ Meeting Scheduled',
      link: { label: 'Open Meeting Scheduler', url: '/engage?tab=meetings' },
      message: `🗓️ **Meeting "${title}" scheduled!**\n• **Date & Time:** ${mDate} · ${sTime} – ${eTime}\n• **Invited:** ${matched.length ? matched.map(m => m.full_name).join(', ') : 'Open / Organizer'}`
    };
  }

  if (action === 'give_recognition') {
    const emp = params.employee_name ? findEmployeeInText(params.employee_name, ctx.employees) : findEmployeeInText(params.raw_prompt || '', ctx.employees);
    if (!emp) return { ok: false, message: 'Kis employee ko Kudos / Appreciation deni hai? Naam mention karein.' };
    const pts = Math.min(100, Math.max(10, Number(params.points) || 50));
    const msg = String(params.message || `Great work & dedication, ${emp.full_name}! Keep shining!`).trim();
    const [ins] = await pool.query(
      "INSERT INTO recognitions (company_id, recipient_id, sender_user_id, sender_name, sender_role, badge_type, badge_emoji, points, message) VALUES (?, ?, ?, ?, ?, 'Star Performer', '🌟', ?, ?)",
      [cid, emp.id, req.user.id, senderName, req.user.role, pts, msg]
    );
    await pool.query(
      "INSERT INTO notifications (company_id, employee_id, title, message, type, link_url) VALUES (?, ?, ?, ?, 'recognition', '/engage?tab=recognition')",
      [cid, emp.id, `🌟 Kudos from ${senderName}!`, `Awarded +${pts} pts: "${msg}"`]
    ).catch(() => {});
    return {
      ok: true,
      actionTag: '🏆 Kudos Sent',
      link: { label: 'View Recognition Wall', url: '/engage?tab=recognition' },
      message: `🏆 **Kudos (+${pts} pts 🌟) sent to ${emp.full_name}!**\n"${msg}"`
    };
  }

  if (action === 'create_ticket') {
    if (!ctx.myEmpId) return { ok: false, message: 'Ticket raise karne ke liye employee profile linked honi chahiye.' };
    const subject = String(params.subject || 'Support Request via AI').trim();
    const cat = ['HR', 'Payroll', 'IT', 'Facilities', 'Other'].includes(params.category) ? params.category : 'IT';
    const desc = String(params.description || subject).trim();
    const [ins] = await pool.query(
      "INSERT INTO support_tickets (company_id, employee_id, subject, category, priority, description, status) VALUES (?, ?, ?, ?, 'Medium', ?, 'Open')",
      [cid, ctx.myEmpId, subject, cat, desc]
    );
    return {
      ok: true,
      actionTag: '🎫 Ticket Raised',
      link: { label: 'Open HR Helpdesk', url: '/hr-suite?tab=tickets' },
      message: `🎫 **Helpdesk Ticket #${ins.insertId} raised!**\n• **Subject:** ${subject}\n• **Department:** ${cat}`
    };
  }

  if (action === 'add_holiday') {
    if (!ctx.isPrivileged) return { ok: false, message: '🔒 Holidays sirf **Admin ya HR** add kar sakte hain.' };
    const title = String(params.title || 'Company Holiday').trim();
    const hDate = params.holiday_date || localDateStr(7);
    await pool.query("INSERT INTO company_holidays (company_id, title, holiday_date, holiday_type) VALUES (?, ?, ?, 'Public')", [cid, title, hDate]);
    return { ok: true, actionTag: '📅 Holiday Added', link: { label: 'View Holidays', url: '/hr-suite?tab=holidays' }, message: `📅 **Holiday "${title}"** added for **${hDate}**!` };
  }

  if (action === 'post_chat') {
    const channel = params.channel === 'announcements' && ctx.isPrivileged ? 'announcements' : 'general';
    const text = String(params.message || '').trim();
    if (!text) return { ok: false, message: 'Team chat mein kya post karna hai?' };
    const [ins] = await pool.query(
      "INSERT INTO chat_messages (company_id, sender_user_id, sender_name, sender_role, sender_avatar, recipient_user_id, channel, message, delivery_status, delivered_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'delivered', NOW())",
      [cid, req.user.id, senderName, req.user.role, req.user.avatar || null, channel, text]
    );
    const [[saved]] = await pool.query('SELECT * FROM chat_messages WHERE id = ?', [ins.insertId]);
    if (saved) chatRealtime.broadcastCompany(cid, 'new_message', { message: { ...saved, read_by: [] } });
    return { ok: true, actionTag: `💬 Posted in #${channel}`, link: { label: 'Open Team Chat', url: '/engage?tab=chat' }, message: `💬 **Posted in #${channel}:**\n"${text}"` };
  }

  return null;
}

/* ==================== DETERMINISTIC FALLBACK PLANNER (NO API KEY NEEDED) ==================== */
function localPlanAndReply(question, ctx, history, req = null) {
  const q = String(question || '').trim();
  const low = q.toLowerCase();

  // 0. Send WhatsApp Message Command
  if (/(send\s*(a\s*)?whatsapp|whatsapp\s*(bhejo|karo|kr|send|message|msg|on|to|pe|par)\b|\bwa\s*(message|msg|bhejo)\b)/i.test(q)) {
    const phoneMatch = q.match(/(?:\+?\d[\d\s\-()]{8,16}\d)/);
    const emp = findEmployeeInText(q, ctx.employees);
    const to = phoneMatch ? normalizePhone(phoneMatch[0]) : (emp?.phone ? normalizePhone(emp.phone) : '');
    const aboutMatch = q.match(/(?:about|regarding|for|msg|message|ki|ke\s*liye|par|pe)\s+(.+)$/i);
    let message = aboutMatch ? aboutMatch[1].trim() : '';
    message = message.replace(/^(whatsapp\s*(par|pe|to|msg|message)?\s*)/i, '').trim();
    if (!message) {
      message = `Hello${emp ? ' ' + emp.full_name : ''}, please check your WorkPulse portal for a quick update from ${ctx.companyName}.`;
    }
    return { action: 'send_whatsapp', params: { to, employee_name: emp?.full_name, message, raw_prompt: q } };
  }

  // 1. Send Email Command
  if (/(send\s*(an?\s*)?(e?mail|mail)|mail\s*(bhejo|karo|kr|send)|email\s+to\b|\bmail\s+to\b)/i.test(q)) {
    const emailMatch = q.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    const emp = findEmployeeInText(q, ctx.employees);
    const to = emailMatch ? emailMatch[0] : (emp ? emp.email : '');
    const aboutMatch = q.match(/(?:about|regarding|for|subject|msg|message)\s+(.+)$/i);
    const topic = aboutMatch ? aboutMatch[1].trim() : '';
    const subjMatch = q.match(/subject\s*[:=]\s*([^,;\n]+)/i);
    const subject = subjMatch ? subjMatch[1].trim() : (topic ? `${topic.slice(0, 60)}` : `Update from ${ctx.companyName}`);
    const body = topic ? `Hello${emp ? ' ' + emp.full_name : ''},\n\nRegarding ${topic}.\n\nBest regards,\n${ctx.companyName}` : '';
    return { action: 'send_email', params: { to, subject, body, employee_name: emp?.full_name } };
  }

  // 2. Letter / Email Format Drafting vs Issuing Digital Letter
  const isLetterDraftOrFormat = /(format|formet|formate|template|templet|sample|specimen|example|draft|write|likho|compose)/i.test(q)
    && !/\bissue\b/i.test(low);

  if (isLetterDraftOrFormat && /(offer|increment|appraisal|experience|relieving|bonafide|resignation|joining|warning|appreciation|cover|leave\s*(application|mail|email)|l[ae]t+e?r|mail|email)/i.test(low)) {
    return { action: 'none', reply: buildDocumentFormatReply(q, ctx, req) };
  }

  // 2b. Issue Digital Letter Command (saves in DB & notifies employee)
  if (/(offer\s*l[ae]t+e?r|increment\s*l[ae]t+e?r|appraisal\s*l[ae]t+e?r|experience\s*l[ae]t+e?r|relieving\s*l[ae]t+e?r|bonafide\s*l[ae]t+e?r|l[ae]t+e?r\s*(banao|issue|create|generate))/i.test(q)) {
    let letter_type = 'Offer Letter';
    if (/increment|appraisal/i.test(low)) letter_type = 'Increment Letter';
    else if (/experience/i.test(low)) letter_type = 'Experience Letter';
    else if (/relieving/i.test(low)) letter_type = 'Relieving Letter';
    else if (/bonafide/i.test(low)) letter_type = 'Bonafide Letter';
    const salary = extractSalaryFromText(q);
    return {
      action: 'issue_letter',
      params: {
        letter_type,
        salary,
        effective_date: extractDateFromText(q, 0),
        apply_increment: letter_type === 'Increment Letter' && !!salary,
        raw_prompt: q
      }
    };
  }

  // 3. Create / Assign Task
  if (/(assign\s*(a\s*)?task|create\s*(a\s*)?task|new\s*task|task\s*(assign|banao|do|create))/i.test(q)) {
    const quoted = q.match(/['"]([^'"]+)['"]/);
    let title = quoted ? quoted[1] : q.replace(/(?:assign|create|new|add)\s*(?:a\s*)?task/i, '').replace(/\b(to|for)\s+[a-z\s]+$/i, '').trim();
    const priority = /urgent/i.test(low) ? 'Urgent' : (/high/i.test(low) ? 'High' : (/low/i.test(low) ? 'Low' : 'Medium'));
    return { action: 'create_task', params: { title: title || 'New Action Item', priority, due_date: extractDateFromText(q, 2), raw_prompt: q } };
  }

  // 4. Approve / Reject Leave (Admin/HR)
  if (/(approve|reject)\s*(all\s*)?(pending\s*)?leaves?/i.test(q) || /leave\s*(approve|reject)/i.test(q)) {
    const status = /reject/i.test(low) ? 'Rejected' : 'Approved';
    return { action: 'update_leave_status', params: { status, approve_all: /\ball\b/i.test(low), employee_name: q } };
  }

  // 5. Apply Leave (Employee)
  if (/(apply|request)\s*(for\s*)?(sick|casual|paid|unpaid)?\s*leave|chutti\s*(chahiye|apply)/i.test(q)) {
    let leave_type = 'Casual Leave';
    if (/sick/i.test(low)) leave_type = 'Sick Leave';
    else if (/paid/i.test(low)) leave_type = 'Paid Leave';
    const d = extractDateFromText(q, 1);
    const reasonMatch = q.match(/(?:for|reason|because)\s+(.+)$/i);
    return { action: 'apply_leave', params: { leave_type, start_date: d, end_date: d, reason: reasonMatch ? reasonMatch[1] : 'Submitted via WorkPulse AI' } };
  }

  // 6. Check-in / Check-out
  if (/(check\s*-?\s*in|punch\s*in|clock\s*in|mark\s*attendance)/i.test(q)) return { action: 'attendance_punch', params: { mode: 'in' } };
  if (/(check\s*-?\s*out|punch\s*out|clock\s*out)/i.test(q)) return { action: 'attendance_punch', params: { mode: 'out' } };

  // 7. Schedule Meeting
  if (/(schedule|book|create|set\s*up)\s*(a\s*)?meeting|meeting\s*(rakh|schedule|fix)/i.test(q)) {
    const quoted = q.match(/['"]([^'"]+)['"]/);
    const tr = extractTimeRange(q);
    return {
      action: 'schedule_meeting',
      params: { title: quoted ? quoted[1] : 'Team Sync', meeting_date: extractDateFromText(q, 1), start_time: tr.start, end_time: tr.end, raw_prompt: q }
    };
  }

  // 8. Recognition / Kudos
  if (/(give|send)\s*(a\s*)?(kudos|recognition|award)|recognize\s+/i.test(q)) {
    const ptsM = q.match(/(\d+)\s*(?:pts|points)/i);
    return { action: 'give_recognition', params: { points: ptsM ? Number(ptsM[1]) : 50, raw_prompt: q } };
  }

  // 9. Support Ticket
  if (/(raise|create|open)\s*(an?\s*)?(it|hr|payroll|support|helpdesk)?\s*ticket/i.test(q)) {
    const cat = /\bit\b/i.test(low) ? 'IT' : (/payroll|salary/i.test(low) ? 'Payroll' : 'HR');
    const sub = q.replace(/^(raise|create|open)\s*(an?\s*)?(it|hr|payroll|support|helpdesk)?\s*ticket\s*[:\-]?\s*/i, '').trim() || 'Support Request';
    return { action: 'create_ticket', params: { subject: sub, category: cat, description: q } };
  }

  // 10. Holiday / Team Chat Post
  if (/add\s*(a\s*)?holiday/i.test(q)) {
    const title = q.replace(/add\s*(a\s*)?holiday\s*/i, '').replace(/\bon\s+20\d{2}-\d{2}-\d{2}/i, '').trim() || 'Company Holiday';
    return { action: 'add_holiday', params: { title, holiday_date: extractDateFromText(q, 7) } };
  }
  if (/(post|announce|send)\s*(in|to)?\s*(#?general|#?announcements|team\s*chat)/i.test(q)) {
    const msg = q.replace(/^.*?:\s*/, '').trim();
    return { action: 'post_chat', params: { channel: /announcement/i.test(low) ? 'announcements' : 'general', message: msg !== q ? msg : q } };
  }

  // 11. Creative ChatGPT-style Drafting / Writing (Mail draft, JD, Interview Qs, Policies)
  if (/(draft|write|likho|compose|create|format|formet|template|sample)\s*(an?\s*)?(email|mail|welcome|resignation|job\s*description|jd|policy|announcement|message|l[ae]t+e?r)/i.test(q)) {
    if (/job|jd|hiring/i.test(low)) {
      return {
        action: 'none',
        reply: `### 💼 Draft Job Description — ${ctx.companyName}\n**Role:** ${q.replace(/.*for\s+/i, '').slice(0, 50) || 'Software Engineer'}\n**Employment:** Full-Time · Hybrid\n\n**Key Responsibilities:**\n• Design, build, and maintain scalable production features\n• Collaborate across product, QA, and engineering sprints\n• Write clean code and participate in peer reviews\n\n**Required Skills:**\n• 2+ years relevant experience & strong problem solving\n• Excellent communication and team ownership\n\n💡 _Aap chahein toh bol sakte hain: **"Post this job opening"** ya **HR Suite → Recruitment** mein publish kar sakte hain!_`
      };
    }
    return {
      action: 'none',
      reply: buildDocumentFormatReply(q, ctx, req)
    };
  }

  // 12. Conversational Q&A over live Company Data
  if (ctx.mode === 'employee') {
    if (/(leave|chutti|bache|balance)/.test(low)) {
      return { action: 'none', reply: `🌴 **Leave Summary (${ctx.companyName})**\n• Annual Allowance: **${ctx.leaves.allowance} days**\n• Used: **${ctx.leaves.used} days** · Pending: **${ctx.leaves.pending} days**\n• **Remaining Balance: ${ctx.leaves.remaining} days**\n\n💡 _Chutti apply karne ke liye likhein: **"Apply Casual Leave tomorrow for family event"**_` };
    }
    if (/(salary|payslip|pay|ctc|net|kitni|tankhwa)/.test(low)) {
      return { action: 'none', reply: ctx.payslip ? `💰 **Latest Payslip (${ctx.payslip.month})**: Gross **₹${Number(ctx.payslip.gross_salary).toLocaleString('en-IN')}** · Net **₹${Number(ctx.payslip.net_salary).toLocaleString('en-IN')}** (${ctx.payslip.status}).` : `💰 Abhi tak koi payslip generate nahi hua hai (${ctx.companyName}).` };
    }
    if (/(task|kaam|project|todo)/.test(low)) {
      return { action: 'none', reply: ctx.tasks.length ? `✅ **Your Tasks (${ctx.tasks.length})**:\n` + ctx.tasks.map(t => `• **${t.title}** (${t.priority}) — _${t.status}_`).join('\n') : '✅ Aapke paas abhi koi pending task nahi hai.' };
    }
  } else {
    if (/(pending|approval|leave|expense|ticket)/.test(low)) {
      return { action: 'none', reply: `📋 **Pending HR Actions (${ctx.companyName})**:\n• Pending Leaves: **${ctx.pendingLeaves}**\n• Pending Expenses: **${ctx.pendingExpenses.count}** (₹${ctx.pendingExpenses.amount.toLocaleString('en-IN')})\n• Open Tickets: **${ctx.openTickets}**\n\n💡 _Quick Action: **"Approve all pending leaves"**_` };
    }
    if (/(headcount|team|employee|department|summary|stats|kitne)/.test(low)) {
      const depts = ctx.departments.map(d => `• ${d.department}: **${d.cnt}**`).join('\n') || '• No active departments yet';
      return { action: 'none', reply: `📊 **${ctx.companyName} Live Snapshot**:\n• Total Headcount: **${ctx.headcount}** (Active: **${ctx.activeCount}**)\n• Present Today: **${ctx.todayPresent}**\n• Monthly Payroll Pool: **₹${ctx.monthlyGross.toLocaleString('en-IN')}**\n\n**Departments:**\n${depts}` };
    }
  }

  if (/(holiday|chhutti|calendar)/.test(low)) {
    return { action: 'none', reply: ctx.holidays.length ? `📅 **Upcoming Holidays**:\n` + ctx.holidays.map(h => `• **${h.title}** — ${String(h.holiday_date).slice(0, 10)}`).join('\n') : '📅 Koi upcoming holiday scheduled nahi hai.' };
  }
  if (/(policy|wfh|rule|handbook)/.test(low)) {
    return { action: 'none', reply: ctx.policies.length ? `📘 **Company Policies**:\n` + ctx.policies.map(p => `• **${p.title}**: ${p.summary.slice(0, 110)}`).join('\n') : '📘 Abhi koi company policy publish nahi hui hai.' };
  }

  return {
    action: 'none',
    _unmatchedGeneral: true
  };
}

let aiTableReady = false;
async function ensureAiTable(pool) {
  if (aiTableReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_chat_history (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      user_id INT NOT NULL,
      prompt TEXT NOT NULL,
      reply MEDIUMTEXT NOT NULL,
      source VARCHAR(40) DEFAULT 'smart-agent',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ai_comp_user (company_id, user_id)
    )
  `).catch(() => {});
  aiTableReady = true;
}

const hostCooldownUntil = new Map();

function connectProxyTunnel(proxyUrl, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = new URL(proxyUrl);
    const pPort = Number(p.port) || (p.protocol === 'https:' ? 443 : 8080);
    const auth = (p.username || p.password)
      ? { 'Proxy-Authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64') }
      : {};
    const proxyReq = http.request({
      host: p.hostname,
      port: pPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: { Host: `${targetHost}:${targetPort}`, ...auth },
      timeout: timeoutMs
    });
    proxyReq.on('connect', (res, socket) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`Proxy CONNECT HTTP ${res.statusCode}`));
      }
    });
    proxyReq.on('timeout', () => {
      const err = new Error(`Proxy timed out (${p.hostname})`);
      err.code = 'ETIMEDOUT';
      proxyReq.destroy(err);
    });
    proxyReq.on('error', reject);
    proxyReq.end();
  });
}

async function requestOnce(urlStr, options = {}, timeoutMs = 8000, family = 4, redirectLeft = 3) {
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const lib = isHttps ? https : http;
  const bodyStr = options.body != null ? String(options.body) : null;
  const headers = { ...(options.headers || {}) };
  if (bodyStr && !headers['Content-Length'] && !headers['content-length']) {
    headers['Content-Length'] = Buffer.byteLength(bodyStr, 'utf8');
  }
  const targetPort = parsed.port || (isHttps ? 443 : 80);
  const proxyUrl = isHttps ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) : (process.env.HTTP_PROXY || process.env.http_proxy);

  let agent;
  if (proxyUrl && isHttps) {
    const tunnelSock = await connectProxyTunnel(proxyUrl, parsed.hostname, targetPort, timeoutMs);
    const tlsSock = tls.connect({ socket: tunnelSock, servername: parsed.hostname });
    agent = false;
    const reqOpts = {
      createConnection: () => tlsSock,
      hostname: parsed.hostname,
      port: targetPort,
      path: `${parsed.pathname}${parsed.search}`,
      method: options.method || 'GET',
      headers,
      timeout: timeoutMs,
      agent: false
    };
    return await executeHttpReq(lib, parsed, reqOpts, bodyStr, options, timeoutMs, family, redirectLeft);
  }

  const reqOpts = {
    hostname: parsed.hostname,
    port: targetPort,
    path: `${parsed.pathname}${parsed.search}`,
    method: options.method || 'GET',
    headers,
    timeout: timeoutMs
  };
  if (family) reqOpts.family = family;
  return await executeHttpReq(lib, parsed, reqOpts, bodyStr, options, timeoutMs, family, redirectLeft);
}

function executeHttpReq(lib, parsed, reqOpts, bodyStr, options, timeoutMs, family, redirectLeft) {
  return new Promise((resolve, reject) => {
    const reqOut = lib.request(reqOpts, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 307, 308].includes(code) && res.headers.location && redirectLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, parsed).toString();
        return requestOnce(nextUrl, options, timeoutMs, family, redirectLeft - 1).then(resolve, reject);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: code >= 200 && code < 300,
          status: code,
          text: async () => rawText,
          json: async () => JSON.parse(rawText)
        });
      });
    });

    reqOut.on('timeout', () => {
      const err = new Error(`Request timed out after ${timeoutMs}ms (${parsed.hostname})`);
      err.code = 'ETIMEDOUT';
      reqOut.destroy(err);
    });
    reqOut.on('error', (err) => reject(err));
    if (bodyStr) reqOut.write(bodyStr);
    reqOut.end();
  });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 6000, skipCooldown = false) {
  const host = new URL(url).hostname;
  const cdUntil = hostCooldownUntil.get(host) || 0;
  if (!skipCooldown && Date.now() < cdUntil) {
    const err = new Error(`Skipped ${host} during network cooldown`);
    err.code = 'EHOSTCOOLDOWN';
    throw err;
  }

  try {
    return await requestOnce(url, options, timeoutMs, 4);
  } catch (err) {
    const retryable = err && ['ENOTFOUND', 'EAI_AGAIN', 'EAFNOSUPPORT', 'ETIMEDOUT', 'ENETUNREACH'].includes(err.code);
    if (retryable) {
      try {
        return await requestOnce(url, options, Math.min(8000, timeoutMs), 6);
      } catch (err6) {
        if (!skipCooldown && ['ECONNREFUSED', 'ENETUNREACH', 'ENOTFOUND'].includes(err6?.code || err.code)) {
          hostCooldownUntil.set(host, Date.now() + 120000);
        }
        throw err;
      }
    }
    throw err;
  }
}

function buildCompactCtx(ctx) {
  return {
    companyName: ctx.companyName,
    companyCode: ctx.companyCode,
    userRole: reqRoleFromCtx(ctx),
    todayDate: localDateStr(0),
    tomorrowDate: localDateStr(1),
    employees: ctx.employees.slice(0, 40).map(e => ({ id: e.id, name: e.full_name, email: e.email, dept: e.department, role: e.designation, salary: e.salary })),
    summary: ctx.mode === 'employee'
      ? { leaves: ctx.leaves, payslip: ctx.payslip, attendanceToday: ctx.attendanceToday, tasks: ctx.tasks, letters: ctx.letters }
      : { headcount: ctx.headcount, active: ctx.activeCount, presentToday: ctx.todayPresent, pendingLeaves: ctx.pendingLeaves, pendingExpenses: ctx.pendingExpenses, openTickets: ctx.openTickets },
    holidays: ctx.holidays,
    policies: ctx.policies
  };
}

function buildAgentSystemPrompt(ctx) {
  const compactCtx = buildCompactCtx(ctx);
  return `You are WorkPulse AI, an intelligent ChatGPT-like assistant & agentic HRMS Copilot for "${ctx.companyName}".
Answer ANY question — general knowledge, coding, math, translations, business strategy, creative writing, OR HR workspace actions — clearly in clean markdown matching the user's language (English or Hinglish).
Respond strictly as a valid JSON object:
{
  "action": "none" | "send_whatsapp" | "send_email" | "issue_letter" | "create_task" | "apply_leave" | "update_leave_status" | "attendance_punch" | "schedule_meeting" | "give_recognition" | "create_ticket" | "add_holiday" | "post_chat",
  "params": { ... },
  "reply": "helpful formatted markdown response"
}
Tool parameter schemas:
- send_whatsapp: { "to": "optional phone with country code", "employee_name": "optional", "message": "complete WhatsApp message text" }
- send_email: { "to": "email", "employee_name": "optional", "subject": "...", "body": "complete email body" }
- issue_letter: { "employee_name": "...", "letter_type": "Offer Letter|Increment Letter|Experience Letter|Relieving Letter|Bonafide Letter", "salary": number|null, "designation": "optional", "effective_date": "YYYY-MM-DD", "body_text": "full professional letter text", "apply_increment": boolean }
- create_task: { "title": "...", "employee_name": "optional", "priority": "Low|Medium|High|Urgent", "due_date": "YYYY-MM-DD" }
- apply_leave: { "leave_type": "Casual Leave|Sick Leave|Paid Leave|Unpaid Leave", "start_date": "YYYY-MM-DD", "end_date": "YYYY-MM-DD", "reason": "..." }
- update_leave_status: { "status": "Approved|Rejected", "approve_all": boolean, "employee_name": "optional" }
- attendance_punch: { "mode": "in|out" }
- schedule_meeting: { "title": "...", "meeting_date": "YYYY-MM-DD", "start_time": "HH:MM", "end_time": "HH:MM", "invitees": ["Name"] }
- give_recognition: { "employee_name": "...", "points": 50, "message": "..." }
- create_ticket: { "subject": "...", "category": "HR|Payroll|IT|Facilities|Other", "description": "..." }
- add_holiday: { "title": "...", "holiday_date": "YYYY-MM-DD" }
- post_chat: { "channel": "general|announcements", "message": "..." }
- none: use for ALL general ChatGPT Q&A, coding, math, GK, creative drafts, HR guidance, summaries.

LIVE COMPANY CONTEXT:\n${JSON.stringify(compactCtx)}`;
}

function safeParseLlmJson(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  const cleaned = txt.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (_) {}
  // (NEW) Model sometimes adds text around the JSON - try to extract the outer {...} block
  const first = cleaned.indexOf('{');
  const last = cleaned.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const parsed = JSON.parse(cleaned.slice(first, last + 1));
      if (parsed && typeof parsed === 'object' && ('action' in parsed || 'reply' in parsed)) return parsed;
    } catch (_) {}
  }
  return { action: 'none', reply: txt };
}

async function tryOpenAiCompatibleAgent(url, apiKey, model, question, ctx, history) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) return null;
  const maybeToolAction = /(whatsapp|e?mail|issue\s+.*letter|assign\s*task|create\s*task|approve|reject|apply\s*leave|check\s*-?\s*(in|out)|punch\s*(in|out)|schedule.*meeting|kudos|recognition|ticket|holiday|post\s+in\s+#)/i.test(question);

  async function callChat(useJsonMode) {
    const sys = useJsonMode
      ? buildAgentSystemPrompt(ctx)
      : `You are WorkPulse AI, a helpful ChatGPT-style assistant inside company "${ctx.companyName}". Answer the user's question directly, naturally, and thoroughly in clean Markdown (matching their language — English or Hinglish). You have live company summary context: ${JSON.stringify(buildCompactCtx(ctx).summary)}.`;
    const messages = [{ role: 'system', content: sys }];
    for (const h of history.slice(-6)) {
      if (h.prompt) messages.push({ role: 'user', content: String(h.prompt).slice(0, 700) });
      if (h.reply) messages.push({ role: 'assistant', content: String(h.reply).slice(0, 900) });
    }
    messages.push({ role: 'user', content: question });

    const payload = { model, messages, temperature: useJsonMode ? 0.35 : 0.65 };
    if (useJsonMode) payload.response_format = { type: 'json_object' };

    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cleanKey}`
      },
      body: JSON.stringify(payload)
    }, 15000);

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      console.warn(`[AI] Provider HTTP ${resp.status} (${model}, json=${useJsonMode}):`, errTxt.slice(0, 180));
      return { ok: false, status: resp.status, data: null };
    }
    const data = await resp.json();
    const raw = data?.choices?.[0]?.message?.content;
    return { ok: true, status: resp.status, parsed: useJsonMode ? safeParseLlmJson(raw) : (raw ? { action: 'none', reply: String(raw).trim() } : null) };
  }

  try {
    if (maybeToolAction) {
      const r1 = await callChat(true);
      if (r1.ok && r1.parsed) return r1.parsed;
      if (r1.status === 401 || r1.status === 403) return null;
    }
    const r2 = await callChat(false);
    return r2.ok ? r2.parsed : null;
  } catch (err) {
    const code = err?.code || err?.cause?.code || '';
    console.warn(`[AI] Provider error (${model}): ${code ? code + ' - ' : ''}${err.message}`);
    return null;
  }
}

/* ==================== AWS BEDROCK (NEW) ==================== */
// Uses the Bedrock Runtime "Converse" REST API with a Bedrock API key (bearer token).
// No AWS SDK needed. Config comes from .env:
//   AWS_BEARER_TOKEN_BEDROCK, AWS_BEDROCK_REGION, AWS_BEDROCK_MODEL_ID
let lastBedrockError = '';
let bedrockCooldownUntil = 0;

function cleanEnvVal(v) {
  return String(v || '').trim().replace(/^['"]|['"]$/g, '');
}

function isBedrockConfigured() {
  return !!cleanEnvVal(process.env.AWS_BEARER_TOKEN_BEDROCK) && !!cleanEnvVal(process.env.AWS_BEDROCK_MODEL_ID);
}

function bedrockHint(status, msg) {
  const m = String(msg || '').toLowerCase();
  if (status === 401 || status === 403 || m.includes('security token') || m.includes('not authorized') || m.includes('access denied')) {
    return 'Token invalid/expired ya model access enable nahi hai. Bedrock console mein naya API key banao aur Model access check karo.';
  }
  if (m.includes('on-demand throughput') || m.includes('inference profile')) {
    return 'Is model ke liye Inference Profile ID chahiye (apac. / global. prefix wala). Bedrock console > Cross-region inference se ID copy karke AWS_BEDROCK_MODEL_ID mein daalo.';
  }
  if (status === 404 || m.includes('model identifier is invalid') || m.includes('could not resolve')) {
    return 'Model ID galat hai ya is region (AWS_BEDROCK_REGION) mein available nahi hai.';
  }
  if (status === 429 || m.includes('throttl')) {
    return 'Rate limit / quota hit hua. Thoda ruk kar dobara try karo.';
  }
  if (status === 400 && m.includes('validation')) {
    return 'Request validation fail hui - model ID aur region match karte hain ya nahi check karo.';
  }
  return '';
}

async function tryBedrockAgent(question, ctx, history) {
  if (!isBedrockConfigured()) return null;
  if (Date.now() < bedrockCooldownUntil) return null;
  const token = cleanEnvVal(process.env.AWS_BEARER_TOKEN_BEDROCK);
  const modelId = cleanEnvVal(process.env.AWS_BEDROCK_MODEL_ID);
  const region = cleanEnvVal(process.env.AWS_BEDROCK_REGION) || cleanEnvVal(process.env.AWS_REGION) || 'us-east-1';

  const maybeToolAction = /(whatsapp|e?mail|issue\s+.*letter|assign\s*task|create\s*task|approve|reject|apply\s*leave|check\s*-?\s*(in|out)|punch\s*(in|out)|schedule.*meeting|kudos|recognition|ticket|holiday|post\s+in\s+#)/i.test(question);

  const systemText = maybeToolAction
    ? `${buildAgentSystemPrompt(ctx)}\n\nIMPORTANT: Output ONLY the raw JSON object. No markdown fences, no extra text before or after.`
    : `You are WorkPulse AI, a helpful ChatGPT-style assistant inside company "${ctx.companyName}". Answer the user's question directly, naturally and thoroughly in clean Markdown (match their language: English or Hinglish). Use fenced code blocks for code. Live company summary: ${JSON.stringify(buildCompactCtx(ctx).summary)}.`;

  // Converse API needs alternating user/assistant turns, starting with user
  const messages = [];
  for (const h of history.slice(-6)) {
    const p = String(h.prompt || '').trim().slice(0, 700);
    const r = String(h.reply || '').trim().slice(0, 900);
    if (p && r) {
      messages.push({ role: 'user', content: [{ text: p }] });
      messages.push({ role: 'assistant', content: [{ text: r }] });
    }
  }
  messages.push({ role: 'user', content: [{ text: question }] });

  const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(modelId)}/converse`;
  try {
    const resp = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        system: [{ text: systemText }],
        messages,
        inferenceConfig: { maxTokens: 2000 }
      })
    }, 15000);

    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      let apiMsg = errTxt.slice(0, 300);
      try { apiMsg = JSON.parse(errTxt).message || apiMsg; } catch (_) {}
      const hint = bedrockHint(resp.status, apiMsg);
      lastBedrockError = `HTTP ${resp.status}: ${apiMsg}${hint ? ' | ' + hint : ''}`;
      if ([401, 403, 404, 429].includes(resp.status)) {
        // Pause Bedrock retries for 10 min so terminal stays clean & chatbot falls back instantly
        bedrockCooldownUntil = Date.now() + 10 * 60 * 1000;
        console.log(`[AI] Bedrock unavailable (${resp.status}: ${apiMsg.slice(0, 90)}), using WorkPulse AI fallback cleanly.`);
      } else {
        console.warn(`[AI] Bedrock ${lastBedrockError} (model=${modelId}, region=${region})`);
      }
      return null;
    }

    const data = await resp.json();
    const raw = (data?.output?.message?.content || [])
      .map(c => (c && typeof c.text === 'string' ? c.text : ''))
      .join('')
      .trim();
    if (!raw) {
      lastBedrockError = 'Bedrock ne empty response diya.';
      return null;
    }
    lastBedrockError = '';
    bedrockCooldownUntil = 0;
    return maybeToolAction ? safeParseLlmJson(raw) : { action: 'none', reply: raw };
  } catch (err) {
    const code = err?.code || err?.cause?.code || '';
    lastBedrockError = `${code ? code + ' - ' : ''}${err.message}`;
    if (err?.code !== 'EHOSTCOOLDOWN') {
      bedrockCooldownUntil = Date.now() + 2 * 60 * 1000;
      console.log(`[AI] Bedrock skipped (${lastBedrockError}), using WorkPulse AI fallback.`);
    }
    return null;
  }
}

async function tryGeminiAgent(question, ctx, history) {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  try {
    const recentHist = history.slice(-6).map(h => `User: ${h.prompt}\nAssistant: ${h.reply}`).join('\n---\n');
    const prompt = `${buildAgentSystemPrompt(ctx)}\n\nRECENT CONVERSATION:\n${recentHist}\n\nUSER MESSAGE:\n${question}`;

    const resp = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        })
      },
      15000
    );
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      console.warn(`[AI] Gemini HTTP ${resp.status}:`, errTxt.slice(0, 180));
      return null;
    }
    const data = await resp.json();
    const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    return safeParseLlmJson(raw);
  } catch (err) {
    if (err?.code !== 'EHOSTCOOLDOWN') {
      console.warn(`[AI] Gemini error: ${err?.code ? err.code + ' - ' : ''}${err.message}`);
    }
    return null;
  }
}

async function tryConfiguredLlmAgent(question, ctx, history) {
  const openaiKey = String(process.env.OPENAI_API_KEY || '').trim();
  const geminiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const groqKey = String(process.env.GROQ_API_KEY || '').trim();

  // (NEW) AWS Bedrock first when configured
  if (isBedrockConfigured()) {
    const res = await tryBedrockAgent(question, ctx, history);
    if (res) return { source: 'aws-bedrock', plan: res };
  }

  if (openaiKey) {
    const res = await tryOpenAiCompatibleAgent(
      'https://api.openai.com/v1/chat/completions',
      openaiKey,
      process.env.OPENAI_MODEL || 'gpt-4o-mini',
      question,
      ctx,
      history
    );
    if (res) return { source: 'openai-gpt', plan: res };
  }
  const runGemini = async () => {
    if (!geminiKey) return null;
    const res = await tryGeminiAgent(question, ctx, history);
    return res ? { source: 'gemini-agent', plan: res } : null;
  };
  const runGroq = async () => {
    if (!groqKey) return null;
    const res = await tryOpenAiCompatibleAgent(
      'https://api.groq.com/openai/v1/chat/completions',
      groqKey,
      process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      question,
      ctx,
      history
    );
    return res ? { source: 'groq-llama', plan: res } : null;
  };

  if (geminiKey.startsWith('AIza')) {
    return (await runGemini()) || (await runGroq());
  }
  return (await runGroq()) || (await runGemini());
}

async function tryFreeChatGptLLM(question, ctx, history) {
  const cleanLlmOutput = (raw) => {
    let content = '';
    try {
      const parsed = JSON.parse(raw);
      content = parsed?.choices?.[0]?.message?.content || '';
    } catch (_) {
      content = raw;
    }
    const clean = String(content || '').trim();
    if (!clean || clean.length < 2 || /^<!doctype|^<html/i.test(clean) || /(rate\s*limit|bad\s*gateway|502|503|important notice.*deprecated)/i.test(clean.slice(0, 140))) {
      return null;
    }
    return clean;
  };

  const sysPrompt = `You are WorkPulse AI, a helpful ChatGPT-style assistant inside "${ctx.companyName}" (HR & Workspace SaaS). Answer ANY user question directly, accurately, and concisely in clean Markdown (in the same language/Hinglish as the user). Never respond with a robotic menu when someone asks a question.`;
  const messages = [{ role: 'system', content: sysPrompt }];
  for (const h of history.slice(-6)) {
    if (h.prompt) messages.push({ role: 'user', content: String(h.prompt).slice(0, 600) });
    if (h.reply) messages.push({ role: 'assistant', content: String(h.reply).slice(0, 800) });
  }
  messages.push({ role: 'user', content: question });

  try {
    const resp = await fetchWithTimeout('https://text.pollinations.ai/openai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai', messages })
    }, 18000, true);
    if (resp.ok) {
      const out = cleanLlmOutput(await resp.text());
      if (out) return out;
    }
  } catch (_) {}

  try {
    const getUrl = `https://text.pollinations.ai/${encodeURIComponent(question)}?model=openai`;
    const r2 = await fetchWithTimeout(getUrl, { method: 'GET' }, 14000, true);
    if (r2.ok) {
      const out = cleanLlmOutput(await r2.text());
      if (out) return out;
    }
  } catch (_) {}

  return null;
}

function trySafeArithmeticEval(expr) {
  const clean = String(expr || '').replace(/,/g, '').replace(/×/g, '*').replace(/÷/g, '/').trim();
  if (!clean || !/^[0-9+\-*/().%\s]+$/.test(clean)) return null;
  if (!/[+\-*/%]/.test(clean)) return null;
  try {
    const normalized = clean.replace(/(\d+(?:\.\d+)?)\s*%/g, '($1/100)');
    const val = Function(`"use strict"; return (${normalized});`)();
    if (typeof val === 'number' && Number.isFinite(val)) {
      return Number.isInteger(val) ? val : Number(val.toFixed(4));
    }
  } catch (_) {}
  return null;
}

function tryMathAndSalaryCalc(question) {
  const q = String(question || '').trim();
  const pctOf = q.match(/(\d+(?:,\d+)*(?:\.\d+)?)\s*%\s*(?:of|ka)\s*(\d+(?:,\d+)*(?:\.\d+)?)/i);
  if (pctOf) {
    const pct = Number(pctOf[1].replace(/,/g, ''));
    const base = Number(pctOf[2].replace(/,/g, ''));
    const res = (pct / 100) * base;
    return `🧮 **Percentage Calculation**\n• **${pct}% of ${base.toLocaleString('en-IN')}** = **${res.toLocaleString('en-IN')}**\n• Total after adding ${pct}%: **${(base + res).toLocaleString('en-IN')}**\n• Remaining after subtracting ${pct}%: **${(base - res).toLocaleString('en-IN')}**`;
  }
  const gstM = q.match(/(\d+(?:,\d+)*(?:\.\d+)?)\s*([+-])\s*(\d+(?:\.\d+)?)\s*%/i);
  if (gstM) {
    const base = Number(gstM[1].replace(/,/g, ''));
    const pct = Number(gstM[3]);
    const diff = (pct / 100) * base;
    const finalVal = gstM[2] === '+' ? base + diff : base - diff;
    return `🧮 **Calculation Result**\n• Base: **${base.toLocaleString('en-IN')}**\n• ${pct}%: **${diff.toLocaleString('en-IN')}**\n• **Final Answer: ${finalVal.toLocaleString('en-IN')}**`;
  }
  const lpaM = q.match(/(\d+(?:\.\d+)?)\s*lpa\b/i);
  if (lpaM && /(in\s*hand|salary|monthly|breakdown|ctc|kitna)/i.test(q)) {
    const lpa = Number(lpaM[1]);
    const annual = lpa * 100000;
    const monthlyGross = Math.round(annual / 12);
    const estPf = Math.min(1800, Math.round(monthlyGross * 0.4 * 0.12));
    const profTax = 200;
    const estInHand = Math.max(0, monthlyGross - estPf - profTax);
    return `💰 **Estimated CTC Breakdown for ${lpa} LPA**\n• **Annual CTC:** ₹${annual.toLocaleString('en-IN')}\n• **Monthly Gross:** ₹${monthlyGross.toLocaleString('en-IN')}\n• **Est. Employee PF:** ~₹${estPf.toLocaleString('en-IN')}/mo\n• **Est. Monthly In-Hand (before IT/TDS):** **~₹${estInHand.toLocaleString('en-IN')}/mo**`;
  }
  const stripped = q.replace(/^(?:calculate|calc|solve|what\s+is|eval|find|kitna\s+hoga|=)\s*/i, '').replace(/[?=]+$/g, '').trim();
  const val = trySafeArithmeticEval(stripped);
  if (val !== null) {
    return `🧮 **Answer:** \`${stripped}\` = **${Number(val).toLocaleString('en-IN')}**`;
  }
  return null;
}

function buildDocumentFormatReply(question, ctx, req) {
  const low = String(question || '').toLowerCase();
  const cname = ctx?.companyName || '[Company Name]';
  const signer = req?.user?.full_name || 'HR Manager';
  const today = localDateStr(0);

  if (/offer|joining/.test(low)) {
    return `### 📄 Professional Offer Letter Format — ${cname}

\`\`\`text
Date: ${today}
Ref: ${ctx?.companyCode || 'COMP'}-OFFER-001

To,
[Candidate Full Name]
[Candidate Address / Email]

Subject: Offer of Employment — [Job Title / Designation]

Dear [Candidate Name],

We are pleased to offer you the position of [Job Title] in the [Department] department at ${cname}, with an expected joining date of [Joining Date].

1. Compensation Package:
   • Monthly Gross Salary: ₹[Amount] (Annual CTC: ₹[Annual CTC])
   • Benefits: As per company HR policy (PF, Paid Leaves, Performance Bonus)

2. Working Hours & Location:
   • Work Mode: [On-Site / Hybrid / Remote] — [Office City]
   • Probation Period: [3 Months / 6 Months] from the date of joining

3. Acceptance:
   Please sign and return a copy of this letter by [Deadline Date] along with your KYC documents (Aadhaar, PAN, Educational Certificates).

We look forward to welcoming you to ${cname}!

Warm regards,
${signer}
Human Resources — ${cname}
\`\`\`

💡 _Direct system mein employee ko E-Sign PDF bhejne ke liye likhein:_ **"Issue Offer Letter to Ankur salary 60000"**`;
  }

  if (/increment|appraisal|promotion/.test(low)) {
    return `### 📈 Increment / Appraisal Letter Format — ${cname}

\`\`\`text
Date: ${today}

To,
[Employee Name] (Emp ID: [EMP-XXX])
[Designation], [Department]

Subject: Annual Performance Appraisal & Salary Revision

Dear [Employee Name],

In appreciation of your valuable contributions and performance at ${cname}, management is delighted to revise your compensation effective [Effective Date]:

• Revised Designation: [Designation]
• Revised Monthly Gross Salary: ₹[New Salary] (Revised CTC: ₹[Annual CTC])

All other terms and conditions of your employment remain unchanged. Wishing you continued growth with us!

Sincerely,
${signer}
Human Resources — ${cname}
\`\`\``;
  }

  if (/experience|relieving/.test(low)) {
    return `### 📜 Experience & Relieving Letter Format — ${cname}

\`\`\`text
Date: ${today}

TO WHOMSOEVER IT MAY CONCERN

This is to certify that [Employee Name] (Employee ID: [EMP-XXX]) was employed with ${cname} as [Designation] in the [Department] department from [Joining Date] to [Last Working Day].

During their tenure, their conduct, professionalism, and performance were found to be commendable. They have been relieved from all duties following completion of handover formalities, and all full & final dues are cleared.

We wish them all the best in their future endeavors.

Authorized Signatory,
${signer} — ${cname}
\`\`\``;
  }

  if (/resignation/.test(low)) {
    return `### ✉️ Professional Resignation Email Format

\`\`\`text
Subject: Resignation — [Your Full Name] ([Designation])

Dear [Manager / HR Name],

Please accept this email as formal notification that I am resigning from my position as [Your Designation] at ${cname}. My last working day will be [Last Working Date] as per the notice period.

I am grateful for the opportunities and support I received during my time here. I will ensure a smooth handover of all my tasks and documentation before my departure.

Thank you once again for everything.

Best regards,
[Your Full Name]
\`\`\``;
  }

  if (/leave/.test(low)) {
    return `### 🌴 Leave Application Email Format

\`\`\`text
Subject: Leave Request — [Leave Type] ([Start Date] to [End Date])

Dear [Manager Name],

I am writing to request [Sick / Casual / Earned] leave from [Start Date] to [End Date] ([Number] days) due to [personal work / medical reason].

I have coordinated with my teammates to ensure urgent deliverables remain on track, and I will be reachable on phone/WhatsApp in case of an emergency.

Kindly approve my leave request.

Thanks & regards,
[Your Full Name]
\`\`\``;
  }

  if (/bonafide|noc/.test(low)) {
    return `### 📄 Bonafide Certificate Format — ${cname}

\`\`\`text
Date: ${today}

TO WHOMSOEVER IT MAY CONCERN

This is to certify that [Employee Name] (Emp ID: [EMP-XXX]) is a bonafide full-time employee of ${cname}, working as [Designation] in the [Department] department since [Joining Date].

This certificate is issued at the employee's request for [Visa / Bank Account / Address Proof / Official] verification purposes.

Authorized Signatory,
${signer} — ${cname}
\`\`\``;
  }

  return `### ✉️ Professional Draft (${cname})

**Subject:** Regarding ${question.replace(/^(draft|write|likho|compose|create|format|formet)\s*/i, '').slice(0, 60) || 'Official Communication'}

\`\`\`text
Dear [Recipient Name],

I hope you are doing well. I am writing to share an update regarding [Topic / Purpose].

• Key Point 1: [Details / Date / Action Required]
• Key Point 2: [Next Steps]

Please let me know if you need any further information or clarification.

Warm regards,
${signer}
${cname}
\`\`\`

💡 _Tip: Isse seedha email karne ke liye likhein:_ **"Send email to name@email.com about ..."**`;
}

async function tryWikipediaSummary(question) {
  const m = String(question || '').trim().match(/^(?:what\s+is|what\s+are|who\s+is|who\s+was|explain|define|tell\s+me\s+about|about|meaning\s+of)\s+(?:an?\s+|the\s+)?(.+?)[?.!]*$/i);
  const rawTopic = m ? m[1] : String(question || '').trim();
  const topic = rawTopic.replace(/\b(in\s+simple\s+words|in\s+hindi|in\s+hinglish|briefly|kya\s+hai|kaun\s+hai|kya\s+hota\s+hai)\b/gi, '').replace(/[?.!]+$/g, '').trim();
  if (!topic || topic.length < 2 || topic.length > 80 || topic.split(/\s+/).length > 6) return null;
  try {
    // 1. Direct summary lookup
    const directUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic.replace(/\s+/g, '_'))}`;
    const resp = await fetchWithTimeout(directUrl, { headers: { Accept: 'application/json', 'User-Agent': 'WorkPulseAI/1.0' } }, 3500);
    if (resp.ok) {
      const data = await resp.json();
      if (data?.extract && data.type !== 'disambiguation') {
        return `### 📖 ${data.title || topic}\n${data.extract}${data.content_urls?.desktop?.page ? `\n\n[Read more on Wikipedia](${data.content_urls.desktop.page})` : ''}`;
      }
    }
    // 2. Opensearch fallback if capitalization/title differed
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(topic)}&limit=1&namespace=0&format=json`;
    const sResp = await fetchWithTimeout(searchUrl, { headers: { 'User-Agent': 'WorkPulseAI/1.0' } }, 3500);
    if (sResp.ok) {
      const sData = await sResp.json();
      const topTitle = Array.isArray(sData) && Array.isArray(sData[1]) ? sData[1][0] : null;
      if (topTitle) {
        const s2 = await fetchWithTimeout(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topTitle.replace(/\s+/g, '_'))}`, { headers: { Accept: 'application/json', 'User-Agent': 'WorkPulseAI/1.0' } }, 3500);
        if (s2.ok) {
          const d2 = await s2.json();
          if (d2?.extract) {
            return `### 📖 ${d2.title}\n${d2.extract}${d2.content_urls?.desktop?.page ? `\n\n[Read more on Wikipedia](${d2.content_urls.desktop.page})` : ''}`;
          }
        }
      }
    }
  } catch (_) {}
  return null;
}

function buildCodeOrTemplateFallback(question, ctx, req) {
  const low = question.toLowerCase();
  if (/(offer|increment|appraisal|experience|relieving|bonafide|resignation|cover\s*letter|leave\s*(application|format)|l[ae]t+e?r|form[ae]t|templet|template)/i.test(low) && !/(coding|json\s*format|date\s*format)/i.test(low)) {
    return buildDocumentFormatReply(question, ctx, req);
  }
  if (/fibonacci/.test(low)) {
    return `### 💻 Fibonacci Sequence\n\`\`\`javascript\nfunction fibonacci(n) {\n  const seq = [0, 1];\n  for (let i = 2; i < n; i++) {\n    seq.push(seq[i - 1] + seq[i - 2]);\n  }\n  return seq.slice(0, Math.max(0, n));\n}\nconsole.log(fibonacci(8)); // [0, 1, 1, 2, 3, 5, 8, 13]\n\`\`\``;
  }
  if (/reverse\s+(a\s+)?string|palindrome/.test(low)) {
    return `### 💻 Reverse String / Palindrome Check\n\`\`\`javascript\nconst reverseStr = (s) => [...String(s)].reverse().join('');\nconst isPalindrome = (s) => {\n  const clean = String(s).toLowerCase().replace(/[^a-z0-9]/g, '');\n  return clean === reverseStr(clean);\n};\nconsole.log(reverseStr('WorkPulse'));\n\`\`\``;
  }
  if (/factorial/.test(low)) {
    return `### 💻 Factorial Function\n\`\`\`javascript\nfunction factorial(n) {\n  if (n < 0) return null;\n  let res = 1;\n  for (let i = 2; i <= n; i++) res *= i;\n  return res;\n}\nconsole.log(factorial(5)); // 120\n\`\`\``;
  }
  if (/prime\s*number/.test(low)) {
    return `### 💻 Prime Number Check\n\`\`\`javascript\nfunction isPrime(n) {\n  if (n < 2) return false;\n  for (let i = 2; i * i <= n; i++) {\n    if (n % i === 0) return false;\n  }\n  return true;\n}\nconsole.log(isPrime(17)); // true\n\`\`\``;
  }
  if (/sql\s*(query|join)|second\s*highest\s*salary/.test(low)) {
    return `### 🗄️ Useful SQL Examples\n\`\`\`sql\n-- Second highest salary\nSELECT MAX(salary) AS second_highest\nFROM employees\nWHERE salary < (SELECT MAX(salary) FROM employees);\n\n-- Department headcount\nSELECT department, COUNT(*) AS total\nFROM employees\nGROUP BY department;\n\`\`\``;
  }
  if (/interview\s+questions?/.test(low)) {
    const role = question.replace(/.*for\s+/i, '').replace(/[?.!]+$/g, '').trim() || 'Full-Stack Developer';
    return `### 🎯 Top Interview Questions — ${role}\n1. Walk me through a challenging production bug you solved recently and how you debugged it.\n2. How do you design systems for scalability, security, and clean error handling?\n3. Explain a recent project architecture — why did you choose that database & API pattern?\n4. How do you prioritize tasks when deadlines shift unexpectedly?\n5. What metrics or tests do you check before shipping to production?`;
  }
  return null;
}

async function answerGeneralLikeChatGpt(question, ctx, history, req) {
  const q = String(question || '').trim();
  const low = q.toLowerCase();

  // 1. Live free ChatGPT-like LLM endpoint (works with zero API key when internet is available)
  const freeReply = await tryFreeChatGptLLM(q, ctx, history);
  if (freeReply) {
    return { source: 'chatgpt-free', reply: freeReply };
  }

  // 2. Fast local math, percentage, GST & CTC calculator
  const mathReply = tryMathAndSalaryCalc(q);
  if (mathReply) {
    return { source: 'smart-calc', reply: mathReply };
  }

  // 3. Conversational greetings & ChatGPT-style banter
  if (/(how\s+are\s+you|kaise\s+ho|kya\s+haal|all\s+good|k[ay]+\s*k[ar]+\s*rh[ae]+\s*ho|kya\s+chal\s+raha|what'?s\s+up|wassup)/i.test(low)) {
    const name = req.user.full_name || req.user.username || 'dost';
    return {
      source: 'smart-agent',
      reply: `😊 Hello **${name}**! Main bilkul badhiya hoon aur aapke kaam ke liye ready hoon — bataiye aaj kya madad karoon? (Koi bhi coding, writing, HR task, ya general sawaal pooch sakte hain!)`
    };
  }
  if (/^(hi+|hello+|hey+|hii+|namaste|good\s*(morning|afternoon|evening)|yo|sup)[\s!.,?]*$/i.test(low)) {
    const name = req.user.full_name || req.user.username || 'there';
    return {
      source: 'smart-agent',
      reply: `👋 Hello **${name}**! Main badhiya hoon — bataiye aaj main aapki kya madad kar sakta hoon?\n\nAap mujhse **ChatGPT ki tarah kuch bhi pooch sakte hain** (coding, writing, math, interview Qs, explanations) ya seedha **${ctx.companyName}** ke tasks karwa sakte hain:\n• 💬 WhatsApp / ✉️ Email bhejna\n• 📜 Offer / Increment Letter issue karna\n• ✅ Tasks assign karna, leaves approve karna & live company stats dekhna`
    };
  }
  if (/^(thanks?|thank\s*you|shukriya|dhanyawad|thx|ok+|okay|great|nice|awesome|cool)[\s!.]*$/i.test(low)) {
    return {
      source: 'smart-agent',
      reply: `🙌 Welcome! Aur kuch chahiye ho toh bas type kar dijiye.`
    };
  }
  if (/(who\s+are\s+you|tum\s+kaun\s+ho|what\s+is\s+your\s+name|your\s+name)/i.test(low)) {
    return {
      source: 'smart-agent',
      reply: `✨ Main **WorkPulse AI** hoon — aapka **ChatGPT-style Assistant & HR Copilot** for **${ctx.companyName}**. Main coding, writing, calculations, general Q&A ke saath-saath aapke company ke emails, WhatsApp alerts, letters, leaves aur tasks bhi run karta hoon.`
    };
  }
  if (/(today'?s?\s*date|what\s*(day|date|time)\s*is|aaj\s*(kaunsi\s*)?(date|din|tarikh))/i.test(low)) {
    const now = new Date();
    const formatted = now.toLocaleDateString('en-IN', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const timeStr = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    return {
      source: 'smart-agent',
      reply: `📅 Aaj **${formatted}** hai, aur abhi server time **${timeStr}** hai.`
    };
  }
  if (/joke|funny|hasao|mazak/i.test(low)) {
    return {
      source: 'smart-agent',
      reply: `😄 **Tech & HR Joke:**\n_Developer:_ "Maine production mein ek chhota sa CSS change kiya hai."\n_HR Manager:_ "Nice! Toh Friday evening chutti reject kar doon?" 😅`
    };
  }

  // 4. Built-in document formats, code snippets & interview templates
  const templateReply = buildCodeOrTemplateFallback(q, ctx, req);
  if (templateReply) {
    return { source: 'smart-agent', reply: templateReply };
  }

  // 5. Wikipedia + DuckDuckGo factual lookup (free, no key needed)
  const wikiReply = await tryWikipediaSummary(q);
  if (wikiReply) {
    return { source: 'knowledge-wiki', reply: wikiReply };
  }
  try {
    const ddgResp = await fetchWithTimeout(`https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`, { headers: { 'User-Agent': 'WorkPulseAI/1.0' } }, 3500);
    if (ddgResp.ok) {
      const ddg = await ddgResp.json();
      if (ddg?.AbstractText) {
        return { source: 'knowledge-ddg', reply: `### 📖 ${ddg.Heading || q}\n${ddg.AbstractText}${ddg.AbstractURL ? `\n\n[Source](${ddg.AbstractURL})` : ''}` };
      }
    }
  } catch (_) {}

  // 6. Clean smart helpful response without exposing raw internal stack/provider errors in user chat
  return {
    source: 'smart-agent',
    reply: `### ✨ WorkPulse AI — "${q.slice(0, 75)}"\nMain is task mein aapki help kar sakta hoon! Thoda aur specific likhein:\n• **Letter / Email Format:** _"Write offer letter format"_, _"Resignation email format"_, _"Leave application format"_\n• **HR Actions:** _"Issue Offer Letter to Ankur salary 60000"_, _"Ankur ko WhatsApp par message bhejo"_, _"Company summary"_\n• **Calculations:** _"25% of 48000"_, _"8 LPA in hand salary"_\n• **Topics & Code:** _"What is Kubernetes"_, _"Fibonacci code"_, _"Interview questions for React"_`
  };
}

function reqRoleFromCtx(ctx) {
  return ctx.mode === 'employee' ? 'employee' : 'admin/hr';
}

// GET /api/ai/history
router.get('/history', async (req, res) => {
  try {
    const pool = getPool();
    await ensureAiTable(pool);
    const [rows] = await pool.query(
      'SELECT id, prompt, reply, source, created_at FROM ai_chat_history WHERE company_id = ? AND user_id = ? ORDER BY id ASC LIMIT 40',
      [req.user.company_id || 1, req.user.id]
    );
    const suggestions = isPriv(req)
      ? [
          { label: '📊 Company summary', text: 'Company summary', send: true },
          { label: '💬 Send WhatsApp...', text: 'Ankur ko WhatsApp par meeting reminder bhejo', send: false },
          { label: '✉️ Send Mail...', text: 'Send email to name@email.com about ', send: false },
          { label: '📜 Issue Offer Letter...', text: 'Issue Offer Letter to Ankur salary 60000', send: false },
          { label: '🧮 Calc CTC', text: '8 LPA in hand salary', send: true },
          { label: '🌴 Approve Leaves', text: 'Approve all pending leaves', send: true }
        ]
      : [
          { label: '🌴 My Leave Balance', text: 'Mere kitne leaves bache hai?', send: true },
          { label: '⏱️ Check Me In', text: 'Check me in today', send: true },
          { label: '🏖️ Apply Leave...', text: 'Apply Casual Leave tomorrow for personal work', send: false },
          { label: '💰 Latest Payslip', text: 'Latest salary payslip', send: true },
          { label: '🎫 Raise IT Ticket...', text: 'Raise IT ticket: ', send: false }
        ];
    res.json({ history: rows, suggestions });
  } catch (err) {
    res.status(500).json({ message: 'Could not load AI chat history.' });
  }
});

// POST /api/ai/ask
router.post('/ask', async (req, res) => {
  try {
    const question = String(req.body.question || '').trim().slice(0, 1200);
    if (!question) return res.status(400).json({ message: 'Please enter a prompt or command.' });

    const pool = getPool();
    await ensureAiTable(pool);
    const cid = req.user.company_id || 1;
    const ctx = await gatherCompanyContext(pool, req);
    const [histRows] = await pool.query(
      'SELECT prompt, reply FROM ai_chat_history WHERE company_id = ? AND user_id = ? ORDER BY id DESC LIMIT 6',
      [cid, req.user.id]
    );
    const history = histRows.reverse();

    let source = 'smart-agent';
    let plan = null;
    const llmHit = await tryConfiguredLlmAgent(question, ctx, history);
    if (llmHit) {
      source = llmHit.source;
      plan = llmHit.plan;
    } else {
      plan = localPlanAndReply(question, ctx, history, req);
      if (!plan || plan._unmatchedGeneral) {
        const gen = await answerGeneralLikeChatGpt(question, ctx, history, req);
        source = gen.source;
        plan = { action: 'none', reply: gen.reply };
      }
    }

    let finalReply = (plan && plan.reply) || '';
    let actionMeta = null;

    if (plan && plan.action && plan.action !== 'none') {
      const result = await executeAiAction(plan.action, { ...(plan.params || {}), raw_prompt: question }, pool, req, ctx, history);
      if (result) {
        finalReply = result.message;
        if (result.ok) {
          actionMeta = { tag: result.actionTag, link: result.link || null };
        }
      }
    }

    if (!finalReply) {
      finalReply = 'Done!';
    }

    await pool.query(
      'INSERT INTO ai_chat_history (company_id, user_id, prompt, reply, source) VALUES (?, ?, ?, ?, ?)',
      [cid, req.user.id, question, finalReply, source]
    );

    res.json({ reply: finalReply, source, actionMeta });
  } catch (err) {
    console.error('AI Copilot error:', err);
    res.status(500).json({ message: 'AI Assistant could not complete that action.' });
  }
});

// DELETE /api/ai/history
router.delete('/history', async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('DELETE FROM ai_chat_history WHERE company_id = ? AND user_id = ?', [req.user.company_id || 1, req.user.id]);
    res.json({ message: 'AI chat history cleared.' });
  } catch (err) {
    res.status(500).json({ message: 'Could not clear history.' });
  }
});

module.exports = router;