const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/timesheet.controller");
const auth = require("../middleware/auth");
const roleCheck = require("../middleware/roleCheck");

router.use(auth);

router.get("/", roleCheck([1, 2]), ctrl.getAll);
router.get("/my/today", ctrl.getMyToday);
router.get("/my/week", ctrl.getMyWeek);
router.get("/my/week/summary", ctrl.getMyWeekSummary);
router.get("/my/history", ctrl.getMyHistory);

/* bulk operations (the new way) */
router.post("/bulk", ctrl.saveWeek);
router.post("/submit-week", ctrl.submitWeek);

/* individual entries (kept for backwards compatibility) */
router.post("/", ctrl.create);
router.get("/", ctrl.getAll);
router.post("/:id/submit", ctrl.submit);
router.get("/:id", ctrl.getById);
router.put("/:id", ctrl.update);
router.delete("/:id", ctrl.delete);

module.exports = router;
