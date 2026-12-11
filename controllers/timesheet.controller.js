const pool = require("../config/database");
const auditLog = require("../middleware/auditLog");

const ROLES = { SUPER_ADMIN: 1, ORG_ADMIN: 2, EMPLOYEE: 3 };

const DEFAULT_MAX_HOURS_PER_DAY = 24; // hard safety cap
const DEFAULT_OVERTIME_THRESHOLD = 8; // OT starts above this
const DEFAULT_WEEKLY_TARGET_HOURS = 40;
const OT_REASON = "Auto-generated from timesheet";

/* ─────────────────────────── helpers ─────────────────────────── */

function requireOrg(req) {
  const orgId = req.user?.organization_id;
  if (!orgId) {
    throw Object.assign(new Error("Organization context missing"), {
      status: 403,
    });
  }
  return Number(orgId);
}

function toPositiveNumber(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function isDateString(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * Derive HH:MM:SS end_time from a start time + decimal hours.
 * Keeps the DB schema (time columns) intact while the UI works in hours.
 */
function deriveEndTime(startTime, hours) {
  const [hh, mm] = startTime.split(":").map(Number);
  const totalMinutes = hh * 60 + mm + Math.round(hours * 60);
  const endH = Math.floor(totalMinutes / 60) % 24;
  const endM = totalMinutes % 60;
  return `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}:00`;
}

/**
 * Given the running total already logged on a day and the hours of a new
 * entry, split into regular + overtime based on the threshold.
 */
function splitHours(runningTotal, hours, threshold) {
  const regular = Math.max(0, Math.min(hours, threshold - runningTotal));
  const overtime = Math.max(0, hours - regular);
  return { regular, overtime };
}

async function loadOrgSettings(orgId, conn = pool) {
  const [rows] = await conn.query(
    `SELECT setting_key, setting_value FROM settings
      WHERE organization_id = ?
        AND setting_key IN ('max_hours_per_day', 'overtime_threshold', 'weekly_target_hours')`,
    [orgId],
  );
  const map = Object.fromEntries(
    rows.map((r) => [r.setting_key, r.setting_value]),
  );
  return {
    maxHours: toPositiveNumber(
      map.max_hours_per_day,
      DEFAULT_MAX_HOURS_PER_DAY,
    ),
    overtimeThreshold: toPositiveNumber(
      map.overtime_threshold,
      DEFAULT_OVERTIME_THRESHOLD,
    ),
    weeklyTargetHours: toPositiveNumber(
      // 🐛 BUG_TMS_009
      map.weekly_target_hours,
      DEFAULT_WEEKLY_TARGET_HOURS,
    ),
  };
}

async function findEntryInOrg(conn, entryId, orgId) {
  const [rows] = await conn.query(
    `SELECT * FROM timesheet_entries
      WHERE id = ? AND organization_id = ?
      LIMIT 1`,
    [entryId, orgId],
  );
  return rows[0] || null;
}

/* ───────────────── batched project / task validation ─────────── */

async function validateBatch(conn, { orgId, employeeId, roleId, entries }) {
  if (!entries.length) return;

  const projectIds = [...new Set(entries.map((e) => e.project_id))];
  const taskIds = [...new Set(entries.map((e) => e.task_id).filter(Boolean))];

  const [projects] = await conn.query(
    `SELECT id, status FROM projects WHERE id IN (?) AND organization_id = ?`,
    [projectIds, orgId],
  );
  const projectMap = new Map(projects.map((p) => [p.id, p]));

  for (const pid of projectIds) {
    const p = projectMap.get(pid);
    if (!p) {
      throw Object.assign(
        new Error(`Project ${pid} not found in your organization`),
        { status: 400 },
      );
    }
    if (["completed", "cancelled", "on_hold"].includes(p.status)) {
      throw Object.assign(new Error(`Project ${pid} is inactive/closed`), {
        status: 400,
      });
    }
  }

  if (Number(roleId) === ROLES.EMPLOYEE) {
    const [assignments] = await conn.query(
      `SELECT project_id FROM project_employees
        WHERE project_id IN (?) AND employee_id = ? AND organization_id = ?`,
      [projectIds, employeeId, orgId],
    );
    const assigned = new Set(assignments.map((a) => a.project_id));
    for (const pid of projectIds) {
      if (!assigned.has(pid)) {
        throw Object.assign(
          new Error(`You are not assigned to project ${pid}`),
          { status: 403 },
        );
      }
    }
  }

  if (taskIds.length) {
    const [tasks] = await conn.query(
      `SELECT id, project_id FROM tasks
        WHERE id IN (?) AND organization_id = ?`,
      [taskIds, orgId],
    );
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    for (const e of entries) {
      if (!e.task_id) continue;
      const t = taskMap.get(e.task_id);
      if (!t || t.project_id !== e.project_id) {
        throw Object.assign(
          new Error(
            `Task ${e.task_id} does not belong to project ${e.project_id}`,
          ),
          { status: 400 },
        );
      }
    }
  }
}

/* ───────────────────── overtime recalculation ─────────────────── */

/**
 * Recompute regular_hours / overtime_hours / is_overtime for EVERY entry
 * on a given (employee, date), ordered by start_time. Then resync the
 * auto-generated overtime_requests rows. MUST be called inside a transaction.
 */
async function recomputeDailyOvertime(
  conn,
  { employeeId, orgId, date, overtimeThreshold },
) {
  const [entries] = await conn.query(
    `SELECT id, total_hours FROM timesheet_entries
      WHERE employee_id = ? AND organization_id = ? AND date = ?
      ORDER BY start_time ASC, id ASC
      FOR UPDATE`,
    [employeeId, orgId, date],
  );

  let running = 0;
  for (const entry of entries) {
    const hours = Number(entry.total_hours);
    const { regular, overtime } = splitHours(running, hours, overtimeThreshold);
    running += hours;

    await conn.query(
      `UPDATE timesheet_entries
          SET regular_hours = ?, overtime_hours = ?, is_overtime = ?
        WHERE id = ?`,
      [regular, overtime, overtime > 0 ? 1 : 0, entry.id],
    );
  }

  await syncOvertimeRequests(conn, { employeeId, orgId, date });

  return {
    total: running,
    overtime: Math.max(0, running - overtimeThreshold),
  };
}

/**
 * Rebuild auto-generated overtime_requests for a day.
 * Only rows with reason = OT_REASON are deleted (user-created OT rows kept).
 */
async function syncOvertimeRequests(conn, { employeeId, orgId, date }) {
  await conn.query(
    `DELETE FROM overtime_requests
      WHERE employee_id = ? AND organization_id = ? AND date = ? AND reason = ?`,
    [employeeId, orgId, date, OT_REASON],
  );

  const [rows] = await conn.query(
    `SELECT id, overtime_hours FROM timesheet_entries
      WHERE employee_id = ? AND organization_id = ? AND date = ?
        AND overtime_hours > 0`,
    [employeeId, orgId, date],
  );

  for (const r of rows) {
    await conn.query(
      `INSERT INTO overtime_requests
         (employee_id, timesheet_entry_id, date, extra_hours, reason,
          organization_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [employeeId, r.id, date, Number(r.overtime_hours), OT_REASON, orgId],
    );
  }
}

/* ═══════════════════════════════════════════════════════════════
   POST /api/timesheets/bulk
   BUG_TMS_008 — submitted entries remain editable.
   Only approved/rejected entries lock the week.
   ═══════════════════════════════════════════════════════════════ */
exports.saveWeek = async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const orgId = requireOrg(req);
    const employeeId = Number(req.user.id);
    const roleId = Number(req.user.role_id);

    const {
      week_start,
      entries = [],
      delete_ids = [],
      notes,
      submit = false,
    } = req.body;

    if (!isDateString(week_start)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "week_start must be YYYY-MM-DD",
      });
    }
    const weekStart = week_start;
    const weekEnd = addDays(weekStart, 6);

    const { maxHours, overtimeThreshold, weeklyTargetHours } =
      await loadOrgSettings(orgId, conn);

    /* ── 🐛 BUG_TMS_008 FIX ──
       Old check: `AND status <> 'draft'` → locked on 'submitted'
       New check: `AND status IN ('approved','rejected')` → allows edits on
       'submitted' while still protecting finalised (approved/rejected) weeks.
    */
    const [lockedRows] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM timesheet_entries
        WHERE employee_id = ? AND organization_id = ?
          AND date BETWEEN ? AND ?
          AND status IN ('approved','rejected')`,
      [employeeId, orgId, weekStart, weekEnd],
    );
    if (Number(lockedRows[0].cnt) > 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message:
          "This week contains approved or rejected entries and cannot be edited. Contact your manager.",
      });
    }

    /* ── deletes — allow removing submitted entries too ── */
    const deleteIds = (delete_ids || [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0);

    if (deleteIds.length) {
      await conn.query(
        `DELETE FROM timesheet_entries
          WHERE id IN (?) AND employee_id = ? AND organization_id = ?
            AND status IN ('draft','submitted')`,
        [deleteIds, employeeId, orgId],
      );
    }

    /* ── normalize payload ── */
    const prepared = (entries || []).map((raw) => ({
      id: raw.id ? Number(raw.id) : null,
      date: raw.date,
      project_id: Number(raw.project_id),
      task_id: raw.task_id ? Number(raw.task_id) : null,
      type: raw.type === "Non-Billable" ? "Non-Billable" : "Billable",
      hours: Number(raw.hours),
      description: raw.description || null,
    }));

    for (const e of prepared) {
      if (!isDateString(e.date) || e.date < weekStart || e.date > weekEnd) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Entry date ${e.date} is outside the selected week`,
        });
      }
      if (!Number.isFinite(e.hours) || e.hours <= 0 || e.hours > maxHours) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Hours must be > 0 and <= ${maxHours}`,
        });
      }
      if (!Number.isInteger(e.project_id) || e.project_id <= 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "Valid project_id required for every entry",
        });
      }
    }

    const payloadDayTotals = {};
    for (const e of prepared) {
      payloadDayTotals[e.date] = (payloadDayTotals[e.date] || 0) + e.hours;
    }
    for (const [date, total] of Object.entries(payloadDayTotals)) {
      if (total > maxHours) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Total hours on ${date} exceed ${maxHours}h`,
        });
      }
    }

    await validateBatch(conn, {
      orgId,
      employeeId,
      roleId,
      entries: prepared,
    });

    /* ── upsert ── */
    const savedIds = [];
    for (const e of prepared) {
      const startTime = "09:00:00";
      const endTime = deriveEndTime("09:00", e.hours);
      const desc = e.description || "Timesheet entry";

      if (e.id) {
        const [existing] = await conn.query(
          `SELECT id, status FROM timesheet_entries
            WHERE id = ? AND employee_id = ? AND organization_id = ?
            LIMIT 1`,
          [e.id, employeeId, orgId],
        );
        if (!existing[0]) {
          await conn.rollback();
          return res.status(404).json({
            success: false,
            message: `Entry ${e.id} not found`,
          });
        }

        /* 🐛 BUG_TMS_008 FIX — permit updating 'submitted' entries */
        if (!["draft", "submitted"].includes(existing[0].status)) {
          await conn.rollback();
          return res.status(400).json({
            success: false,
            message: `Entry ${e.id} is ${existing[0].status} and cannot be edited`,
          });
        }

        await conn.query(
          `UPDATE timesheet_entries
              SET date = ?, project_id = ?, task_id = ?, type = ?,
                  start_time = ?, end_time = ?, break_minutes = 0,
                  total_hours = ?, description = ?, work_summary = ?
            WHERE id = ?`,
          [
            e.date,
            e.project_id,
            e.task_id,
            e.type,
            startTime,
            endTime,
            e.hours,
            desc,
            desc,
            e.id,
          ],
        );
        savedIds.push(e.id);
      } else {
        const [result] = await conn.query(
          `INSERT INTO timesheet_entries
             (employee_id, date, project_id, task_id, start_time, end_time,
              break_minutes, total_hours, type, description, work_summary,
              status, organization_id)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'draft', ?)`,
          [
            employeeId,
            e.date,
            e.project_id,
            e.task_id,
            startTime,
            endTime,
            e.hours,
            e.type,
            desc,
            desc,
            orgId,
          ],
        );
        savedIds.push(result.insertId);
      }
    }

    /* ── recompute overtime for affected days ── */
    const affectedDates = new Set(prepared.map((e) => e.date));
    for (const date of affectedDates) {
      await recomputeDailyOvertime(conn, {
        employeeId,
        orgId,
        date,
        overtimeThreshold,
      });
    }

    /* ── notes ── */
    if (typeof notes === "string") {
      await conn.query(
        `INSERT INTO timesheet_weeks
           (employee_id, week_start, notes, organization_id)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE notes = VALUES(notes), updated_at = NOW()`,
        [employeeId, weekStart, notes, orgId],
      );
    }

    /* ── submit ── */
    if (submit) {
      const [weekEntries] = await conn.query(
        `SELECT id, date,total_hours, overtime_hours, description FROM timesheet_entries
          WHERE employee_id = ? AND organization_id = ?
            AND date BETWEEN ? AND ?
          FOR UPDATE`,
        [employeeId, orgId, weekStart, weekEnd],
      );

      if (!weekEntries.length) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "No entries to submit",
        });
      }
      /* 🐛 BUG_TMS_009 — weekly target gate */
      const weeklyTotal = weekEntries.reduce(
        (sum, e) => sum + Number(e.total_hours || 0),
        0,
      );
      if (weeklyTotal < weeklyTargetHours) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Weekly target of ${weeklyTargetHours}h not reached. Currently logged: ${weeklyTotal.toFixed(2)}h — need ${(weeklyTargetHours - weeklyTotal).toFixed(2)}h more.`,
        });
      }
      const missing = weekEntries.find(
        (e) =>
          Number(e.overtime_hours) > 0 &&
          (!e.description || !e.description.trim()),
      );
      if (missing) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Overtime description required for ${
            String(missing.date).split("T")[0]
          }`,
        });
      }

      /* Flip drafts → submitted. Submitted entries stay submitted (no-op).
         This makes re-submit idempotent — safe to call multiple times. */
      await conn.query(
        `UPDATE timesheet_entries SET status = 'submitted'
          WHERE employee_id = ? AND organization_id = ?
            AND date BETWEEN ? AND ? AND status = 'draft'`,
        [employeeId, orgId, weekStart, weekEnd],
      );

      await conn.query(
        `INSERT INTO timesheet_weeks
           (employee_id, week_start, notes, status, submitted_at,
            organization_id)
         VALUES (?, ?, ?, 'submitted', NOW(), ?)
         ON DUPLICATE KEY UPDATE
           status = 'submitted',
           submitted_at = NOW()`,
        [employeeId, weekStart, typeof notes === "string" ? notes : "", orgId],
      );
    }

    await conn.commit();

    await auditLog(
      req,
      submit ? "SUBMIT" : "BULK_SAVE",
      "TIMESHEET",
      null,
      null,
      {
        week_start: weekStart,
        saved_count: savedIds.length,
        deleted_count: deleteIds.length,
        submitted: !!submit,
      },
    );

    res.json({
      success: true,
      message: submit
        ? "Timesheet submitted successfully"
        : "Draft saved successfully",
      data: {
        week_start: weekStart,
        week_end: weekEnd,
        saved_ids: savedIds,
        submitted: !!submit,
      },
    });
  } catch (error) {
    await conn.rollback();
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  } finally {
    conn.release();
  }
};

/* ═══════════════════════════════════════════════════════════════
   POST /api/timesheets  —  single entry (back-compat)
   ═══════════════════════════════════════════════════════════════ */
exports.create = async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const orgId = requireOrg(req);
    const employeeId = Number(req.user.id);
    const roleId = Number(req.user.role_id);

    const {
      date,
      project_id,
      task_id,
      type = "Billable",
      hours,
      start_time,
      end_time,
      break_minutes = 0,
      description,
      work_summary,
      overtime_description,
    } = req.body;

    if (!isDateString(date)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Valid date (YYYY-MM-DD) required",
      });
    }

    let hoursNum, startTime, endTime, breakMin;
    if (hours != null) {
      hoursNum = Number(hours);
      if (!Number.isFinite(hoursNum) || hoursNum <= 0 || hoursNum > 24) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "hours must be > 0 and <= 24",
        });
      }
      startTime = "09:00:00";
      breakMin = 0;
      endTime = deriveEndTime("09:00", hoursNum);
    } else if (start_time && end_time) {
      const s = new Date(`1970-01-01T${start_time}Z`);
      const e = new Date(`1970-01-01T${end_time}Z`);
      let diff = (e - s) / 3_600_000;
      if (diff < 0) diff += 24;
      hoursNum = diff - (Number(break_minutes) || 0) / 60;
      if (hoursNum <= 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "Duration must be > 0 minutes",
        });
      }
      startTime = start_time;
      endTime = end_time;
      breakMin = Number(break_minutes) || 0;
    } else {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Provide hours OR start_time/end_time",
      });
    }

    const pid = Number(project_id);
    const tid = task_id ? Number(task_id) : null;

    await validateBatch(conn, {
      orgId,
      employeeId,
      roleId,
      entries: [{ project_id: pid, task_id: tid }],
    });

    const { maxHours, overtimeThreshold } = await loadOrgSettings(orgId, conn);

    const [daySum] = await conn.query(
      `SELECT COALESCE(SUM(total_hours), 0) AS total
         FROM timesheet_entries
        WHERE employee_id = ? AND organization_id = ? AND date = ?
        FOR UPDATE`,
      [employeeId, orgId, date],
    );
    const dayTotal = Number(daySum[0].total || 0);
    if (dayTotal + hoursNum > maxHours) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Exceeds max allowed hours per day (${maxHours}h)`,
      });
    }

    const { regular, overtime } = splitHours(
      dayTotal,
      hoursNum,
      overtimeThreshold,
    );
    const descText =
      overtime_description || description || work_summary || "Timesheet entry";

    const [result] = await conn.query(
      `INSERT INTO timesheet_entries
         (employee_id, date, project_id, task_id, start_time, end_time,
          break_minutes, total_hours, regular_hours, overtime_hours,
          type, description, work_summary, is_overtime, status,
          organization_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
      [
        employeeId,
        date,
        pid,
        tid,
        startTime,
        endTime,
        breakMin,
        hoursNum,
        regular,
        overtime,
        type === "Non-Billable" ? "Non-Billable" : "Billable",
        descText,
        work_summary || descText,
        overtime > 0 ? 1 : 0,
        orgId,
      ],
    );

    await recomputeDailyOvertime(conn, {
      employeeId,
      orgId,
      date,
      overtimeThreshold,
    });

    await conn.commit();
    await auditLog(req, "CREATE", "TIMESHEET", result.insertId, null, req.body);

    res.status(201).json({
      success: true,
      data: { id: result.insertId },
      message: "Timesheet entry created",
    });
  } catch (error) {
    await conn.rollback();
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  } finally {
    conn.release();
  }
};

/* ═══════════════════════════════════════════════════════════════
   PUT /api/timesheets/:id
   ═══════════════════════════════════════════════════════════════ */
exports.update = async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const orgId = requireOrg(req);
    const employeeId = Number(req.user.id);
    const roleId = Number(req.user.role_id);

    const entry = await findEntryInOrg(conn, req.params.id, orgId);
    if (!entry) {
      await conn.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Entry not found" });
    }
    if (
      Number(roleId) === ROLES.EMPLOYEE &&
      Number(entry.employee_id) !== employeeId
    ) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    if (entry.status !== "draft") {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Cannot edit non-draft entries",
      });
    }

    const {
      date = String(entry.date).split("T")[0],
      project_id = entry.project_id,
      task_id = entry.task_id,
      type = entry.type,
      hours,
      start_time,
      end_time,
      break_minutes,
      description = entry.description,
      work_summary = entry.work_summary,
      overtime_description,
    } = req.body;

    if (!isDateString(date)) {
      await conn.rollback();
      return res
        .status(400)
        .json({ success: false, message: "Valid date required" });
    }

    let hoursNum, startTime, endTime, breakMin;
    if (hours != null) {
      hoursNum = Number(hours);
      if (!Number.isFinite(hoursNum) || hoursNum <= 0 || hoursNum > 24) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "hours must be > 0 and <= 24",
        });
      }
      startTime = start_time || "09:00:00";
      endTime = end_time || deriveEndTime("09:00", hoursNum);
      breakMin = Number(break_minutes) || 0;
    } else if (start_time && end_time) {
      const s = new Date(`1970-01-01T${start_time}Z`);
      const e = new Date(`1970-01-01T${end_time}Z`);
      let diff = (e - s) / 3_600_000;
      if (diff < 0) diff += 24;
      hoursNum = diff - (Number(break_minutes) || 0) / 60;
      if (hoursNum <= 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "Duration must be > 0",
        });
      }
      startTime = start_time;
      endTime = end_time;
      breakMin = Number(break_minutes) || 0;
    } else {
      hoursNum = Number(entry.total_hours);
      startTime = entry.start_time;
      endTime = entry.end_time;
      breakMin = entry.break_minutes;
    }

    const pid = Number(project_id);
    const tid = task_id ? Number(task_id) : null;

    await validateBatch(conn, {
      orgId,
      employeeId: Number(entry.employee_id),
      roleId,
      entries: [{ project_id: pid, task_id: tid }],
    });

    const { maxHours, overtimeThreshold } = await loadOrgSettings(orgId, conn);

    const [daySum] = await conn.query(
      `SELECT COALESCE(SUM(total_hours), 0) AS total
         FROM timesheet_entries
        WHERE employee_id = ? AND organization_id = ?
          AND date = ? AND id <> ?`,
      [entry.employee_id, orgId, date, entry.id],
    );
    const otherTotal = Number(daySum[0].total || 0);
    if (otherTotal + hoursNum > maxHours) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Exceeds max allowed hours per day (${maxHours}h)`,
      });
    }

    const oldDate = String(entry.date).split("T")[0];
    const descText = overtime_description || description || "Timesheet entry";

    await conn.query(
      `UPDATE timesheet_entries
          SET date = ?, project_id = ?, task_id = ?, type = ?,
              start_time = ?, end_time = ?, break_minutes = ?,
              total_hours = ?, description = ?, work_summary = ?
        WHERE id = ? AND organization_id = ?`,
      [
        date,
        pid,
        tid,
        type === "Non-Billable" ? "Non-Billable" : "Billable",
        startTime,
        endTime,
        breakMin,
        hoursNum,
        descText,
        work_summary || descText,
        entry.id,
        orgId,
      ],
    );

    await recomputeDailyOvertime(conn, {
      employeeId: Number(entry.employee_id),
      orgId,
      date: oldDate,
      overtimeThreshold,
    });
    if (oldDate !== date) {
      await recomputeDailyOvertime(conn, {
        employeeId: Number(entry.employee_id),
        orgId,
        date,
        overtimeThreshold,
      });
    }

    await conn.commit();
    await auditLog(req, "UPDATE", "TIMESHEET", entry.id, entry, req.body);

    res.json({ success: true, message: "Timesheet updated" });
  } catch (error) {
    await conn.rollback();
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  } finally {
    conn.release();
  }
};

