const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const pool = require("../config/database");
const auditLog = require("../middleware/auditLog");
const { authenticate } = require("../services/authService");
const {
  createRefreshToken,
  rotateRefreshToken,
  revokeRefreshToken,
} = require("../services/refreshTokenService");
const refreshCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/api/auth",
  maxAge: 7 * 24 * 60 * 60 * 1000,
};
const NAME_MAX = 100;
const MOBILE_RE = /^[0-9+\-\s()]{7,20}$/;

exports.login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
      });
    }

    // Start the absolute session timer.
    const sessionExpiresAt = new Date(
      Date.now() + Number(process.env.SESSION_TIMEOUT_MINUTES || 2) * 60 * 1000,
    );

    const { token, user } = await authenticate(
      email,
      password,
      sessionExpiresAt,
    );

    const refreshToken = await createRefreshToken(
      user.id,
      pool,
      sessionExpiresAt,
    );

    res.cookie("refreshToken", refreshToken, {
      ...refreshCookieOptions,
      maxAge: Math.max(0, sessionExpiresAt.getTime() - Date.now()),
    });

    req.user = user;

    await auditLog(req, "LOGIN", "USER", user.id);

    return res.json({
      success: true,
      message: "Logged in successfully",
      data: {
        token,
        user,
        sessionExpiresAt: sessionExpiresAt.toISOString(),
      },
    });
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({
        success: false,
        message: err.message,
      });
    }

    next(err);
  }
};

exports.logout = async (req, res, next) => {
  try {
    const refreshToken = req.cookies?.refreshToken;

    await revokeRefreshToken(refreshToken);

    res.clearCookie("refreshToken", refreshCookieOptions);

    // Audit only when an authenticated user is available.
    if (req.user?.id) {
      await auditLog(req, "LOGOUT", "USER", req.user.id);
    }

    return res.json({
      success: true,
      message: "Logged out successfully",
    });
  } catch (error) {
    next(error);
  }
};

exports.getMe = async (req, res, next) => {
  try {
    const [users] = await pool.query(
      "SELECT u.id, u.employee_id, u.first_name, u.last_name, u.email, u.mobile, u.designation, u.status, u.role_id, r.name as role_name " +
        "FROM users u JOIN roles r ON u.role_id = r.id WHERE u.id = ?",
      [req.user.id],
    );

    if (!users.length) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    res.json({ success: true, data: users[0] });
  } catch (error) {
    next(error);
  }
};

exports.updateProfile = async (req, res, next) => {
  try {
    const { mobile, first_name, last_name } = req.body;
    const updates = {};

    if (first_name !== undefined && first_name !== null) {
      const v = String(first_name).trim();
      if (!v) {
        return res
          .status(400)
          .json({ success: false, message: "First name cannot be empty" });
      }
      if (v.length > NAME_MAX) {
        return res
          .status(400)
          .json({ success: false, message: "First name is too long" });
      }
      updates.first_name = v;
    }

    if (last_name !== undefined && last_name !== null) {
      const v = String(last_name).trim();
      if (!v) {
        return res
          .status(400)
          .json({ success: false, message: "Last name cannot be empty" });
      }
      if (v.length > NAME_MAX) {
        return res
          .status(400)
          .json({ success: false, message: "Last name is too long" });
      }
      updates.last_name = v;
    }

    if (mobile !== undefined && mobile !== null) {
      const v = String(mobile).trim();
      if (v === "") {
        updates.mobile = null; // allow clearing
      } else if (!MOBILE_RE.test(v)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid mobile number" });
      } else {
        updates.mobile = v;
      }
    }

    if (Object.keys(updates).length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "No fields to update" });
    }

    const setClause = Object.keys(updates)
      .map((k) => `${k} = ?`)
      .join(", ");
    const values = [...Object.values(updates), req.user.id];

    await pool.query(`UPDATE users SET ${setClause} WHERE id = ?`, values);
    await auditLog(req, "UPDATE_PROFILE", "USER", req.user.id, null, updates);

    // Return the refreshed user so the client can update its store.
    const [rows] = await pool.query(
      `SELECT u.id, u.employee_id, u.first_name, u.last_name,
              CONCAT(u.first_name, ' ', COALESCE(u.last_name, '')) AS name,
              u.email, u.mobile, u.designation, u.status, u.role_id,
              u.organization_id, u.profile_photo, u.joining_date,
              u.created_at, u.updated_at,
              o.name AS organization_name, o.code AS organization_code
         FROM users u
         LEFT JOIN organizations o ON u.organization_id = o.id
        WHERE u.id = ?`,
      [req.user.id],
    );

    return res.json({
      success: true,
      message: "Profile updated successfully",
      data: rows[0],
    });
  } catch (error) {
    next(error);
  }
};

