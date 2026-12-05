const pool = require("../config/database");
const auditLog = require("../middleware/auditLog");

/* ── Validation rules ────────────────────────────────── */
/*
 * Keyed by `setting_key` in the DB. If your keys differ, change the
 * names here (and only here) — the rest of the file stays the same.
 */
const NUMERIC_RULES = {
  working_hours_per_day: { label: "Standard Hours Per Day", max: 24 },
  max_hours_per_day: { label: "Max Allowed Hours Per Day", max: 24 },
  overtime_threshold: { label: "Overtime Trigger Threshold", max: 24 },
};

const CROSS_FIELD_RULES = [
  {
    keys: ["max_hours_per_day", "working_hours_per_day"],
    test: (a, b) => a < b,
    message:
      "Max allowed hours per day cannot be less than standard working hours.",
  },
  {
    keys: ["overtime_threshold", "max_hours_per_day"],
    test: (a, b) => a > b,
    message:
      "Overtime trigger threshold cannot exceed max allowed hours per day.",
  },
];

function validateSettings(merged) {
  const errors = [];

  /* Per-field: numeric, > 0, ≤ 24 */
  for (const [key, rule] of Object.entries(NUMERIC_RULES)) {
    const raw = merged[key];
    if (raw == null || raw === "") continue;
    const num = Number(raw);

    if (!Number.isFinite(num)) {
      errors.push(`${rule.label} must be a number.`);
      continue;
    }
    if (num <= 0) {
      errors.push("Hours must be greater than zero.");
      continue;
    }
    if (num > rule.max) {
      if (key === "max_hours_per_day") {
        errors.push("Max allowed hours per day cannot exceed 24 hours.");
      } else {
        errors.push(`${rule.label} cannot exceed ${rule.max} hours.`);
      }
    }
  }

  /* Cross-field */
  for (const rule of CROSS_FIELD_RULES) {
    const [k1, k2] = rule.keys;
    const v1 = Number(merged[k1]);
    const v2 = Number(merged[k2]);
    if (Number.isFinite(v1) && Number.isFinite(v2) && rule.test(v1, v2)) {
      errors.push(rule.message);
    }
  }

  return errors;
}

async function loadSettingsMap(conn) {
  const runner = conn || pool;
  const [rows] = await runner.query(
    "SELECT setting_key, setting_value FROM settings",
  );
  return rows.reduce((acc, r) => {
    acc[r.setting_key] = r.setting_value;
    return acc;
  }, {});
}

/* ── Endpoints ───────────────────────────────────────── */

exports.getAll = async (req, res, next) => {
  try {
    const [settings] = await pool.query("SELECT * FROM settings");
    res.json({ success: true, data: settings });
  } catch (error) {
    next(error);
  }
};

exports.getByKey = async (req, res, next) => {
  try {
    const [settings] = await pool.query(
      "SELECT * FROM settings WHERE setting_key = ?",
      [req.params.id],
    );
    if (!settings.length) {
      return res
        .status(404)
        .json({ success: false, message: "Setting not found" });
    }
    res.json({ success: true, data: settings[0] });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /settings  (bulk)
 * Body: { setting_key: value, ... }
 * Validates the FULL resulting state (existing ∪ updates) inside a
 * transaction, then applies all updates atomically.
 */
exports.saveBulk = async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    const updates = req.body;
    if (!updates || typeof updates !== "object" || Array.isArray(updates)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid payload" });
    }
    const entries = Object.entries(updates);
    if (!entries.length) {
      return res
        .status(400)
        .json({ success: false, message: "No settings provided" });
    }

    await conn.beginTransaction();

    const current = await loadSettingsMap(conn);
    const merged = { ...current };
    for (const [k, v] of entries) merged[k] = v;

    const errors = validateSettings(merged);
    if (errors.length) {
      await conn.rollback();
      return res
        .status(400)
        .json({ success: false, message: errors[0], errors });
    }

    for (const [key, value] of entries) {
      await conn.query(
        "UPDATE settings SET setting_value = ? WHERE setting_key = ?",
        [String(value), key],
      );
    }

    await conn.commit();
    await auditLog(req, "UPDATE", "SETTING", null, null, updates);
    res.json({ success: true, message: "Settings saved" });
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      /* ignore */
    }
    next(error);
  } finally {
    conn.release();
  }
};

/**
 * PUT /settings/:id  (single key, kept for backwards compatibility)
 * Validates against merged state so callers cannot bypass cross-field rules.
 */
exports.update = async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    const { setting_value, description } = req.body;
    const key = req.params.id;

    await conn.beginTransaction();

    const current = await loadSettingsMap(conn);
    const merged = { ...current, [key]: setting_value };

    const errors = validateSettings(merged);
    if (errors.length) {
      await conn.rollback();
      return res
        .status(400)
        .json({ success: false, message: errors[0], errors });
    }

    await conn.query(
      "UPDATE settings SET setting_value=?, description=? WHERE setting_key=?",
      [setting_value, description, key],
    );

    await conn.commit();
    await auditLog(req, "UPDATE", "SETTING", null, null, {
      key,
      value: setting_value,
    });
    res.json({ success: true, message: "Setting updated" });
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      /* ignore */
    }
    next(error);
  } finally {
    conn.release();
  }
};

/* Boilerplate */
exports.getById = async (req, res, next) => {
  this.getByKey(req, res, next);
};
exports.create = async (req, res, next) => res.json({ success: true });
exports.delete = async (req, res, next) => res.json({ success: true });
