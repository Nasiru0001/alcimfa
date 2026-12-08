import express from "express";
import { 
  uploadResult, 
  updateResult, 
  deleteResult,
  getStudentResult, 
  renderResultCard 
} from "../controllers/resultController.js";
import { protectAdminOrTeacher } from "../middleware/authMiddleware.js";

const router = express.Router();

// ==========================================
// RESULT & SCORE ROUTES
// Teachers & Admins can upload, update, and delete scores (scoped for teachers)
// ==========================================
router.post("/", protectAdminOrTeacher, uploadResult);
router.put("/:id", protectAdminOrTeacher, updateResult);
router.delete("/:id", protectAdminOrTeacher, deleteResult);
router.get("/card/:studentId", renderResultCard);  // Specific route FIRST
router.get("/:studentId", getStudentResult);       // Dynamic route LAST

// ==========================================
// OPTION 3: PUBLIC WITH OPTIONAL AUTH
// Public access, but validates token if provided
// ==========================================
// router.post("/", protect, uploadResult);                      // ✅ Admin only
// router.get("/:studentId", publicOrProtect, getStudentResult); // 🔓 Public or Authenticated
// router.get("/card/:studentId", publicOrProtect, renderResultCard); // 🔓 Public or Authenticated

export default router;
