const pool = require("../config/database");
const bcrypt = require("bcryptjs");
const auditLog = require("../middleware/auditLog");

const ROLES = { SUPER_ADMIN: 1, ORG_ADMIN: 2, EMPLOYEE: 3 };
const VALID_STATUSES = ["active", "inactive", "terminated"];

function requireOrg(req) {
  const orgId = req.user?.organization_id;
  if (!orgId) {
    throw Object.assign(new Error("Organization context missing"), {
      status: 403,
    });
  }
  return Number(orgId);
}

/** Fetch a user row only if it belongs to the caller's org. */
async function findUserInOrg(userId, orgId) {
  const [rows] = await pool.query(
    `SELECT u.id, u.organization_id
       FROM users u
      WHERE u.id = ? AND u.organization_id = ?
      LIMIT 1`,
    [userId, orgId],
  );
  return rows[0] || null;
}
/* ── Deletion guard ──────────────────────────────────── */

/** Task statuses that mean "no longer an active assignment". */
const CLOSED_TASK_STATUSES = [
  "completed",
  "done",
  "cancelled",
  "canceled",
  "closed",
];

/**
 * Count records that make an employee un-deletable.
 * Returns { timesheets, tasks } — any non-zero count blocks deletion.
 */
async function countEmployeeDependencies(userId, orgId) {
  const [[timesheetRow]] = await pool.query(
    `SELECT COUNT(*) AS total
       FROM timesheet_entries
      WHERE id = ? AND organization_id = ?`,
    [userId, orgId],
  );

  const [[taskRow]] = await pool.query(
    `SELECT COUNT(*) AS total
       FROM tasks
      WHERE assigned_to = ?
        AND organization_id = ?
        AND (status IS NULL OR status NOT IN (?))`,
    [userId, orgId, CLOSED_TASK_STATUSES],
  );

  return {
    timesheets: Number(timesheetRow.total) || 0,
    tasks: Number(taskRow.total) || 0,
  };
}
/* ── GET /api/employees ──────────────────────────────── */
exports.getAll = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);

    let {
      page = 1,
      limit = 10,
      search = "",
      department_id,
      status,
    } = req.query;

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Math.min(200, Number(limit) || 10));
    const offset = (pageNum - 1) * limitNum;

    /* WHERE clause — always scoped by orgId, and never shows super admins */
    let where = `WHERE u.organization_id = ? AND u.role_id <> ?`;
    const params = [orgId, ROLES.SUPER_ADMIN];

    if (search) {
      where += ` AND (
        u.first_name LIKE ? OR u.last_name LIKE ? OR
        u.email      LIKE ? OR u.employee_id LIKE ?
      )`;
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }
    if (department_id) {
      where += ` AND u.department_id = ?`;
      params.push(department_id);
    }
    if (status) {
      where += ` AND u.status = ?`;
      params.push(status);
    }

    /* Total */
    const [countResult] = await pool.query(
      `SELECT COUNT(*) AS total FROM users u ${where}`,
      params,
    );
    const total = countResult[0].total;

    /* Page */
    const [employees] = await pool.query(
      `SELECT u.id, u.employee_id, u.first_name, u.last_name,
              u.email, u.mobile, u.status, u.designation,
              u.department_id, u.role_id,
              d.name AS department_name, r.name AS role_name
         FROM users u
         LEFT JOIN departments d
                ON d.id = u.department_id
               AND d.organization_id = u.organization_id
         LEFT JOIN roles r ON r.id = u.role_id
         ${where}
         ORDER BY u.created_at DESC
         LIMIT ${limitNum} OFFSET ${offset}`,
      params,
    );

    res.json({
      success: true,
      data: employees,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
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

/* ── GET /api/employees/:id ──────────────────────────── */
exports.getById = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const [users] = await pool.query(
      `SELECT u.*, d.name AS department_name, r.name AS role_name
         FROM users u
         LEFT JOIN departments d
                ON d.id = u.department_id
               AND d.organization_id = u.organization_id
         LEFT JOIN roles r ON r.id = u.role_id
        WHERE u.id = ? AND u.organization_id = ?`,
      [req.params.id, orgId],
    );

    if (!users.length) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }
    delete users[0].password;
    res.json({ success: true, data: users[0] });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── POST /api/employees ─────────────────────────────── */
exports.create = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const {
      employee_id,
      first_name,
      last_name,
      email,
      password,
      mobile,
      department_id,
      designation,
      role_id,
      reporting_manager_id,
      joining_date,
    } = req.body;

    if (Number(role_id) === ROLES.SUPER_ADMIN) {
      return res.status(400).json({
        success: false,
        message: "Cannot create a super admin from this endpoint.",
      });
    }

    const [existing] = await pool.query(
      `SELECT id FROM users
        WHERE organization_id = ?
          AND (email = ? OR employee_id = ?)
        LIMIT 1`,
      [orgId, email, employee_id],
    );
    if (existing.length) {
      return res.status(400).json({
        success: false,
        message: "Email or Employee ID already exists in your organization",
      });
    }

    if (department_id) {
      const [dept] = await pool.query(
        `SELECT id FROM departments WHERE id = ? AND organization_id = ? LIMIT 1`,
        [department_id, orgId],
      );
      if (!dept.length) {
        return res.status(400).json({
          success: false,
          message: "Department does not belong to your organization",
        });
      }
    }

    // Validate reporting manager belongs to same org
    if (reporting_manager_id) {
      const mgr = await findUserInOrg(reporting_manager_id, orgId);
      if (!mgr) {
        return res.status(400).json({
          success: false,
          message: "Reporting manager does not belong to your organization",
        });
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const [result] = await pool.query(
      `INSERT INTO users
         (employee_id, first_name, last_name, email, password,
          mobile, department_id, designation, role_id,
          reporting_manager_id, joining_date, organization_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        employee_id,
        first_name,
        last_name,
        email,
        hashedPassword,
        mobile || null,
        department_id || null,
        designation || null,
        role_id,
        reporting_manager_id || null,
        joining_date || null,
        orgId,
      ],
    );

    await auditLog(req, "CREATE", "USER", result.insertId, null, {
      employee_id,
      email,
      organization_id: orgId,
      reporting_manager_id: reporting_manager_id || null,
      joining_date: joining_date || null,
    });

    res.status(201).json({ success: true, data: { id: result.insertId } });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── PUT /api/employees/:id ──────────────────────────── */
exports.update = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const target = await findUserInOrg(req.params.id, orgId);
    if (!target) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }

    const {
      first_name,
      last_name,
      mobile,
      department_id,
      designation,
      role_id,
      reporting_manager_id,
      joining_date,
    } = req.body;

    if (role_id !== undefined && Number(role_id) === ROLES.SUPER_ADMIN) {
      return res.status(400).json({
        success: false,
        message: "Cannot assign the super admin role.",
      });
    }

    if (department_id) {
      const [dept] = await pool.query(
        `SELECT id FROM departments WHERE id = ? AND organization_id = ? LIMIT 1`,
        [department_id, orgId],
      );
      if (!dept.length) {
        return res.status(400).json({
          success: false,
          message: "Department does not belong to your organization",
        });
      }
    }

    if (reporting_manager_id) {
      if (Number(reporting_manager_id) === Number(req.params.id)) {
        return res.status(400).json({
          success: false,
          message: "Employee cannot be their own reporting manager",
        });
      }
      const mgr = await findUserInOrg(reporting_manager_id, orgId);
      if (!mgr) {
        return res.status(400).json({
          success: false,
          message: "Reporting manager does not belong to your organization",
        });
      }
    }

    await pool.query(
      `UPDATE users
          SET first_name = ?, last_name = ?, mobile = ?,
              department_id = ?, designation = ?, role_id = ?,
              reporting_manager_id = ?, joining_date = ?
        WHERE id = ? AND organization_id = ?`,
      [
        first_name,
        last_name,
        mobile || null,
        department_id || null,
        designation || null,
        role_id,
        reporting_manager_id || null,
        joining_date || null,
        req.params.id,
        orgId,
      ],
    );

    await auditLog(req, "UPDATE", "USER", req.params.id, null, req.body);
    res.json({ success: true, message: "Employee updated" });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ── PATCH /api/employees/:id/status ─────────────────── */
exports.updateStatus = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const targetId = Number(req.params.id);
    const { status } = req.body;

    if (!VALID_STATUSES.includes(status)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid status" });
    }
    const [rows] = await pool.query(
      `SELECT u.id, u.status, u.role_id
         FROM users u
        WHERE u.id = ? AND u.organization_id = ?
        LIMIT 1`,
      [targetId, orgId],
    );
    if (!rows.length) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }
    const current = rows[0];
    if (targetId === Number(req.user.id) && status !== "active") {
      return res.status(400).json({
        success: false,
        message: "You cannot change your own status.",
      });
    }
    if (Number(current.role_id) === ROLES.SUPER_ADMIN) {
      return res.status(403).json({
        success: false,
        message: "Super admin status cannot be changed here.",
      });
    }
    if (current.status === status) {
      return res.json({
        success: true,
        message: "Status unchanged",
        data: { id: targetId, status },
      });
    }
    if (
      Number(current.role_id) === ROLES.ORG_ADMIN &&
      current.status === "active" &&
      status !== "active"
    ) {
      const [[{ activeAdmins }]] = await pool.query(
        `SELECT COUNT(*) AS activeAdmins
           FROM users
          WHERE organization_id = ? AND role_id = ? AND status = 'active'`,
        [orgId, ROLES.ORG_ADMIN],
      );
      if (Number(activeAdmins) <= 1) {
        return res.status(400).json({
          success: false,
          message: "Cannot deactivate the last active administrator.",
        });
      }
    }
    if (status === "terminated") {
      const deps = await countEmployeeDependencies(targetId, orgId);
      if (deps.timesheets > 0 || deps.tasks > 0) {
        await auditLog(req, "DELETE_BLOCKED", "USER", targetId, null, deps);
        return res.status(400).json({
          success: false,
          message:
            "Cannot terminate employee with existing timesheet records or active task assignments.",
          dependencies: deps, // surfaced to the UI
        });
      }
    }
    await pool.query(
      `UPDATE users SET status = ? WHERE id = ? AND organization_id = ?`,
      [status, targetId, orgId],
    );
    await auditLog(
      req,
      "UPDATE_STATUS",
      "USER",
      targetId,
      { status: current.status },
      { status },
    );
    res.json({
      success: true,
      message: `Employee marked as ${status}.`,
      data: { id: targetId, status },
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
/* ── DELETE /api/employees/:id (soft) ────────────────── */
exports.delete = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const target = await findUserInOrg(req.params.id, orgId);
    if (!target) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }

    /* Cannot terminate yourself */
    if (Number(req.params.id) === Number(req.user.id)) {
      return res.status(400).json({
        success: false,
        message: "You cannot terminate your own account.",
      });
    }

    /* ── NEW: block deletion when dependent records exist ── */
    const deps = await countEmployeeDependencies(req.params.id, orgId);
    if (deps.timesheets > 0 || deps.tasks > 0) {
      await auditLog(req, "DELETE_BLOCKED", "USER", req.params.id, null, deps);
      return res.status(400).json({
        success: false,
        message:
          "Cannot delete employee with existing timesheet records or task assignments",
        dependencies: deps, // optional: lets the UI show why
      });
    }

    await pool.query(
      `UPDATE users SET status = 'terminated'
        WHERE id = ? AND organization_id = ?`,
      [req.params.id, orgId],
    );
    await auditLog(req, "DELETE", "USER", req.params.id, null, {
      status: "terminated",
    });
    res.json({ success: true, message: "Employee terminated" });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};
/* GET /api/employees/:id/profile */
/* ── GET /api/employees/:id/profile ──────────────────── */
exports.getProfile = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const employeeId = Number(req.params.id);

    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid employee ID",
      });
    }

    // 1. Employee details + department + role + reporting manager
    const [employees] = await pool.query(
      `SELECT
          u.id,
          u.employee_id,
          u.first_name,
          u.last_name,
          CONCAT(u.first_name, ' ', u.last_name) AS full_name,
          u.email,
          u.mobile,
          u.status,
          u.designation,
          u.department_id,
          u.role_id,
          u.joining_date,
          u.profile_photo,
          u.reporting_manager_id,
          d.name AS department_name,
          r.name AS role_name,
          CONCAT(rm.first_name, ' ', rm.last_name) AS reporting_manager_name,
          rm.employee_id AS reporting_manager_employee_id,
          CASE
            WHEN rm.id IS NOT NULL
            THEN CONCAT(rm.first_name, ' ', rm.last_name, ' (', rm.employee_id, ')')
            ELSE NULL
          END AS reporting_manager_display
       FROM users u
       LEFT JOIN departments d
         ON d.id = u.department_id
        AND d.organization_id = u.organization_id
       LEFT JOIN roles r
         ON r.id = u.role_id
       LEFT JOIN users rm
         ON rm.id = u.reporting_manager_id
        AND rm.organization_id = u.organization_id
       WHERE u.id = ?
         AND u.organization_id = ?
       LIMIT 1`,
      [employeeId, orgId],
    );

    if (!employees.length) {
      return res.status(404).json({
        success: false,
        message: "Employee not found",
      });
    }

    const employee = employees[0];
    employee.designation_department = [
      employee.designation,
      employee.department_name,
    ]
      .filter(Boolean)
      .join(" • ");

    // 2. This Month Hours — ONLY approved timesheet entries
    const [[monthStats]] = await pool.query(
      `SELECT
          COALESCE(SUM(t.total_hours), 0) AS month_hours,
          COALESCE(SUM(t.regular_hours), 0) AS regular_hours
       FROM timesheet_entries t
       WHERE t.employee_id = ?
         AND t.organization_id = ?
         AND t.status = 'approved'
         AND t.date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
         AND t.date < DATE_ADD(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 1 MONTH)`,
      [employeeId, orgId],
    );

    // Overtime approved vs pending from overtime_requests
    const [[overtimeStats]] = await pool.query(
      `SELECT
          COALESCE(SUM(CASE WHEN status = 'approved' THEN extra_hours ELSE 0 END), 0) AS approved_overtime,
          COALESCE(SUM(CASE WHEN status = 'pending'  THEN extra_hours ELSE 0 END), 0) AS pending_overtime
       FROM overtime_requests
       WHERE employee_id = ?
         AND organization_id = ?`,
      [employeeId, orgId],
    );

    // 3. Assigned Projects — strictly from project_employees (Projects module)
    const [projects] = await pool.query(
      `SELECT
          p.id,
          p.project_code,
          p.name,
          p.status,
          p.budget_hours,
          COALESCE(pe.allocation_percentage, 0) AS allocation_percentage,
          pe.start_date,
          pe.end_date,
          COALESCE(ts.timesheet_entries, 0) AS timesheet_entries,
          COALESCE(ts.total_hours, 0) AS total_hours
       FROM project_employees pe
       INNER JOIN projects p
         ON p.id = pe.project_id
        AND p.organization_id = pe.organization_id
       LEFT JOIN (
         SELECT project_id,
                COUNT(*) AS timesheet_entries,
                COALESCE(SUM(total_hours), 0) AS total_hours
         FROM timesheet_entries
         WHERE employee_id = ?
           AND organization_id = ?
         GROUP BY project_id
       ) ts ON ts.project_id = p.id
       WHERE pe.employee_id = ?
         AND pe.organization_id = ?
       ORDER BY p.status = 'active' DESC, p.name ASC`,
      [employeeId, orgId, employeeId, orgId],
    );

    const activeProjects = projects.filter((p) => p.status === "active");

    // 4. Tickets: TSK (tasks) + CHG (changes) + INC (incidents)
    const [taskRows] = await pool.query(
      `SELECT
          t.id,
          t.name,
          t.description,
          t.priority,
          t.status,
          t.due_date,
          t.estimated_hours,
          t.actual_hours,
          t.project_id,
          p.project_code,
          p.name AS project_name,
          CONCAT('TSK-', LPAD(t.id, 3, '0')) AS ticket_code
       FROM tasks t
       INNER JOIN projects p
         ON p.id = t.project_id
        AND p.organization_id = t.organization_id
       WHERE t.organization_id = ?
         AND (
           t.assigned_to = ?
           OR t.id IN (
             SELECT task_id FROM timesheet_entries
             WHERE employee_id = ? AND organization_id = ? AND task_id IS NOT NULL
           )
         )
       ORDER BY FIELD(t.status, 'in_progress','pending','on_hold','completed','rejected'),
                t.due_date ASC`,
      [orgId, employeeId, employeeId, orgId],
    );

    const [changeRows] = await pool.query(
      `SELECT
          c.id,
          c.change_number AS ticket_code,
          c.title AS name,
          c.description,
          c.environment,
          c.approval_status AS status,
          c.deployment_window AS due_date,
          'medium' AS priority,
          c.project_id,
          p.project_code,
          p.name AS project_name
       FROM changes c
       LEFT JOIN projects p
         ON p.id = c.project_id AND p.organization_id = c.organization_id
       WHERE c.organization_id = ?
         AND (
           c.assigned_to = ?
           OR c.created_by = ?
           OR c.linked_task_id IN (
             SELECT id FROM tasks WHERE assigned_to = ? AND organization_id = ?
           )
         )
       ORDER BY c.deployment_window ASC`,
      [orgId, employeeId, employeeId, employeeId, orgId],
    );

    let incidentRows = [];
    try {
      const [rows] = await pool.query(
        `SELECT
            i.id,
            COALESCE(i.incident_number, CONCAT('INC-', LPAD(i.id, 3, '0'))) AS ticket_code,
            i.title AS name,
            i.description,
            i.priority,
            i.status,
            i.created_at AS due_date,
            i.project_id,
            p.project_code,
            p.name AS project_name
         FROM incidents i
         LEFT JOIN projects p
           ON p.id = i.project_id AND p.organization_id = i.organization_id
         WHERE i.organization_id = ?
           AND i.assigned_to = ?
         ORDER BY i.created_at DESC`,
        [orgId, employeeId],
      );
      incidentRows = rows;
    } catch (_) {
      incidentRows = []; // incidents table may not exist yet
    }

    const ACTIVE_TASK_STATUSES = ["pending", "in_progress", "on_hold"];
    const ACTIVE_CHANGE_STATUSES = ["PENDING CAB", "APPROVED"];
    const ACTIVE_INCIDENT_STATUSES = ["open", "in_progress", "on_hold"];

    const activeTasksList = taskRows.filter((t) =>
      ACTIVE_TASK_STATUSES.includes(t.status),
    );
    const activeChangesList = changeRows.filter((c) =>
      ACTIVE_CHANGE_STATUSES.includes(c.status),
    );
    const activeIncidentsList = incidentRows.filter((i) =>
      ACTIVE_INCIDENT_STATUSES.includes(i.status),
    );

    const allTickets = [
      ...taskRows.map((t) => ({ ...t, ticket_type: "TSK" })),
      ...changeRows.map((c) => ({ ...c, ticket_type: "CHG" })),
      ...incidentRows.map((i) => ({ ...i, ticket_type: "INC" })),
    ];

    const activeTicketsTotal =
      activeTasksList.length +
      activeChangesList.length +
      activeIncidentsList.length;

    // 5. Recent weekly timesheet activity — status derived from entry rows
    const [recentActivity] = await pool.query(
      `SELECT
          weekly.week_start,
          DATE_ADD(weekly.week_start, INTERVAL 6 DAY) AS week_end,
          WEEK(weekly.week_start, 3) AS week_number,
          weekly.total_hours,
          weekly.regular_hours,
          weekly.overtime_hours,
          CASE
            WHEN weekly.approved_count = weekly.entry_count THEN 'approved'
            WHEN weekly.rejected_count  > 0                  THEN 'rejected'
            WHEN weekly.submitted_count > 0                  THEN 'submitted'
            ELSE 'draft'
          END AS status
       FROM (
          SELECT
            DATE_SUB(t.date, INTERVAL WEEKDAY(t.date) DAY) AS week_start,
            SUM(t.total_hours)    AS total_hours,
            SUM(t.regular_hours)  AS regular_hours,
            SUM(t.overtime_hours) AS overtime_hours,
            COUNT(*)                                                        AS entry_count,
            SUM(CASE WHEN t.status = 'approved' THEN 1 ELSE 0 END)          AS approved_count,
            SUM(CASE WHEN t.status = 'rejected' THEN 1 ELSE 0 END)          AS rejected_count,
            SUM(CASE WHEN t.status IN ('submitted','pending') THEN 1 ELSE 0 END) AS submitted_count
          FROM timesheet_entries t
          WHERE t.employee_id = ?
            AND t.organization_id = ?
          GROUP BY DATE_SUB(t.date, INTERVAL WEEKDAY(t.date) DAY)
       ) weekly
       ORDER BY weekly.week_start DESC
       LIMIT 5`,
      [employeeId, orgId],
    );

    // 6. Full Timesheet History — status derived from entry rows
    const [timesheetHistory] = await pool.query(
      `SELECT
          tw.id,
          tw.week_start,
          DATE_ADD(tw.week_start, INTERVAL 6 DAY) AS week_end,
          WEEK(tw.week_start, 3) AS week_number,
          tw.notes,
          tw.submitted_at,
          COALESCE(SUM(te.total_hours), 0)    AS total_hours,
          COALESCE(SUM(te.regular_hours), 0)  AS regular_hours,
          COALESCE(SUM(te.overtime_hours), 0) AS overtime_hours,
          CASE
            WHEN COUNT(te.id) = 0
              THEN COALESCE(tw.status, 'draft')
            WHEN SUM(CASE WHEN te.status = 'approved' THEN 1 ELSE 0 END) = COUNT(te.id)
              THEN 'approved'
            WHEN SUM(CASE WHEN te.status = 'rejected' THEN 1 ELSE 0 END) > 0
              THEN 'rejected'
            WHEN SUM(CASE WHEN te.status IN ('submitted','pending') THEN 1 ELSE 0 END) > 0
              THEN 'submitted'
            ELSE 'draft'
          END AS status
       FROM timesheet_weeks tw
       LEFT JOIN timesheet_entries te
         ON te.employee_id = tw.employee_id
        AND te.organization_id = tw.organization_id
        AND te.date >= tw.week_start
        AND te.date <= DATE_ADD(tw.week_start, INTERVAL 6 DAY)
       WHERE tw.employee_id = ?
         AND tw.organization_id = ?
       GROUP BY tw.id
       ORDER BY tw.week_start DESC
       LIMIT 20`,
      [employeeId, orgId],
    );

    // 7. Overtime Requests & Approvals
    const [overtimeApprovals] = await pool.query(
      `SELECT
          ot.id,
          ot.date,
          ot.extra_hours,
          ot.reason,
          ot.proof_file,
          ot.status,
          ot.remarks,
          ot.reviewed_at,
          ot.created_at,
          CONCAT(rv.first_name, ' ', rv.last_name) AS reviewed_by_name,
          te.work_summary AS timesheet_summary
       FROM overtime_requests ot
       LEFT JOIN users rv
         ON rv.id = ot.reviewed_by
        AND rv.organization_id = ot.organization_id
       LEFT JOIN timesheet_entries te
         ON te.id = ot.timesheet_entry_id
       WHERE ot.employee_id = ?
         AND ot.organization_id = ?
       ORDER BY ot.date DESC, ot.created_at DESC`,
      [employeeId, orgId],
    );

    return res.json({
      success: true,
      data: {
        employee,
        summary: {
          this_month_hours: Number(monthStats.month_hours),
          regular_hours: Number(monthStats.regular_hours),
          overtime_logged: Number(overtimeStats.approved_overtime),
          pending_overtime_hours: Number(overtimeStats.pending_overtime),
          assigned_projects_count: activeProjects.length,
          assigned_projects_names: activeProjects.map((p) => p.name),
          active_tickets_total: activeTicketsTotal,
          active_tasks_count: activeTasksList.length,
          active_changes_count: activeChangesList.length,
          active_incidents_count: activeIncidentsList.length,
        },
        projects,
        recent_activity: recentActivity,
        tabs: {
          overview_projects: {
            projects,
            recent_activity: recentActivity,
          },
          timesheet_history: timesheetHistory,
          assigned_tickets: {
            total: allTickets.length,
            active: activeTicketsTotal,
            completed: allTickets.filter((t) =>
              ["completed", "DEPLOYED", "resolved", "closed"].includes(
                t.status,
              ),
            ).length,
            breakdown: {
              TSK: activeTasksList.length,
              CHG: activeChangesList.length,
              INC: activeIncidentsList.length,
            },
            tickets: allTickets,
          },
          overtime_approvals: {
            overtime_requests: overtimeApprovals,
            approvals: [], // optional; keep existing approvals query if needed
          },
        },
      },
    });
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json({
        success: false,
        message: error.message,
      });
    }
    next(error);
  }
};
