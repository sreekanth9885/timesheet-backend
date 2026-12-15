const crypto = require("crypto");
const pool = require("../config/database");

const REFRESH_TOKEN_DAYS = Number(process.env.REFRESH_TOKEN_DAYS || 7);

const SESSION_TIMEOUT_MINUTES = Number(
  process.env.SESSION_TIMEOUT_MINUTES || 2,
);

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function createRefreshToken(
  userId,
  connection = pool,
  sessionExpiresAt = null,
) {
  const token = crypto.randomBytes(64).toString("hex");

  const expiry =
    sessionExpiresAt ||
    new Date(Date.now() + SESSION_TIMEOUT_MINUTES * 60 * 1000);

  await connection.query(
    `INSERT INTO refresh_tokens
      (user_id, token_hash, expires_at, session_expires_at)
     VALUES (
       ?, ?,
       LEAST(
         DATE_ADD(NOW(), INTERVAL ? DAY),
         ?
       ),
       ?
     )`,
    [userId, hashToken(token), REFRESH_TOKEN_DAYS, expiry, expiry],
  );

  return token;
}

async function rotateRefreshToken(oldToken) {
  if (!oldToken) {
    throw Object.assign(new Error("Refresh token required"), { status: 401 });
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT
          rt.id AS refresh_id,
          rt.user_id,
          rt.session_expires_at,
          u.role_id,
          u.employee_id,
          u.organization_id,
          u.status AS user_status,
          o.status AS organization_status
       FROM refresh_tokens rt
       INNER JOIN users u ON u.id = rt.user_id
       INNER JOIN organizations o ON o.id = u.organization_id
       WHERE rt.token_hash = ?
         AND rt.revoked_at IS NULL
         AND rt.expires_at > NOW()
         AND rt.session_expires_at > NOW()
       LIMIT 1
       FOR UPDATE`,
      [hashToken(oldToken)],
    );

    if (!rows.length) {
      throw Object.assign(
        new Error("Session expired or refresh token invalid"),
        { status: 401 },
      );
    }

    const user = rows[0];

    if (
      user.user_status !== "active" ||
      user.organization_status !== "active"
    ) {
      await connection.query(
        `UPDATE refresh_tokens
         SET revoked_at = NOW()
         WHERE user_id = ?
           AND revoked_at IS NULL`,
        [user.user_id],
      );

      await connection.commit();

      throw Object.assign(new Error("Account or organization is inactive"), {
        status: 403,
      });
    }

    // Revoke previous token.
    await connection.query(
      `UPDATE refresh_tokens
       SET revoked_at = NOW()
       WHERE id = ?`,
      [user.refresh_id],
    );

    // Preserve original session expiry.
    const newRefreshToken = await createRefreshToken(
      user.user_id,
      connection,
      user.session_expires_at,
    );

    await connection.commit();

    return {
      refreshToken: newRefreshToken,
      sessionExpiresAt: user.session_expires_at,
      user: {
        id: user.user_id,
        role_id: user.role_id,
        employee_id: user.employee_id,
        organization_id: user.organization_id,
      },
    };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function revokeRefreshToken(token) {
  if (!token) return;

  await pool.query(
    `UPDATE refresh_tokens
     SET revoked_at = NOW()
     WHERE token_hash = ?
       AND revoked_at IS NULL`,
    [hashToken(token)],
  );
}

module.exports = {
  createRefreshToken,
  rotateRefreshToken,
  revokeRefreshToken,
};
