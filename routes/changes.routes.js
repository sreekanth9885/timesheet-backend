const express = require("express");
const router = express.Router();
const changeController = require("../controllers/changeController");
const auth = require("../middleware/auth");
const roleCheck = require("../middleware/roleCheck");

router.use(auth);

router.get("/", changeController.getAll);
router.post("/", roleCheck([1, 2]), changeController.create);
router.get("/stats", changeController.getStats);
module.exports = router;
