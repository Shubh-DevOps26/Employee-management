/**
 * Multi-Tenant Real-Time SSE Hub for Internal Chat (Strict Company Isolation):
 * - Online / Offline Presence + Last Seen tracking per company_id
 * - Real-Time Message Push (Channels & Direct Messages) scoped to company_id
 * - Live Typing Indicators scoped to company_id
 * - Delivery Status Upgrades (Sent -> Delivered -> Read)
 * - Per-User Read Receipts Broadcast
 */

const clients = new Map(); // userId -> Set<{ res, companyId }>
const offlineTimers = new Map(); // userId -> Timeout

function formatNowSql() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function sendEvent(res, eventName, payload) {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch (_) {}
}

function broadcastCompany(companyId, eventName, payload, excludeUserId = null) {
  const cid = Number(companyId);
  for (const [uid, set] of clients.entries()) {
    if (excludeUserId !== null && Number(uid) === Number(excludeUserId)) continue;
    for (const entry of set) {
      if (Number(entry.companyId) === cid) {
        sendEvent(entry.res, eventName, payload);
      }
    }
  }
}

function sendToUsers(userIds, eventName, payload, companyId = null) {
  const unique = new Set((userIds || []).map(Number).filter(Boolean));
  for (const uid of unique) {
    const set = clients.get(uid);
    if (!set) continue;
    for (const entry of set) {
      if (companyId !== null && Number(entry.companyId) !== Number(companyId)) continue;
      sendEvent(entry.res, eventName, payload);
    }
  }
}

function isUserOnline(userId, companyId = null) {
  const set = clients.get(Number(userId));
  if (!set || set.size === 0) return false;
  if (companyId === null) return true;
  for (const entry of set) {
    if (Number(entry.companyId) === Number(companyId)) return true;
  }
  return false;
}

function getOnlineUserIds(companyId = null) {
  const out = [];
  for (const [uid, set] of clients.entries()) {
    if (!set || set.size === 0) continue;
    if (companyId === null) {
      out.push(uid);
    } else {
      for (const entry of set) {
        if (Number(entry.companyId) === Number(companyId)) {
          out.push(uid);
          break;
        }
      }
    }
  }
  return out;
}

function addClient(userId, companyId, res, onGoneCallback) {
  const uid = Number(userId);
  const cid = Number(companyId) || 1;
  if (offlineTimers.has(uid)) {
    clearTimeout(offlineTimers.get(uid));
    offlineTimers.delete(uid);
  }

  const wasOnline = isUserOnline(uid, cid);
  if (!clients.has(uid)) clients.set(uid, new Set());
  const clientObj = { res, companyId: cid };
  clients.get(uid).add(clientObj);

  if (!wasOnline) {
    broadcastCompany(cid, 'presence', {
      user_id: uid,
      online: true,
      last_seen_at: formatNowSql()
    }, uid);
  }

  const pingInterval = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch (_) {
      clearInterval(pingInterval);
    }
  }, 20000);

  return () => {
    clearInterval(pingInterval);
    const set = clients.get(uid);
    if (set) {
      set.delete(clientObj);
      if (set.size === 0) {
        clients.delete(uid);
        const t = setTimeout(() => {
          offlineTimers.delete(uid);
          if (!isUserOnline(uid)) {
            const ts = formatNowSql();
            broadcastCompany(cid, 'presence', {
              user_id: uid,
              online: false,
              last_seen_at: ts
            });
            if (typeof onGoneCallback === 'function') onGoneCallback(ts);
          }
        }, 1800);
        offlineTimers.set(uid, t);
      }
    }
  };
}

module.exports = {
  formatNowSql,
  sendEvent,
  broadcastCompany,
  sendToUsers,
  isUserOnline,
  getOnlineUserIds,
  addClient
};
