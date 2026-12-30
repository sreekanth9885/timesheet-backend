// controllers/incidentsController.js
const pool = require("../config/database");
const auditLog = require("../middleware/auditLog");

const ROLES = { SUPER_ADMIN: 1, ORG_ADMIN: 2, EMPLOYEE: 3 };

function requireOrg(req) {
  const orgId = req.user?.organization_id;
  if (!orgId) {
    throw Object.assign(new Error("Organization context missing"), {
      status: 403,
    });
  }
  return Number(orgId);
}

async function findUserInOrg(userId, orgId) {
  const [rows] = await pool.query(
    `SELECT id, first_name, last_name, role_id FROM users
      WHERE id = ? AND organization_id = ? LIMIT 1`,
    [userId, orgId],
  );
  return rows[0] || null;
}

/* ── GET /api/incidents ──────────────────────────────── */
exports.getAll = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE;

    let {
      page = 1,
      limit = 10,
      search = "",
      status_group = "", // "active" | "pending_review" | "resolved"
      status = "",
      severity = "",
      priority = "",
      filter_type = "",
      filter_id = "",
      assigned_to = "",
    } = req.query;

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Math.min(100, Number(limit) || 10));
    const offset = (pageNum - 1) * limitNum;

    let where = `WHERE i.organization_id = ?`;
    const params = [orgId];

    // Employees only see incidents they created or are assigned to
    if (isEmployee) {
      where += ` AND (i.assigned_to = ? OR i.created_by = ?)`;
      params.push(req.user.id, req.user.id);
    }

    if (search) {
      where += ` AND (i.incident_number LIKE ? OR i.title LIKE ? OR i.description LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (status_group === "active") {
      where += ` AND i.status IN ('open','in_progress')`;
    } else if (status_group === "pending_review") {
      where += ` AND i.status = 'on_hold'`;
    } else if (status_group === "resolved") {
      where += ` AND i.status IN ('resolved','closed')`;
    }

    if (status) {
      where += ` AND i.status = ?`;
      params.push(status);
    }
    if (severity) {
      where += ` AND i.severity = ?`;
      params.push(severity);
    }
    if (priority) {
      where += ` AND i.priority = ?`;
      params.push(priority);
    }

    if (filter_type === "project" && filter_id) {
      where += ` AND i.project_id = ?`;
      params.push(Number(filter_id));
    } else if (filter_type === "department" && filter_id) {
      where += ` AND i.department_id = ?`;
      params.push(Number(filter_id));
    }

    if (assigned_to) {
      where += ` AND i.assigned_to = ?`;
      params.push(Number(assigned_to));
    }

    const [[countRow]] = await pool.query(
      `SELECT COUNT(*) AS total FROM incidents i ${where}`,
      params,
    );
    const total = Number(countRow.total) || 0;

    const [rows] = await pool.query(
      `SELECT
          i.id, i.incident_number, i.title, i.description,
          i.root_cause, i.resolution_action,
          i.severity, i.priority, i.status,
          i.target_resolution, i.estimated_hours, i.resolved_at,
          i.project_id, p.project_code, p.name AS project_name,
          i.department_id, d.name AS department_name,
          i.assigned_to,
          CONCAT(u.first_name, ' ', u.last_name) AS assigned_to_name,
          i.created_by,
          CONCAT(cb.first_name, ' ', cb.last_name) AS created_by_name,
          i.created_at, i.updated_at
       FROM incidents i
       LEFT JOIN projects p
         ON p.id = i.project_id AND p.organization_id = i.organization_id
       LEFT JOIN departments d
         ON d.id = i.department_id AND d.organization_id = i.organization_id
       LEFT JOIN users u
         ON u.id = i.assigned_to AND u.organization_id = i.organization_id
       LEFT JOIN users cb
         ON cb.id = i.created_by AND cb.organization_id = i.organization_id
       ${where}
       ORDER BY
         FIELD(i.status, 'open', 'in_progress', 'on_hold', 'resolved', 'closed'),
         i.created_at DESC,
         i.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limitNum, offset],
    );

    res.json({
      success: true,
      data: rows,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── GET /api/incidents/stats ────────────────────────── */
exports.getStats = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE;

    let where = `WHERE i.organization_id = ?`;
    const params = [orgId];
    if (isEmployee) {
      where += ` AND (i.assigned_to = ? OR i.created_by = ?)`;
      params.push(req.user.id, req.user.id);
    }

    /* Critical active count + title of most recent */
    const [[critRow]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM incidents i
         ${where} AND i.severity = 'critical'
         AND i.status IN ('open','in_progress','on_hold')`,
      params,
    );
    const [critList] = await pool.query(
      `SELECT i.title FROM incidents i
         ${where} AND i.severity = 'critical'
         AND i.status IN ('open','in_progress','on_hold')
        ORDER BY i.created_at DESC, i.id DESC LIMIT 1`,
      params,
    );

    /* Active non-critical breakdown by severity */
    const [[activeRow]] = await pool.query(
      `SELECT
          SUM(CASE WHEN i.severity = 'high'   THEN 1 ELSE 0 END) AS major,
          SUM(CASE WHEN i.severity = 'medium' THEN 1 ELSE 0 END) AS moderate,
          SUM(CASE WHEN i.severity = 'low'    THEN 1 ELSE 0 END) AS minor,
          COUNT(*) AS total
         FROM incidents i
         ${where} AND i.status IN ('open','in_progress','on_hold')
         AND i.severity <> 'critical'`,
      params,
    );

    /* Tab counts */
    const [[activeTabRow]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM incidents i
         ${where} AND i.status IN ('open','in_progress')`,
      params,
    );
    const [[pendingRow]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM incidents i
         ${where} AND i.status = 'on_hold'`,
      params,
    );
    const [[resolvedRow]] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM incidents i
         ${where} AND i.status IN ('resolved','closed')`,
      params,
    );

    /* Avg resolution time — last 7 days vs previous 7 days */
    const [[avgRow]] = await pool.query(
      `SELECT AVG(TIMESTAMPDIFF(MINUTE, i.created_at, i.resolved_at)) / 60 AS avg_h
         FROM incidents i
         ${where} AND i.resolved_at IS NOT NULL
         AND i.resolved_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)`,
      params,
    );
    const [[prevRow]] = await pool.query(
      `SELECT AVG(TIMESTAMPDIFF(MINUTE, i.created_at, i.resolved_at)) / 60 AS avg_h
         FROM incidents i
         ${where} AND i.resolved_at IS NOT NULL
         AND i.resolved_at >= DATE_SUB(NOW(), INTERVAL 14 DAY)
         AND i.resolved_at <  DATE_SUB(NOW(), INTERVAL 7 DAY)`,
      params,
    );

    const avgHours = Number(avgRow.avg_h || 0);
    const prevAvgHours = Number(prevRow.avg_h || 0);
    const changePct =
      prevAvgHours > 0
        ? Math.round(((avgHours - prevAvgHours) / prevAvgHours) * 100)
        : 0;

    /* On-time resolution rate */
    const [[onTimeRow]] = await pool.query(
      `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN i.resolved_at <= i.target_resolution THEN 1 ELSE 0 END) AS met
         FROM incidents i
         ${where} AND i.resolved_at IS NOT NULL
         AND i.target_resolution IS NOT NULL`,
      params,
    );
    const onTimeTotal = Number(onTimeRow.total || 0);
    const onTimeMet = Number(onTimeRow.met || 0);
    const onTimeRate =
      onTimeTotal > 0
        ? Number(((onTimeMet / onTimeTotal) * 100).toFixed(1))
        : 0;

    res.json({
      success: true,
      data: {
        critical_count: Number(critRow.cnt || 0),
        critical_title: critList[0]?.title ?? null,
        active_count: Number(activeRow.total || 0),
        active_major: Number(activeRow.major || 0),
        active_moderate: Number(activeRow.moderate || 0),
        active_minor: Number(activeRow.minor || 0),
        active_tab_count: Number(activeTabRow.cnt || 0),
        pending_review_count: Number(pendingRow.cnt || 0),
        resolved_count: Number(resolvedRow.cnt || 0),
        avg_resolution_hours: Number(avgHours.toFixed(1)),
        avg_resolution_change_pct: changePct,
        on_time_rate_pct: onTimeRate,
        on_time_met: onTimeMet,
        on_time_total: onTimeTotal,
      },
    });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── POST /api/incidents ─────────────────────────────── */
exports.create = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);

    const {
      title,
      description = null,
      severity = "medium",
      priority = "medium",
      project_id = null,
      department_id = null,
      target_resolution = null,
      estimated_hours = null,
      assigned_to = null,
      root_cause = null,
      resolution_action = null,
    } = req.body;

    if (!title) {
      return res.status(400).json({
        success: false,
        message: "Incident title is required",
      });
    }

    if (assigned_to) {
      const assignee = await findUserInOrg(assigned_to, orgId);
      if (!assignee) {
        return res.status(400).json({
          success: false,
          message: "Assigned user does not belong to your organization",
        });
      }
    }

    /* Generate next INC-xxx per org */
    const [[last]] = await pool.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(incident_number, 5) AS UNSIGNED)), 199) AS max_num
         FROM incidents
        WHERE organization_id = ? AND incident_number LIKE 'INC-%'`,
      [orgId],
    );
    const nextNum = Number(last.max_num) + 1;
    const incident_number = `INC-${nextNum}`;

    const [result] = await pool.query(
      `INSERT INTO incidents
         (incident_number, title, description, root_cause, resolution_action,
          severity, priority, status, project_id, department_id,
          target_resolution, estimated_hours, assigned_to,
          created_by, organization_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`,
      [
        incident_number,
        title,
        description || null,
        root_cause || null,
        resolution_action || null,
        severity,
        priority,
        project_id || null,
        department_id || null,
        target_resolution || null,
        estimated_hours || null,
        assigned_to || null,
        req.user.id,
        orgId,
      ],
    );

    await auditLog(req, "CREATE", "INCIDENT", result.insertId, null, {
      incident_number,
      title,
      severity,
      organization_id: orgId,
    });

    res.status(201).json({
      success: true,
      data: { id: result.insertId, incident_number },
    });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── PUT /api/incidents/:id ──────────────────────────── */
exports.update = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE;
    const userId = Number(req.user.id);

    const [rows] = await pool.query(
      `SELECT id, created_by, assigned_to, status, incident_number, title
         FROM incidents
        WHERE id = ? AND organization_id = ?
        LIMIT 1`,
      [req.params.id, orgId],
    );
    const existing = rows[0];
    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Incident not found" });
    }

    /* Employees can edit incidents they created or are assigned to */
    if (isEmployee) {
      const isCreator = Number(existing.created_by) === userId;
      const isAssignee = Number(existing.assigned_to) === userId;
      if (!isCreator && !isAssignee) {
        return res.status(403).json({
          success: false,
          message: "You can only edit incidents you created or are assigned to",
        });
      }
    }

    const {
      title,
      description,
      severity,
      priority,
      status,
      project_id,
      department_id,
      target_resolution,
      estimated_hours,
      assigned_to,
      root_cause,
      resolution_action,
    } = req.body;

    if (!title) {
      return res
        .status(400)
        .json({ success: false, message: "Title is required" });
    }

    const VALID = ["open", "in_progress", "on_hold", "resolved", "closed"];
    const newStatus = status || existing.status;
    if (status && !VALID.includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid status" });
    }

    /* Root cause + resolution required once resolving */
    if (["resolved", "closed"].includes(newStatus)) {
      if (!root_cause || !resolution_action) {
        return res.status(400).json({
          success: false,
          message:
            "Root cause and resolution action are required when resolving or closing",
        });
      }
    }

    if (assigned_to) {
      const assignee = await findUserInOrg(assigned_to, orgId);
      if (!assignee) {
        return res.status(400).json({
          success: false,
          message: "Assigned user does not belong to your organization",
        });
      }
    }

    /* resolved_at transitions */
    const wasResolved = ["resolved", "closed"].includes(existing.status);
    const willBeResolved = ["resolved", "closed"].includes(newStatus);
    let resolvedAtClause = "";
    if (willBeResolved && !wasResolved)
      resolvedAtClause = ", resolved_at = NOW()";
    else if (!willBeResolved && wasResolved)
      resolvedAtClause = ", resolved_at = NULL";

    await pool.query(
      `UPDATE incidents SET
         title = ?, description = ?, severity = ?, priority = ?, status = ?,
         project_id = ?, department_id = ?, target_resolution = ?,
         estimated_hours = ?, assigned_to = ?, root_cause = ?,
         resolution_action = ?, updated_at = NOW()${resolvedAtClause}
       WHERE id = ? AND organization_id = ?`,
      [
        title,
        description || null,
        severity || "medium",
        priority || "medium",
        newStatus,
        project_id || null,
        department_id || null,
        target_resolution || null,
        estimated_hours || null,
        assigned_to || null,
        root_cause || null,
        resolution_action || null,
        req.params.id,
        orgId,
      ],
    );

    await auditLog(
      req,
      "UPDATE",
      "INCIDENT",
      req.params.id,
      existing,
      req.body,
    );

    res.json({ success: true, message: "Incident updated" });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── DELETE /api/incidents/:id ───────────────────────── */
exports.delete = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE;
    const userId = Number(req.user.id);

    const [rows] = await pool.query(
      `SELECT id, created_by, status, incident_number, title
         FROM incidents
        WHERE id = ? AND organization_id = ?
        LIMIT 1`,
      [req.params.id, orgId],
    );
    const existing = rows[0];
    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Incident not found" });
    }

    if (isEmployee) {
      if (Number(existing.created_by) !== userId) {
        return res.status(403).json({
          success: false,
          message: "You can only delete incidents you created",
        });
      }
      if (existing.status === "closed") {
        return res.status(400).json({
          success: false,
          message: "Cannot delete a closed incident",
        });
      }
    }

    await pool.query(
      `DELETE FROM incidents WHERE id = ? AND organization_id = ?`,
      [req.params.id, orgId],
    );

    await auditLog(req, "DELETE", "INCIDENT", req.params.id, existing, null);

    res.json({ success: true, message: "Incident deleted" });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};
/* ── PATCH /api/incidents/:id/status ─────────────────── */
exports.updateStatus = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const incidentId = Number(req.params.id);
    const { status, root_cause, resolution_action } = req.body;
    const userId = Number(req.user.id);
    const roleId = Number(req.user.role_id);
    const isAdmin = roleId === ROLES.SUPER_ADMIN || roleId === ROLES.ORG_ADMIN;

    if (
      !["open", "in_progress", "on_hold", "resolved", "closed"].includes(status)
    ) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid status" });
    }

    const [[existing]] = await pool.query(
      `SELECT id, created_by, assigned_to, status, incident_number, title,
              root_cause, resolution_action
         FROM incidents
        WHERE id = ? AND organization_id = ?
        LIMIT 1`,
      [incidentId, orgId],
    );

    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Incident not found" });
    }

    const isAssignee = Number(existing.assigned_to) === userId;
    const isCreator = Number(existing.created_by) === userId;

    if (!isAdmin && !isAssignee && !isCreator) {
      return res.status(403).json({
        success: false,
        message:
          "Only the assigned employee, creator, or an admin can update this incident.",
      });
    }

    if (existing.status === "closed") {
      return res.status(400).json({
        success: false,
        message: "Closed incidents cannot be modified.",
      });
    }

    const willBeResolved = ["resolved", "closed"].includes(status);
    if (willBeResolved) {
      const rc = (root_cause ?? existing.root_cause ?? "").trim();
      const ra = (resolution_action ?? existing.resolution_action ?? "").trim();
      if (!rc || !ra) {
        return res.status(400).json({
          success: false,
          message:
            "Root cause and resolution action are required when resolving or closing.",
        });
      }
    }

    const wasResolved = ["resolved", "closed"].includes(existing.status);
    let resolvedAtClause = "";
    if (willBeResolved && !wasResolved)
      resolvedAtClause = ", resolved_at = NOW()";
    else if (!willBeResolved && wasResolved)
      resolvedAtClause = ", resolved_at = NULL";

    await pool.query(
      `UPDATE incidents
          SET status = ?,
              root_cause = COALESCE(?, root_cause),
              resolution_action = COALESCE(?, resolution_action),
              updated_at = NOW()${resolvedAtClause}
        WHERE id = ? AND organization_id = ?`,
      [
        status,
        root_cause ?? null,
        resolution_action ?? null,
        incidentId,
        orgId,
      ],
    );

    await auditLog(
      req,
      "UPDATE_STATUS",
      "INCIDENT",
      incidentId,
      { status: existing.status },
      { status, root_cause, resolution_action },
    );

    res.json({
      success: true,
      message: `Incident marked as ${status.replace("_", " ")}`,
    });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};
