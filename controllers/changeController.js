const pool = require("../config/database");
const auditLog = require("../middleware/auditLog");

function requireOrg(req) {
  const orgId = req.user?.organization_id;
  if (!orgId) {
    throw Object.assign(new Error("Organization context missing"), {
      status: 403,
    });
  }
  return Number(orgId);
}

/* ── GET /api/changes ────────────────────────────────── */
exports.getAll = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    let {
      page = 1,
      limit = 10,
      search = "",
      filter_type = "", // "project" | "department"
      filter_id = "", // project_id or department_id
      environment = "",
      status = "",
    } = req.query;

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.max(1, Math.min(100, Number(limit) || 10));
    const offset = (pageNum - 1) * limitNum;

    let where = `WHERE c.organization_id = ?`;
    const params = [orgId];

    if (search) {
      where += ` AND (c.change_number LIKE ? OR c.title LIKE ?)`;
      params.push(`%${search}%`, `%${search}%`);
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

    const [[countRow]] = await pool.query(
      `SELECT COUNT(*) AS total FROM changes c ${where}`,
      params,
    );
    const total = Number(countRow.total) || 0;

    const [rows] = await pool.query(
      `SELECT
          c.id,
          c.change_number,
          c.title,
          c.description,
          c.environment,
          c.approval_status,
          c.deployment_window,
          c.project_id,
          p.project_code,
          p.name AS project_name,
          c.department_id,
          d.name AS department_name,
          c.linked_task_id,
          t.name AS linked_task_name,
          CONCAT('TSK-', LPAD(t.id, 3, '0')) AS linked_task_code
       FROM changes c
       LEFT JOIN projects p
         ON p.id = c.project_id AND p.organization_id = c.organization_id
       LEFT JOIN departments d
         ON d.id = c.department_id AND d.organization_id = c.organization_id
       LEFT JOIN tasks t
         ON t.id = c.linked_task_id AND t.organization_id = c.organization_id
       ${where}
       ORDER BY c.deployment_window DESC, c.id DESC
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

/* ── POST /api/changes ───────────────────────────────── */
exports.create = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const {
      title,
      description = null,
      project_id = null,
      department_id = null,
      environment = "STAGING",
      linked_task_id = null,
      approval_status = "PENDING CAB",
      deployment_window,
    } = req.body;

    if (!title || !deployment_window) {
      return res.status(400).json({
        success: false,
        message: "Title and deployment window are required.",
      });
    }

    // Generate next CHG-xxx per org
    const [[last]] = await pool.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(change_number, 5) AS UNSIGNED)), 200) AS max_num
         FROM changes
        WHERE organization_id = ? AND change_number LIKE 'CHG-%'`,
      [orgId],
    );
    const nextNum = Number(last.max_num) + 1;
    const change_number = `CHG-${nextNum}`;

    const [result] = await pool.query(
      `INSERT INTO changes
         (change_number, title, description, project_id, department_id,
          environment, linked_task_id, approval_status, deployment_window,
          created_by, organization_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        change_number,
        title,
        description,
        project_id || null,
        department_id || null,
        environment,
        linked_task_id || null,
        approval_status,
        deployment_window,
        req.user.id,
        orgId,
      ],
    );

    await auditLog(req, "CREATE", "CHANGE", result.insertId, null, {
      change_number,
      title,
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
