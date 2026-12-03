/**
 * Security & Activity Audit Logger Helper
 * Records Admin/HR/Employee workspace actions scoped by company_id.
 */
async function logAudit(pool, req, { action, entityType, entityId = null, details = '' }) {
  try {
    if (!req || !req.user) return;
    const cid = req.user.company_id || 1;
    const actorName = req.user.full_name || req.user.username || req.user.email || 'User';
    await pool.query(
      `INSERT INTO audit_logs (company_id, actor_user_id, actor_name, actor_role, action, entity_type, entity_id, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [cid, req.user.id || null, actorName, req.user.role || 'user', action, entityType, entityId ? String(entityId) : null, details || null]
    );
  } catch (_) {}
}

module.exports = { logAudit };
