const express = require("express");
const router = express.Router();
const inController = require("../controllers/incidentsController");
const auth = require("../middleware/auth");
const roleCheck = require("../middleware/roleCheck");

router.use(auth);

router.get("/", inController.getAll);
router.post("/", roleCheck([1, 2]), inController.create);
router.get("/stats", inController.getStats);
router.put("/:id", roleCheck([1, 2]), inController.update);
router.delete("/:id", roleCheck([1, 2]), inController.delete);
router.patch("/:id/status", inController.updateStatus);
module.exports = router;
