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
    } = req.body;

    /* Cannot create super admins from the org console */
    if (Number(role_id) === ROLES.SUPER_ADMIN) {
      return res.status(400).json({
        success: false,
        message: "Cannot create a super admin from this endpoint.",
      });
    }

    /* Duplicate check must also be per-org (emails are globally unique in schema,
       but employee_id is scoped per-org conceptually) */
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

    /* If department_id supplied, verify it belongs to this org */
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

    const hashedPassword = await bcrypt.hash(password, 10);

    const [result] = await pool.query(
      `INSERT INTO users
         (employee_id, first_name, last_name, email, password,
          mobile, department_id, designation, role_id, organization_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        orgId,
      ],
    );

    await auditLog(req, "CREATE", "USER", result.insertId, null, {
      employee_id,
      email,
      organization_id: orgId,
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
    } = req.body;

    /* Prevent escalating someone to super admin */
    if (role_id !== undefined && Number(role_id) === ROLES.SUPER_ADMIN) {
      return res.status(400).json({
        success: false,
        message: "Cannot assign the super admin role.",
      });
    }

    /* Department must belong to the same org */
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

    await pool.query(
      `UPDATE users
          SET first_name = ?, last_name = ?, mobile = ?,
              department_id = ?, designation = ?, role_id = ?
        WHERE id = ? AND organization_id = ?`,
      [
        first_name,
        last_name,
        mobile || null,
        department_id || null,
        designation || null,
        role_id,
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

    // 1. Employee Details + Department + Role + Reporting Manager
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

    // 2. This Month Hours + Regular + Overtime
    const [[monthStats]] = await pool.query(
      `SELECT
          COALESCE(SUM(t.total_hours), 0) AS month_hours,
          COALESCE(SUM(t.regular_hours), 0) AS regular_hours,
          COALESCE(SUM(t.overtime_hours), 0) AS overtime_hours
       FROM timesheet_entries t
       WHERE t.employee_id = ?
         AND t.organization_id = ?
         AND t.date >= DATE_FORMAT(CURDATE(), '%Y-%m-01')
         AND t.date < DATE_ADD(DATE_FORMAT(CURDATE(), '%Y-%m-01'), INTERVAL 1 MONTH)`,
      [employeeId, orgId],
    );

    // Pending overtime approval hours (current month or overall pending)
    const [[pendingOt]] = await pool.query(
      `SELECT COALESCE(SUM(extra_hours), 0) AS pending_overtime
       FROM overtime_requests
       WHERE employee_id = ?
         AND organization_id = ?
         AND status = 'pending'`,
      [employeeId, orgId],
    );

    // 3. Assigned Projects & Allocation (from project_employees, not just logged timesheets)
    // 3. Assigned Projects & Allocation
    // Includes projects from project_employees, timesheet_entries, or assigned tasks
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
   FROM projects p
   LEFT JOIN project_employees pe
     ON pe.project_id = p.id
    AND pe.employee_id = ?
    AND pe.organization_id = p.organization_id
   LEFT JOIN (
     SELECT
       project_id,
       COUNT(*) AS timesheet_entries,
       COALESCE(SUM(total_hours), 0) AS total_hours
     FROM timesheet_entries
     WHERE employee_id = ?
       AND organization_id = ?
     GROUP BY project_id
   ) ts ON ts.project_id = p.id
   LEFT JOIN (
     SELECT DISTINCT project_id
     FROM tasks
     WHERE assigned_to = ?
       AND organization_id = ?
   ) tk ON tk.project_id = p.id
   WHERE p.organization_id = ?
     AND (
       pe.id IS NOT NULL
       OR ts.project_id IS NOT NULL
       OR tk.project_id IS NOT NULL
     )
   ORDER BY p.status = 'active' DESC, total_hours DESC`,
      [employeeId, employeeId, orgId, employeeId, orgId, orgId],
    );

    const activeProjects = projects.filter((p) => p.status === "active");

    // 4. Assigned Tickets / Tasks (TSK / CHG / INC)
    // NOTE: Adjust ticket_type if you have a separate tickets table or column
    const [tickets] = await pool.query(
      `SELECT
          t.id,
          t.name,
          t.description,
          t.project_id,
          p.project_code,
          p.name AS project_name,
          t.priority,
          t.status,
          t.due_date,
          t.estimated_hours,
          t.actual_hours,
          t.created_at
       FROM tasks t
       INNER JOIN projects p
         ON p.id = t.project_id
        AND p.organization_id = t.organization_id
       WHERE t.organization_id = ?
         AND t.assigned_to = ?
       ORDER BY FIELD(t.status, 'in_progress', 'pending', 'on_hold', 'completed', 'rejected'), t.due_date ASC`,
      [orgId, employeeId],
    );

    const activeStatuses = ["pending", "in_progress", "on_hold"];
    const activeTickets = tickets.filter((t) =>
      activeStatuses.includes(t.status),
    );
    const completedTickets = tickets.filter((t) => t.status === "completed");

    // 5. Recent Weekly Timesheet & Overtime Activity
    const [recentActivity] = await pool.query(
      `SELECT
          weekly.week_start,
          DATE_ADD(weekly.week_start, INTERVAL 6 DAY) AS week_end,
          WEEK(weekly.week_start, 3) AS week_number,
          weekly.total_hours,
          weekly.overtime_hours,
          COALESCE(tw.status, 'draft') AS status
       FROM (
          SELECT
            DATE_SUB(t.date, INTERVAL WEEKDAY(t.date) DAY) AS week_start,
            SUM(t.total_hours) AS total_hours,
            SUM(t.overtime_hours) AS overtime_hours
          FROM timesheet_entries t
          WHERE t.employee_id = ?
            AND t.organization_id = ?
          GROUP BY DATE_SUB(t.date, INTERVAL WEEKDAY(t.date) DAY)
       ) weekly
       LEFT JOIN timesheet_weeks tw
         ON tw.employee_id = ?
        AND tw.organization_id = ?
        AND tw.week_start = weekly.week_start
       ORDER BY weekly.week_start DESC
       LIMIT 5`,
      [employeeId, orgId, employeeId, orgId],
    );

    // 6. Full Timesheet History (Weeks + Entries)
    const [timesheetHistory] = await pool.query(
      `SELECT
          tw.id,
          tw.week_start,
          DATE_ADD(tw.week_start, INTERVAL 6 DAY) AS week_end,
          WEEK(tw.week_start, 3) AS week_number,
          tw.status,
          tw.notes,
          tw.submitted_at,
          COALESCE(SUM(te.total_hours), 0) AS total_hours,
          COALESCE(SUM(te.regular_hours), 0) AS regular_hours,
          COALESCE(SUM(te.overtime_hours), 0) AS overtime_hours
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

    // 8. Pending Approvals count / list (from approvals table)
    const [approvals] = await pool.query(
      `SELECT
          a.id,
          a.entity_type,
          a.entity_id,
          a.status,
          a.comments,
          a.created_at,
          a.updated_at,
          CONCAT(ap.first_name, ' ', ap.last_name) AS approver_name
       FROM approvals a
       LEFT JOIN users ap ON ap.id = a.approver_id
       WHERE a.organization_id = ?
         AND (
           (a.entity_type = 'timesheet' AND a.entity_id IN (
              SELECT id FROM timesheet_weeks WHERE employee_id = ? AND organization_id = ?
           ))
           OR (a.entity_type = 'overtime' AND a.entity_id IN (
              SELECT id FROM overtime_requests WHERE employee_id = ? AND organization_id = ?
           ))
         )
       ORDER BY a.created_at DESC
       LIMIT 20`,
      [orgId, employeeId, orgId, employeeId, orgId],
    );

    return res.json({
      success: true,
      data: {
        employee,
        summary: {
          this_month_hours: Number(monthStats.month_hours),
          regular_hours: Number(monthStats.regular_hours),
          overtime_logged: Number(monthStats.overtime_hours),
          pending_overtime_hours: Number(pendingOt.pending_overtime),
          assigned_projects_count: activeProjects.length,
          assigned_projects_names: activeProjects.map((p) => p.name),
          active_tickets_total: activeTickets.length,
          active_tasks_count: activeTickets.length, // Update when CHG/INC separated
          active_incidents_count: 0, // Update with incidents table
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
            total: tickets.length,
            active: activeTickets.length,
            completed: completedTickets.length,
            breakdown: {
              TSK: activeTickets.length,
              CHG: 0,
              INC: 0,
            },
            tickets,
          },
          overtime_approvals: {
            overtime_requests: overtimeApprovals,
            approvals,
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
