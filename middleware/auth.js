const jwt = require("jsonwebtoken");
const pool = require("../config/database");

const auth = async (req, res, next) => {
  try {
    const authHeader = req.header("Authorization");

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Access denied. No token provided.",
      });
    }

    const token = authHeader.substring(7);
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (decoded.token_type !== "access") {
      return res.status(401).json({
        success: false,
        message: "Invalid access token",
      });
    }

    // Enforce absolute session expiry.
    if (!decoded.session_exp || Date.now() >= decoded.session_exp * 1000) {
      return res.status(401).json({
        success: false,
        message: "Session expired. Please login again.",
      });
    }

    const [users] = await pool.query(
      `SELECT id, role_id, employee_id, organization_id
       FROM users
       WHERE id = ?
         AND status = 'active'
       LIMIT 1`,
      [decoded.id],
    );

    if (!users.length) {
      return res.status(401).json({
        success: false,
        message: "User not found or inactive",
      });
    }

    const user = users[0];

    if (Number(decoded.organization_id) !== Number(user.organization_id)) {
      return res.status(403).json({
        success: false,
        message: "Invalid organization context",
      });
    }

    req.user = {
      ...decoded,
      id: user.id,
      role_id: user.role_id,
      employee_id: user.employee_id,
      organization_id: user.organization_id,
    };

    req.organizationId = user.organization_id;

    return next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message:
        error.name === "TokenExpiredError"
          ? "Access token expired"
          : "Invalid token.",
    });
  }
};

module.exports = auth;