/* ═══════════════════════════════════════════════════════════════
   DELETE /api/timesheets/:id
   ═══════════════════════════════════════════════════════════════ */
exports.delete = async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const orgId = requireOrg(req);
    const employeeId = Number(req.user.id);
    const roleId = Number(req.user.role_id);

    const entry = await findEntryInOrg(conn, req.params.id, orgId);
    if (!entry) {
      await conn.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Entry not found" });
    }
    if (
      Number(roleId) === ROLES.EMPLOYEE &&
      Number(entry.employee_id) !== employeeId
    ) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    if (entry.status !== "draft") {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Only draft entries can be deleted",
      });
    }

    const oldDate = String(entry.date).split("T")[0];
    const entryEmp = Number(entry.employee_id);

    await conn.query(
      `DELETE FROM timesheet_entries WHERE id = ? AND organization_id = ?`,
      [entry.id, orgId],
    );

    const { overtimeThreshold } = await loadOrgSettings(orgId, conn);
    await recomputeDailyOvertime(conn, {
      employeeId: entryEmp,
      orgId,
      date: oldDate,
      overtimeThreshold,
    });

    await conn.commit();
    await auditLog(req, "DELETE", "TIMESHEET", entry.id, entry, null);

    res.json({ success: true, message: "Timesheet deleted" });
  } catch (error) {
    await conn.rollback();
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  } finally {
    conn.release();
  }
};

