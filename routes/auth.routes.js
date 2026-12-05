const router = require("express").Router();

const authCtrl = require("../controllers/authController");
const orgCtrl = require("../controllers/organizationController");
const auth = require("../middleware/auth");
const validate = require("../middleware/validate");

const {
  loginRules,
  registerOrgRules,
} = require("../validators/authValidators");

router.post("/login", loginRules, validate, authCtrl.login);

router.post(
  "/register-organization",
  registerOrgRules,
  validate,
  orgCtrl.register,
);

// Refresh access token using HttpOnly cookie.
router.post("/refresh", authCtrl.refresh);

// Logout must work even if access token has expired.
router.post("/logout", authCtrl.logout);

router.get("/me", auth, authCtrl.getMe);
router.put("/change-password", auth, authCtrl.changePassword);
router.put("/profile", auth, authCtrl.updateProfile);

module.exports = router;
