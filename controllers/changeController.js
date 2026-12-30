const pool = require("../config/database");
const auditLog = require("../middleware/auditLog");

const ROLES = { SUPER_ADMIN: 1, ORG_ADMIN: 2, EMPLOYEE: 3 }; // ◀ NEW

function requireOrg(req) {
  const orgId = req.user?.organization_id;
  if (!orgId) {
    throw Object.assign(new Error("Organization context missing"), {
      status: 403,
    });
  }
  return Number(orgId);
}

// ◀ NEW — validate user belongs to org (mirrors tasks' findUserInOrg)
async function findUserInOrg(userId, orgId) {
  const [rows] = await pool.query(
    `SELECT id, first_name, last_name, role_id FROM users
      WHERE id = ? AND organization_id = ? LIMIT 1`,
    [userId, orgId],
  );
  return rows[0] || null;
}

const displayStatusSql = `
  CASE
    WHEN c.approval_status = 'PENDING CAB' THEN 'PENDING_APPROVAL'
    WHEN c.approval_status = 'APPROVED'
      AND c.scheduled_start IS NOT NULL
      AND c.scheduled_end IS NOT NULL
      AND NOW() BETWEEN c.scheduled_start AND c.scheduled_end THEN 'IN_PROGRESS'
    WHEN c.approval_status = 'APPROVED' THEN 'SCHEDULED'
    WHEN c.approval_status = 'DEPLOYED' THEN 'IMPLEMENTED'
    WHEN c.approval_status = 'REJECTED' THEN 'REJECTED'
    WHEN c.approval_status = 'DRAFT' THEN 'DRAFT'
    ELSE c.approval_status
  END
`;

