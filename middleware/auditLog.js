// middleware/auditLog.js
const pool = require("../config/database");

/**
 * Write an audit-log row. ALWAYS persists organization_id from the
 * authenticated request — never relies on the column DEFAULT.
 */
const auditLog = async (
  req,
  action,
  entityType,
  entityId,
  oldValues = null,
  newValues = null,
) => {
  try {
    const userId = req.user?.id ?? null;
    const orgId = req.user?.organization_id ?? null;
    const ipAddress =
      (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      req.ip ||
      req.connection?.remoteAddress ||
      null;

    // Refuse to write an unattributed row. A missed log is recoverable;
    // a row tagged with the WRONG org is silent data corruption.
    if (!orgId) {
      console.warn(
        `[auditLog] SKIPPED — no organization_id. ` +
          `action=${action} entity=${entityType}#${entityId ?? "-"} ` +
          `user=${userId ?? "anonymous"} ip=${ipAddress}`,
      );
      return;
    }

    await pool.query(
      `INSERT INTO audit_logs
         (user_id, organization_id, action, entity_type, entity_id,
          old_values, new_values, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        orgId,
        action,
        entityType,
        entityId,
        oldValues ? JSON.stringify(oldValues) : null,
        newValues ? JSON.stringify(newValues) : null,
        ipAddress,
      ],
    );
  } catch (error) {
    console.error("[auditLog] write failed:", error);
  }
};

module.exports = auditLog;