/* ═══════════════════════════════════════════════════════════════
   POST /api/timesheets/:id/submit
   ═══════════════════════════════════════════════════════════════ */
exports.submit = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const entry = await findEntryInOrg(pool, req.params.id, orgId);
    if (!entry) {
      return res
        .status(404)
        .json({ success: false, message: "Entry not found" });
    }
    if (
      Number(req.user.role_id) === ROLES.EMPLOYEE &&
      Number(entry.employee_id) !== Number(req.user.id)
    ) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    if (entry.status !== "draft") {
      return res.status(400).json({
        success: false,
        message: "Only draft entries can be submitted",
      });
    }

    await pool.query(
      `UPDATE timesheet_entries SET status = 'submitted'
        WHERE id = ? AND organization_id = ?`,
      [req.params.id, orgId],
    );
    await auditLog(
      req,
      "SUBMIT",
      "TIMESHEET",
      req.params.id,
      { status: "draft" },
      { status: "submitted" },
    );

    res.json({ success: true, message: "Timesheet submitted" });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ═══════════════════════════════════════════════════════════════
   POST /api/timesheets/submit-week
   ═══════════════════════════════════════════════════════════════ */
exports.submitWeek = async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const orgId = requireOrg(req);
    const employeeId = Number(req.user.id);
    const { week_start } = req.body;

    if (!isDateString(week_start)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "week_start must be YYYY-MM-DD",
      });
    }
    const weekEnd = addDays(week_start, 6);
    const { weeklyTargetHours } = await loadOrgSettings(orgId, conn);
    const [entries] = await conn.query(
      `SELECT id, date, total_hours, overtime_hours, description
         FROM timesheet_entries
        WHERE employee_id = ? AND organization_id = ?
          AND date BETWEEN ? AND ? AND status = 'draft'
        FOR UPDATE`,
      [employeeId, orgId, week_start, weekEnd],
    );

    if (!entries.length) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "No draft entries to submit",
      });
    }
    const [sumRow] = await conn.query(
      `SELECT COALESCE(SUM(total_hours), 0) AS total
         FROM timesheet_entries
        WHERE employee_id = ? AND organization_id = ?
          AND date BETWEEN ? AND ?`,
      [employeeId, orgId, week_start, weekEnd],
    );
    const weeklyTotal = Number(sumRow[0].total || 0);
    if (weeklyTotal < weeklyTargetHours) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Weekly target of ${weeklyTargetHours}h not reached. Currently logged: ${weeklyTotal.toFixed(2)}h — need ${(weeklyTargetHours - weeklyTotal).toFixed(2)}h more.`,
      });
    }
    const missing = entries.find(
      (e) =>
        Number(e.overtime_hours) > 0 &&
        (!e.description || !e.description.trim()),
    );
    if (missing) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Overtime description required for ${
          String(missing.date).split("T")[0]
        }`,
      });
    }

    const [result] = await conn.query(
      `UPDATE timesheet_entries SET status = 'submitted'
        WHERE employee_id = ? AND organization_id = ?
          AND date BETWEEN ? AND ? AND status = 'draft'`,
      [employeeId, orgId, week_start, weekEnd],
    );

    await conn.query(
      `INSERT INTO timesheet_weeks
         (employee_id, week_start, status, submitted_at, organization_id)
       VALUES (?, ?, 'submitted', NOW(), ?)
       ON DUPLICATE KEY UPDATE
         status = 'submitted',
         submitted_at = NOW()`,
      [employeeId, week_start, orgId],
    );

    await conn.commit();
    await auditLog(req, "SUBMIT_WEEK", "TIMESHEET", null, null, {
      week_start,
    });

    res.json({
      success: true,
      message: "Week submitted",
      data: { submitted_count: result.affectedRows },
    });
  } catch (error) {
    await conn.rollback();
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  } finally {
    conn.release();
  }
};