/* ── GET /api/changes ────────────────────────────────── */
exports.getAll = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE; // ◀ NEW

    let {
      page = 1,
      limit = 10,
      search = "",
      filter_type = "",
      filter_id = "",
      environment = "",
      status = "",
      status_group = "",
      change_type = "",
      risk_level = "",
      priority = "",
    } = req.query;

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Math.min(100, Number(limit) || 10));
    const offset = (pageNum - 1) * limitNum;

    let where = `WHERE c.organization_id = ?`;
    const params = [orgId];

    // ◀ NEW — employees see only changes they're involved in
    // (assigned to them OR created by them). Mirrors tasks' assigned_to filter
    // and timesheets' employee_id filter.
    if (isEmployee) {
      where += ` AND (c.assigned_to = ? OR c.created_by = ?)`;
      params.push(req.user.id, req.user.id);
    }

    if (search) {
      where += ` AND (c.change_number LIKE ? OR c.title LIKE ? OR c.description LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (filter_type === "project" && filter_id) {
      where += ` AND c.project_id = ?`;
      params.push(Number(filter_id));
    } else if (filter_type === "department" && filter_id) {
      where += ` AND c.department_id = ?`;
      params.push(Number(filter_id));
    }
    if (environment) {
      where += ` AND c.environment = ?`;
      params.push(environment);
    }
    if (status) {
      where += ` AND c.approval_status = ?`;
      params.push(status);
    }
    if (change_type) {
      where += ` AND c.change_type = ?`;
      params.push(change_type);
    }
    if (risk_level) {
      where += ` AND c.risk_level = ?`;
      params.push(risk_level);
    }
    if (priority) {
      where += ` AND c.priority = ?`;
      params.push(priority);
    }

    if (status_group) {
      const groupMap = {
        pending: `c.approval_status = 'PENDING CAB'`,
        scheduled: `c.approval_status = 'APPROVED'`,
        implemented: `c.approval_status = 'DEPLOYED'`,
        rejected: `c.approval_status = 'REJECTED'`,
      };
      if (groupMap[status_group]) where += ` AND ${groupMap[status_group]}`;
    }

    const [[countRow]] = await pool.query(
      `SELECT COUNT(*) AS total FROM changes c ${where}`,
      params,
    );
    const total = Number(countRow.total) || 0;

    const [rows] = await pool.query(
      `SELECT
          c.id, c.change_number, c.title, c.description,
          c.change_type, c.priority, c.risk_level, c.environment,
          c.approval_status, ${displayStatusSql} AS status,
          c.deployment_window, c.scheduled_start, c.scheduled_end,
          c.estimated_hours, c.business_justification,
          c.action_plan, c.contingency_plan,
          c.project_id, p.project_code, p.name AS project_name,
          c.department_id, d.name AS department_name,
          c.linked_task_id, t.name AS linked_task_name,
          CONCAT('TSK-', LPAD(t.id, 3, '0')) AS linked_task_code,
          c.assigned_to,
          CONCAT(u.first_name, ' ', u.last_name) AS assigned_to_name,
          c.assigned_by_id,
          CONCAT(ab.first_name, ' ', ab.last_name) AS assigned_by_name,
          c.approver_id,
          CONCAT(ap.first_name, ' ', ap.last_name) AS approver_name,
          c.created_by
       FROM changes c
       LEFT JOIN projects p
         ON p.id = c.project_id AND p.organization_id = c.organization_id
       LEFT JOIN departments d
         ON d.id = c.department_id AND d.organization_id = c.organization_id
       LEFT JOIN tasks t
         ON t.id = c.linked_task_id AND t.organization_id = c.organization_id
       LEFT JOIN users u
         ON u.id = c.assigned_to AND u.organization_id = c.organization_id
       LEFT JOIN users ab
         ON ab.id = c.assigned_by_id AND ab.organization_id = c.organization_id
       LEFT JOIN users ap
         ON ap.id = c.approver_id AND ap.organization_id = c.organization_id
       ${where}
       ORDER BY COALESCE(c.scheduled_start, c.deployment_window) DESC, c.id DESC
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

/* ── GET /api/changes/stats ──────────────────────────── */
exports.getStats = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE; // ◀ NEW

    let where = `WHERE organization_id = ?`;
    const params = [orgId];

    // ◀ NEW — same employee filter so the summary cards match the table
    if (isEmployee) {
      where += ` AND (assigned_to = ? OR created_by = ?)`;
      params.push(req.user.id, req.user.id);
    }

    const [[row]] = await pool.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN approval_status = 'PENDING CAB' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN approval_status = 'APPROVED' THEN 1 ELSE 0 END) AS scheduled,
         SUM(CASE WHEN approval_status = 'DEPLOYED' THEN 1 ELSE 0 END) AS implemented,
         SUM(CASE WHEN approval_status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected,
         SUM(CASE
               WHEN change_type = 'EMERGENCY'
                AND approval_status NOT IN ('DEPLOYED','REJECTED')
               THEN 1 ELSE 0
             END) AS urgent_active
       FROM changes
       ${where}`,
      params,
    );

    const implemented = Number(row.implemented || 0);
    const rejected = Number(row.rejected || 0);
    const completed = implemented + rejected;
    const completion_success_rate =
      completed > 0 ? Number(((implemented / completed) * 100).toFixed(1)) : 0;

    res.json({
      success: true,
      data: {
        total: Number(row.total || 0),
        pending: Number(row.pending || 0),
        scheduled: Number(row.scheduled || 0),
        implemented,
        rejected,
        urgent_active: Number(row.urgent_active || 0),
        completion_success_rate,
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

/* ── POST /api/changes ───────────────────────────────── */
exports.create = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE; // ◀ NEW

    const {
      title,
      description = null,
      project_id = null,
      department_id = null,
      environment = "STAGING",
      linked_task_id = null,
      approval_status = "PENDING CAB",
      deployment_window,
      change_type = "NORMAL",
      priority = "MEDIUM",
      risk_level = "MEDIUM",
      approver_id = null,
      assigned_by_id = null,
      assigned_to = null,
      scheduled_start = null,
      scheduled_end = null,
      estimated_hours = null,
      business_justification = null,
      action_plan = null,
      contingency_plan = null,
    } = req.body;

    const start = scheduled_start || deployment_window;
    if (!title || !start) {
      return res.status(400).json({
        success: false,
        message: "Title and scheduled start / deployment window are required.",
      });
    }

    // ◀ NEW — validate approver & assignee belong to this org
    if (approver_id) {
      const approver = await findUserInOrg(approver_id, orgId);
      if (!approver) {
        return res.status(400).json({
          success: false,
          message: "Approver does not belong to your organization",
        });
      }
      if (Number(approver.role_id) === ROLES.EMPLOYEE) {
        return res.status(400).json({
          success: false,
          message: "Approver must be an administrator",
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

    // ◀ NEW — employees cannot self-approve at creation time.
    // Mirrors tasks: employee-created → approval_status = 'pending'.
    const finalApprovalStatus = isEmployee ? "PENDING CAB" : approval_status;

    const [[last]] = await pool.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(change_number, 5) AS UNSIGNED)), 200) AS max_num
         FROM changes
        WHERE organization_id = ? AND change_number LIKE 'CHG-%'`,
      [orgId],
    );
    const nextNum = Number(last.max_num) + 1;
    const change_number = `CHG-${nextNum}`;

    // ◀ NEW — assigned_by_id defaults to creator; employees can only
    // self-initiate so we don't trust a body-supplied value for them.
    const assignedBy = isEmployee ? req.user.id : assigned_by_id || req.user.id;

    const [result] = await pool.query(
      `INSERT INTO changes
         (change_number, title, description, change_type, priority, risk_level,
          project_id, department_id, environment, linked_task_id,
          assigned_to, assigned_by_id, approver_id, approval_status,
          deployment_window, scheduled_start, scheduled_end, estimated_hours,
          business_justification, action_plan, contingency_plan,
          created_by, organization_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        change_number,
        title,
        description,
        change_type,
        priority,
        risk_level,
        project_id || null,
        department_id || null,
        environment,
        linked_task_id || null,
        assigned_to || null,
        assignedBy,
        approver_id || null,
        finalApprovalStatus,
        start,
        start,
        scheduled_end || null,
        estimated_hours || null,
        business_justification || null,
        action_plan || null,
        contingency_plan || null,
        req.user.id,
        orgId,
      ],
    );

    await auditLog(req, "CREATE", "CHANGE", result.insertId, null, {
      change_number,
      title,
      change_type,
      risk_level,
      approval_status: finalApprovalStatus,
      organization_id: orgId,
    });

    res.status(201).json({
      success: true,
      data: { id: result.insertId, change_number },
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
/* ── PUT /api/changes/:id ────────────────────────────── */
exports.update = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE;

    // Load existing row scoped to org
    const [rows] = await pool.query(
      `SELECT id, created_by, approval_status, change_number, title
         FROM changes
        WHERE id = ? AND organization_id = ?
        LIMIT 1`,
      [req.params.id, orgId],
    );
    const existing = rows[0];
    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Change not found" });
    }

    // Permission gate
    if (isEmployee) {
      if (Number(existing.created_by) !== Number(req.user.id)) {
        return res.status(403).json({
          success: false,
          message: "You can only edit changes you created",
        });
      }
      if (!["DRAFT", "PENDING CAB"].includes(existing.approval_status)) {
        return res.status(400).json({
          success: false,
          message: `Cannot edit a change with status "${existing.approval_status}". Only DRAFT or PENDING CAB changes are editable.`,
        });
      }
    }

    const {
      title,
      description,
      project_id,
      department_id,
      environment,
      linked_task_id,
      change_type,
      priority,
      risk_level,
      approver_id,
      assigned_to,
      scheduled_start,
      scheduled_end,
      deployment_window,
      estimated_hours,
      business_justification,
      action_plan,
      contingency_plan,
    } = req.body;

    const start = scheduled_start || deployment_window;
    if (!title || !start) {
      return res.status(400).json({
        success: false,
        message: "Title and scheduled start are required",
      });
    }

    if (scheduled_end && new Date(scheduled_end) <= new Date(start)) {
      return res.status(400).json({
        success: false,
        message: "Scheduled end must be after scheduled start",
      });
    }

    if (approver_id) {
      const approver = await findUserInOrg(approver_id, orgId);
      if (!approver) {
        return res
          .status(400)
          .json({ success: false, message: "Approver not in org" });
      }
      if (Number(approver.role_id) === ROLES.EMPLOYEE) {
        return res
          .status(400)
          .json({ success: false, message: "Approver must be an admin" });
      }
    }
    if (assigned_to) {
      const assignee = await findUserInOrg(assigned_to, orgId);
      if (!assignee) {
        return res
          .status(400)
          .json({ success: false, message: "Assignee not in org" });
      }
    }

    // NOTE: approval_status, change_number, created_by, assigned_by_id
    // are intentionally NOT in the SET clause — they're immutable via edit.
    await pool.query(
      `UPDATE changes SET
         title = ?, description = ?, change_type = ?, priority = ?,
         risk_level = ?, project_id = ?, department_id = ?, environment = ?,
         linked_task_id = ?, assigned_to = ?, approver_id = ?,
         deployment_window = ?, scheduled_start = ?, scheduled_end = ?,
         estimated_hours = ?, business_justification = ?,
         action_plan = ?, contingency_plan = ?, updated_at = NOW()
       WHERE id = ? AND organization_id = ?`,
      [
        title,
        description || null,
        change_type || "NORMAL",
        priority || "MEDIUM",
        risk_level || "MEDIUM",
        project_id || null,
        department_id || null,
        environment || "STAGING",
        linked_task_id || null,
        assigned_to || null,
        approver_id || null,
        start,
        start,
        scheduled_end || null,
        estimated_hours || null,
        business_justification || null,
        action_plan || null,
        contingency_plan || null,
        req.params.id,
        orgId,
      ],
    );

    await auditLog(req, "UPDATE", "CHANGE", req.params.id, existing, req.body);

    res.json({ success: true, message: "Change updated" });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── DELETE /api/changes/:id ─────────────────────────── */
exports.delete = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const isEmployee = Number(req.user.role_id) === ROLES.EMPLOYEE;

    const [rows] = await pool.query(
      `SELECT id, created_by, approval_status, change_number, title
         FROM changes
        WHERE id = ? AND organization_id = ?
        LIMIT 1`,
      [req.params.id, orgId],
    );
    const existing = rows[0];
    if (!existing) {
      return res
        .status(404)
        .json({ success: false, message: "Change not found" });
    }

    if (isEmployee) {
      if (Number(existing.created_by) !== Number(req.user.id)) {
        return res.status(403).json({
          success: false,
          message: "You can only delete changes you created",
        });
      }
      if (!["DRAFT", "PENDING CAB"].includes(existing.approval_status)) {
        return res.status(400).json({
          success: false,
          message: `Cannot delete a change with status "${existing.approval_status}". Only DRAFT or PENDING CAB changes are deletable.`,
        });
      }
    }

    await pool.query(
      `DELETE FROM changes WHERE id = ? AND organization_id = ?`,
      [req.params.id, orgId],
    );

    await auditLog(req, "DELETE", "CHANGE", req.params.id, existing, null);

    res.json({ success: true, message: "Change deleted" });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};
/* PATCH /api/changes/:id/status  — assignee or admin */
exports.updateStatus = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const changeId = Number(req.params.id);
    const { status } = req.body;

    if (!["IN_PROGRESS", "IMPLEMENTED"].includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid target status" });
    }

    const [[change]] = await pool.query(
      `SELECT id, assigned_to, approval_status, scheduled_start, created_by
         FROM changes
        WHERE id = ? AND organization_id = ?
        LIMIT 1`,
      [changeId, orgId],
    );

    if (!change) {
      return res
        .status(404)
        .json({ success: false, message: "Change not found" });
    }

    const roleId = Number(req.user.role_id);
    const isAdmin = roleId === 1 || roleId === 2;
    const isAssignee = Number(change.assigned_to) === Number(req.user.id);

    if (!isAdmin && !isAssignee) {
      return res.status(403).json({
        success: false,
        message:
          "Only the assigned employee or an admin can update this change.",
      });
    }

    if (change.approval_status !== "APPROVED") {
      return res.status(400).json({
        success: false,
        message: "Only approved changes can move to In Progress / Implemented.",
      });
    }

    if (status === "IN_PROGRESS") {
      /* Force the derived status to become IN_PROGRESS.
         The backend computes IN_PROGRESS when
             approval_status = 'APPROVED' AND scheduled_start <= NOW().
         Setting scheduled_start to NOW() (or keeping an earlier value)
         satisfies that condition. */
      await pool.query(
        `UPDATE changes
            SET scheduled_start = LEAST(COALESCE(scheduled_start, NOW()), NOW()),
                updated_at = NOW()
          WHERE id = ? AND organization_id = ?`,
        [changeId, orgId],
      );
    } else {
      /* IMPLEMENTED — approval_status = 'DEPLOYED' is what the
         backend maps to the IMPLEMENTED badge. */
      await pool.query(
        `UPDATE changes
            SET approval_status = 'DEPLOYED',
                updated_at = NOW()
          WHERE id = ? AND organization_id = ?`,
        [changeId, orgId],
      );
    }

    await auditLog(
      req,
      "UPDATE_STATUS",
      "CHANGE",
      changeId,
      { approval_status: change.approval_status },
      { target: status },
    );

    res.json({
      success: true,
      message:
        status === "IMPLEMENTED"
          ? "Change marked as Completed"
          : "Change marked as In Progress",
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
