const express = require("express");
const router = express.Router();
const settingsController = require("../controllers/settings.controller");
const auth = require("../middleware/auth");
const roleCheck = require("../middleware/roleCheck");

router.use(auth);

router.get("/", settingsController.getAll);

router.put("/", roleCheck([1, 2]), settingsController.saveBulk); // NEW
router.put("/:id", roleCheck([1, 2]), settingsController.update);

router.get("/:id", settingsController.getById);
router.post("/", roleCheck([1, 2]), settingsController.create);
router.delete("/:id", roleCheck([1, 2]), settingsController.delete);

module.exports = router;