/* ═══════════════════════════════════════════════════════════════
   GET /api/timesheets/my/week?date=YYYY-MM-DD
   ═══════════════════════════════════════════════════════════════ */
exports.getMyWeek = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const raw = req.query.date || new Date().toISOString().slice(0, 10);

    if (!isDateString(raw)) {
      return res.status(400).json({
        success: false,
        message: "Invalid date param (expected YYYY-MM-DD)",
      });
    }

    // Frontend already sends Monday as the anchor — use it as-is.
    const weekStart = raw;
    const weekEnd = addDays(weekStart, 6);

    const [entries] = await pool.query(
      `SELECT * FROM timesheet_entries
        WHERE employee_id = ? AND organization_id = ?
          AND date BETWEEN ? AND ?
        ORDER BY date ASC, start_time ASC, id ASC`,
      [req.user.id, orgId, weekStart, weekEnd],
    );

    const [weekRows] = await pool.query(
      `SELECT notes, status, submitted_at FROM timesheet_weeks
        WHERE employee_id = ? AND organization_id = ? AND week_start = ?`,
      [req.user.id, orgId, weekStart],
    );

    res.json({
      success: true,
      data: entries,
      meta: {
        week_start: weekStart,
        week_end: weekEnd,
        notes: weekRows[0]?.notes || "",
        week_status: weekRows[0]?.status || "draft",
        submitted_at: weekRows[0]?.submitted_at || null,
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

/* ═══════════════════════════════════════════════════════════════
   GET /api/timesheets/my/week/summary?date=YYYY-MM-DD
   ═══════════════════════════════════════════════════════════════ */
exports.getMyWeekSummary = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const raw = req.query.date;
    if (!isDateString(raw)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid date param" });
    }
    const weekEnd = addDays(raw, 6);

    const [rows] = await pool.query(
      `SELECT
         COALESCE(SUM(total_hours), 0)    AS total_hours,
         COALESCE(SUM(regular_hours), 0)  AS regular_hours,
         COALESCE(SUM(overtime_hours), 0) AS overtime_hours,
         SUM(CASE WHEN status = 'draft'     THEN 1 ELSE 0 END) AS draft_count,
         SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END) AS submitted_count,
         SUM(CASE WHEN status = 'approved'  THEN 1 ELSE 0 END) AS approved_count
       FROM timesheet_entries
       WHERE employee_id = ? AND organization_id = ?
         AND date BETWEEN ? AND ?`,
      [req.user.id, orgId, raw, weekEnd],
    );

    res.json({
      success: true,
      data: rows[0],
      meta: { week_start: raw, week_end: weekEnd },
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

/* ═══════════════════════════════════════════════════════════════
   GET /api/timesheets
   ═══════════════════════════════════════════════════════════════ */
exports.getAll = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    let query = `
      SELECT t.*, p.name AS project_name,
             u.first_name AS employee_first, u.last_name AS employee_last
        FROM timesheet_entries t
        LEFT JOIN projects p
          ON p.id = t.project_id
         AND p.organization_id = t.organization_id
        LEFT JOIN users u
          ON u.id = t.employee_id
         AND u.organization_id = t.organization_id
       WHERE t.organization_id = ?
    `;
    const params = [orgId];
    if (Number(req.user.role_id) === ROLES.EMPLOYEE) {
      query += " AND t.employee_id = ?";
      params.push(req.user.id);
    }
    query += " ORDER BY t.date DESC, t.start_time DESC";
    const [entries] = await pool.query(query, params);
    res.json({ success: true, data: entries });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ═══════════════════════════════════════════════════════════════
   GET /api/timesheets/:id
   ═══════════════════════════════════════════════════════════════ */
exports.getById = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const entry = await findEntryInOrg(pool, req.params.id, orgId);
    if (!entry) {
      return res
        .status(404)
        .json({ success: false, message: "Entry not found" });
    }
    if (
      Number(req.user.role_id) === ROLES.EMPLOYEE &&
      Number(entry.employee_id) !== Number(req.user.id)
    ) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    res.json({ success: true, data: entry });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ═══════════════════════════════════════════════════════════════
   GET /api/timesheets/my/today
   ═══════════════════════════════════════════════════════════════ */
exports.getMyToday = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const today = new Date().toISOString().split("T")[0];
    const [entries] = await pool.query(
      `SELECT * FROM timesheet_entries
        WHERE employee_id = ? AND organization_id = ? AND date = ?`,
      [req.user.id, orgId, today],
    );
    res.json({ success: true, data: entries });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};

/* ═══════════════════════════════════════════════════════════════
   GET /api/timesheets/my/history?start_date=&end_date=
   ═══════════════════════════════════════════════════════════════ */
exports.getMyHistory = async (req, res, next) => {
  try {
    const orgId = requireOrg(req);
    const { start_date, end_date } = req.query;
    let query = `
      SELECT t.*, p.name AS project_name, tk.name AS task_name
        FROM timesheet_entries t
        LEFT JOIN projects p
          ON p.id = t.project_id
         AND p.organization_id = t.organization_id
        LEFT JOIN tasks tk
          ON tk.id = t.task_id
         AND tk.organization_id = t.organization_id
       WHERE t.employee_id = ? AND t.organization_id = ?
    `;
    const params = [req.user.id, orgId];
    if (start_date && end_date) {
      query += " AND t.date BETWEEN ? AND ?";
      params.push(start_date, end_date);
    }
    query += " ORDER BY t.date DESC, t.start_time DESC";
    const [entries] = await pool.query(query, params);
    res.json({ success: true, data: entries });
  } catch (error) {
    if (error.status) {
      return res
        .status(error.status)
        .json({ success: false, message: error.message });
    }
    next(error);
  }
};