/* ------------------------------------------------------------------ */
/*  PUT /auth/change-password                                          */
/* ------------------------------------------------------------------ */
exports.changePassword = async (req, res, next) => {
  try {
    const { oldPassword, newPassword } = req.body;

    if (!oldPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Old password and new password are required",
      });
    }

    if (typeof newPassword !== "string" || newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: "New password must be at least 8 characters long",
      });
    }
    if (!/[A-Z]/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: "New password must contain at least one uppercase letter",
      });
    }
    if (!/[a-z]/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: "New password must contain at least one lowercase letter",
      });
    }
    if (!/[0-9]/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: "New password must contain at least one number",
      });
    }
    if (oldPassword === newPassword) {
      return res.status(400).json({
        success: false,
        message: "New password must differ from the current password",
      });
    }

    const [users] = await pool.query(
      "SELECT password FROM users WHERE id = ?",
      [req.user.id],
    );
    if (!users.length) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }

    const isMatch = await bcrypt.compare(oldPassword, users[0].password);
    if (!isMatch) {
      return res.status(400).json({
        success: false,
        message: "Current password does not match",
      });
    }

    const hashed = await bcrypt.hash(newPassword, 12);
    await pool.query("UPDATE users SET password = ? WHERE id = ?", [
      hashed,
      req.user.id,
    ]);

    await auditLog(req, "CHANGE_PASSWORD", "USER", req.user.id);

    // PRO TIP: if you want to log out *other* sessions, revoke all
    // refresh tokens for this user here (keep the current one if you
    // want the current session to survive). Left as a security note.

    return res.json({
      success: true,
      message: "Password updated successfully",
    });
  } catch (error) {
    next(error);
  }
};

exports.refresh = async (req, res, next) => {
  try {
    const oldRefreshToken = req.cookies?.refreshToken;

    const result = await rotateRefreshToken(oldRefreshToken);

    const { user, refreshToken, sessionExpiresAt } = result;

    const remainingTime = new Date(sessionExpiresAt).getTime() - Date.now();

    if (remainingTime <= 0) {
      throw Object.assign(new Error("Session expired. Please login again."), {
        status: 401,
      });
    }

    const accessToken = jwt.sign(
      {
        id: user.id,
        user_id: user.id,
        role_id: user.role_id,
        employee_id: user.employee_id,
        organization_id: user.organization_id,
        token_type: "access",

        session_exp: Math.floor(new Date(sessionExpiresAt).getTime() / 1000),
      },
      process.env.JWT_SECRET,
      {
        expiresIn: process.env.JWT_EXPIRES_IN || "15m",
      },
    );

    res.cookie("refreshToken", refreshToken, {
      ...refreshCookieOptions,
      maxAge: remainingTime,
    });

    return res.json({
      success: true,
      message: "Token refreshed successfully",
      data: {
        token: accessToken,
        sessionExpiresAt: new Date(sessionExpiresAt).toISOString(),
      },
    });
  } catch (error) {
    if (error.status) {
      res.clearCookie("refreshToken", refreshCookieOptions);

      return res.status(error.status).json({
        success: false,
        message: error.message,
      });
    }

    next(error);
  }
};
