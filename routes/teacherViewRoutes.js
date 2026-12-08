import express from "express";
import jwt from "jsonwebtoken";
import User from "../models/userModel.js";
import Student from "../models/studentModel.js";
import Result from "../models/resultModel.js";
import Admin from "../models/adminModel.js";
import Settings from "../models/settingsModel.js";
import { requireTeacherAuth, redirectIfLoggedIn } from "../middleware/renderMiddleware.js";
import { findStudentByIdOrReg } from "../controllers/studentController.js";
import {
  normalizeClass,
  normalizeSubject,
  computeGradeAndRemark,
  computeGPA,
} from "../controllers/resultController.js";
import { loginStaff } from "../controllers/authController.js";
import bcrypt from "bcryptjs";

const router = express.Router();

// Collect deduplicated assigned class levels from both assignedClasses and assignedSubjects
const getEffectiveAssignedClasses = (teacher) => {
  const fromClasses = Array.isArray(teacher?.assignedClasses) ? teacher.assignedClasses : [];
  const fromSubjects = Array.isArray(teacher?.assignedSubjects)
    ? teacher.assignedSubjects
        .map((item) => (item && typeof item === "object" ? item.classLevel : null))
        .filter(Boolean)
    : [];

  const classMap = new Map();
  for (const cls of [...fromClasses, ...fromSubjects]) {
    const norm = normalizeClass(cls);
    if (norm && !classMap.has(norm)) {
      classMap.set(norm, cls.toString().trim());
    }
  }
  return Array.from(classMap.values());
};

// Check whether teacher is assigned to a specific subject & class (normalized comparison)
const isTeacherAssignedToSubject = (teacher, subjectName, classLevel) => {
  const effectiveNormClasses = getEffectiveAssignedClasses(teacher).map(normalizeClass);
  const targetClassNorm = normalizeClass(classLevel);
  const targetSubjNorm = normalizeSubject(subjectName);
  const assignedSubjects = Array.isArray(teacher?.assignedSubjects) ? teacher.assignedSubjects : [];

  if (assignedSubjects.length > 0) {
    return assignedSubjects.some((item) => {
      const assignedSub = normalizeSubject(item?.subjectName || (typeof item === "string" ? item : ""));
      const assignedClass = normalizeClass(item?.classLevel);

      if (item?.classLevel) {
        return assignedSub === targetSubjNorm && assignedClass === targetClassNorm;
      }
      return (
        assignedSub === targetSubjNorm &&
        (effectiveNormClasses.length === 0 || effectiveNormClasses.includes(targetClassNorm))
      );
    });
  }

  return effectiveNormClasses.length === 0 || effectiveNormClasses.includes(targetClassNorm);
};

// ==========================================
// 1. AUTHENTICATION & LOGIN
// ==========================================

// Teacher login page - Redirect to unified Staff Portal
router.get("/login", redirectIfLoggedIn, (req, res) => {
  res.redirect("/admin/login");
});

// Process teacher login (supports legacy POST /teacher/login via unified staff login)
router.post("/login", loginStaff);

// Teacher registration page
router.get("/signup", redirectIfLoggedIn, (req, res) => {
  res.render("teacher/signup", {
    title: "Teacher Sign Up",
    error: req.query.error || null,
    success: req.query.success || null,
  });
});

// Process teacher registration
router.post("/signup", async (req, res) => {
  const isJson = req.is("json") || (req.headers.accept && req.headers.accept.includes("application/json") && !req.headers.accept.includes("text/html"));
  const { name, email, password } = req.body;

  const renderError = (message, status = 400) => {
    if (!isJson) {
      return res.status(status).render("teacher/signup", {
        title: "Teacher Sign Up",
        error: message,
        name: name || "",
        email: email || "",
      });
    }
    return res.status(status).json({ success: false, message });
  };

  try {
    if (!name || !email || !password) {
      return renderError("All fields (name, email, password) are required.", 400);
    }

    if (password.length < 6) {
      return renderError("Password must be at least 6 characters long.", 400);
    }

    const trimmedEmail = email.trim().toLowerCase();
    const trimmedName = name.trim();

    // Check if email already exists in User collection
    const existingUser = await User.findOne({ email: trimmedEmail });
    if (existingUser) {
      return renderError("An account with this email already exists.", 400);
    }

    // Check if email already exists in Admin collection
    const existingAdmin = await Admin.findOne({ email: trimmedEmail });
    if (existingAdmin) {
      return renderError("An account with this email already exists.", 400);
    }

    // Create new Teacher account - explicitly empty assignedSubjects and assignedClasses
    const newTeacher = await User.create({
      name: trimmedName,
      email: trimmedEmail,
      password: password,
      role: "teacher",
      assignedSubjects: [],
      assignedClasses: [],
      isActive: true,
    });

    const successMsg = "Teacher account registered successfully! Please sign in.";

    if (isJson) {
      return res.status(201).json({
        success: true,
        message: successMsg,
        user: {
          _id: newTeacher._id,
          name: newTeacher.name,
          email: newTeacher.email,
          role: newTeacher.role,
          assignedSubjects: newTeacher.assignedSubjects,
          assignedClasses: newTeacher.assignedClasses,
        },
      });
    }

    return res.redirect("/admin/login?tab=teacher&success=" + encodeURIComponent(successMsg));
  } catch (error) {
    console.error("Teacher registration error:", error);
    return renderError("Registration failed: " + error.message, 500);
  }
});

// Teacher logout
router.get("/logout", (req, res) => {
  res.clearCookie("token");
  delete req.session.teacher;
  if (req.session.user && req.session.user.role === "teacher") {
    delete req.session.user;
  }
  res.render("teacher/logout", { title: "Logging out..." });
});

// ==========================================
// 2. TEACHER DASHBOARD
// ==========================================

router.get("/", requireTeacherAuth, (req, res) => {
  res.redirect("/teacher/dashboard");
});

router.get("/dashboard", requireTeacherAuth, async (req, res) => {
  try {
    const teacher = req.teacher;
    if (!teacher || teacher.role !== "teacher") {
      if (req.is("json") || (req.accepts("json") && !req.accepts("html"))) {
        return res.status(403).json({ success: false, message: "Access denied. Teacher role required." });
      }
      return res.redirect("/teacher/login");
    }

    const assignedClasses = getEffectiveAssignedClasses(teacher);
    const assignedNormClasses = assignedClasses.map(normalizeClass);

    const allActiveStudents = await Student.find({ isArchived: false }).select("_id classLevel");
    const matchingStudents =
      assignedNormClasses.length > 0
        ? allActiveStudents.filter((s) => assignedNormClasses.includes(normalizeClass(s.classLevel)))
        : allActiveStudents;
    const studentCount = matchingStudents.length;

    // Total results recorded for teacher's assigned classes
    const totalResults =
      assignedNormClasses.length > 0
        ? await Result.countDocuments({ student: { $in: matchingStudents.map((s) => s._id) } })
        : await Result.countDocuments();

    // If client requested JSON (API / Postman)
    if (req.is("json") || (req.accepts("json") && !req.accepts("html"))) {
      return res.status(200).json({
        success: true,
        message: "Teacher dashboard data retrieved successfully",
        data: {
          teacher: {
            _id: teacher._id,
            name: teacher.name,
            email: teacher.email,
            role: teacher.role,
            assignedClasses: teacher.assignedClasses,
            assignedSubjects: teacher.assignedSubjects,
          },
          studentCount,
          totalResults,
        },
      });
    }

    const assignedSubjects = teacher.assignedSubjects || [];
    const formattedSubjects = assignedSubjects.length > 0
      ? assignedSubjects.map(s => typeof s === "string" ? s : `${s.subjectName} (${s.classLevel})`).join(", ")
      : "None assigned yet";

    res.render("teacher/dashboard", {
      title: "Teacher Dashboard",
      path: "/teacher/dashboard",
      teacherName: teacher.name,
      assignedClasses: assignedClasses.join(", ") || "None",
      assignedSubjects,
      subject: formattedSubjects,
      studentCount,
      totalResults,
      myClasses: assignedClasses.join(", ") || "None",
      teacher,
    });
  } catch (error) {
    console.error("Teacher dashboard error:", error);
    if (req.is("json") || (req.accepts("json") && !req.accepts("html"))) {
      return res.status(500).json({ success: false, message: "Failed to load dashboard: " + error.message });
    }
    res.render("error", { message: "Failed to load dashboard: " + error.message });
  }
});

// ==========================================
// 3. STUDENT MANAGEMENT VIEW
// ==========================================

router.get("/students", requireTeacherAuth, async (req, res) => {
  try {
    const teacher = req.teacher;
    const assignedClasses = getEffectiveAssignedClasses(teacher);
    const assignedNormClasses = assignedClasses.map(normalizeClass);

    const allActiveStudents = await Student.find({ isArchived: false }).sort({ classLevel: 1, name: 1 });
    const rawStudents =
      assignedNormClasses.length > 0
        ? allActiveStudents.filter((s) => assignedNormClasses.includes(normalizeClass(s.classLevel)))
        : allActiveStudents;

    const students = rawStudents.map((s) => ({
      _id: s._id,
      id: s._id,
      name: s.name,
      class: s.classLevel,
      classLevel: s.classLevel,
      regNumber: s.regNumber,
      gender: s.gender,
      session: s.session,
    }));

    res.render("teacher/students", {
      title: "Students - Teacher Portal",
      path: "/teacher/students",
      students,
      subjects: teacher.assignedSubjects || [],
      assignedClasses: assignedClasses.join(", ") || "All Classes",
    });
  } catch (error) {
    console.error("Teacher students view error:", error);
    res.render("error", { message: "Failed to load students: " + error.message });
  }
});

// ==========================================
// 4. SCORE UPLOAD VIEW & MANUAL ENTRY
// ==========================================

router.get("/upload", requireTeacherAuth, async (req, res) => {
  try {
    const teacher = req.teacher;
    const assignedClasses = getEffectiveAssignedClasses(teacher);
    const assignedNormClasses = assignedClasses.map(normalizeClass);

    const settings = await Settings.findOne();
    const currentSession = settings?.session || "2024/2025";

    // Filter results to active students in teacher's assigned classes (normalized)
    const allActiveStudents = await Student.find({ isArchived: false }).select("_id classLevel");
    const matchingStudentIds =
      assignedNormClasses.length > 0
        ? allActiveStudents
            .filter((s) => assignedNormClasses.includes(normalizeClass(s.classLevel)))
            .map((s) => s._id)
        : allActiveStudents.map((s) => s._id);

    const recentResults = await Result.find({ student: { $in: matchingStudentIds } })
      .populate("student")
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(20);

    const uploadedResults = [];
    for (const r of recentResults) {
      if (r.student && r.subjects && r.subjects.length > 0) {
        for (const s of r.subjects) {
          // Include only subjects the teacher is assigned to (if assignedSubjects are configured)
          if (!isTeacherAssignedToSubject(teacher, s.name, r.student.classLevel)) {
            continue;
          }
          uploadedResults.push({
            resultId: r._id.toString(),
            studentId: r.student._id.toString(),
            regNumber: r.student.regNumber || "",
            studentName: r.student.name,
            studentIdentifier: r.student.regNumber || r.student.name,
            class: r.student.classLevel,
            term: r.term,
            session: r.session,
            subject: s.name,
            ca1: s.ca1 || 0,
            ca2: s.ca2 || 0,
            ca: (s.ca1 || 0) + (s.ca2 || 0),
            exam: s.exam || 0,
            total: s.total || 0,
            grade: s.grade || "N/A",
            teacherRemark: r.teacherRemark || "",
          });
        }
      }
    }

    // Optional pre-fill for Edit Mode when navigated from /teacher/review
    let editRecord = null;
    const { editResultId, subject: editSubjectQuery } = req.query;
    if (editResultId && editResultId.match(/^[0-9a-fA-F]{24}$/)) {
      const targetResult = await Result.findById(editResultId).populate("student");
      if (targetResult && targetResult.student && targetResult.subjects?.length > 0) {
        let targetSub = null;
        if (editSubjectQuery) {
          const targetNorm = normalizeSubject(editSubjectQuery);
          targetSub = targetResult.subjects.find((s) => normalizeSubject(s.name) === targetNorm);
        }
        if (!targetSub) {
          targetSub =
            targetResult.subjects.find((s) =>
              isTeacherAssignedToSubject(teacher, s.name, targetResult.student.classLevel)
            ) || targetResult.subjects[0];
        }
        if (targetSub) {
          editRecord = {
            resultId: targetResult._id.toString(),
            classLevel: targetResult.student.classLevel,
            term: targetResult.term,
            session: targetResult.session,
            studentIdentifier: targetResult.student.regNumber || targetResult.student.name,
            studentName: targetResult.student.name,
            subject: targetSub.name,
            ca1: targetSub.ca1 || 0,
            ca2: targetSub.ca2 || 0,
            exam: targetSub.exam || 0,
            teacherRemark: targetResult.teacherRemark || "",
          };
        }
      }
    }

    res.render("teacher/upload", {
      title: "Upload Results - Teacher Portal",
      path: "/teacher/upload",
      assignedClassesList: assignedClasses,
      assignedSubjectsList: teacher.assignedSubjects || [],
      uploadedResults: uploadedResults.slice(0, 15),
      currentSession,
      queryStudentId: req.query.studentId || "",
      editRecord,
      error: req.query.error || null,
      success: req.query.success || null,
    });
  } catch (error) {
    console.error("Teacher upload view error:", error);
    res.render("error", { message: "Failed to load upload page: " + error.message });
  }
});

// Process manual score upload (handles both new entries and edits)
router.post("/upload/manual", requireTeacherAuth, async (req, res) => {
  try {
    const teacher = req.teacher;
    const {
      class: classLevel,
      term,
      session,
      studentIdentifier,
      subject,
      ca1,
      ca2,
      exam,
      teacherRemark,
      editResultId,
      originalSubject,
    } = req.body;

    if (!studentIdentifier || !term || !session || !subject) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent("Please fill all required score fields.")}`);
    }

    // Locate student by ObjectId, regNumber, or exact name fallback
    let student = await findStudentByIdOrReg(studentIdentifier);
    if (!student) {
      const trimmedName = studentIdentifier.trim();
      const nameCandidates = await Student.find({
        name: new RegExp(`^${trimmedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
        isArchived: false,
      });
      if (nameCandidates.length === 1) {
        student = nameCandidates[0];
      } else if (nameCandidates.length > 1 && classLevel) {
        student =
          nameCandidates.find((s) => normalizeClass(s.classLevel) === normalizeClass(classLevel)) ||
          nameCandidates[0];
      }
    }

    if (!student) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent(`Student "${studentIdentifier}" not found.`)}`);
    }

    // Teacher class & subject authorization check (normalized)
    const effectiveNormClasses = getEffectiveAssignedClasses(teacher).map(normalizeClass);
    const studentClassNorm = normalizeClass(student.classLevel);
    if (effectiveNormClasses.length > 0 && !effectiveNormClasses.includes(studentClassNorm)) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent(`You are not authorized for class ${student.classLevel}.`)}`);
    }

    if (teacher.assignedSubjects && teacher.assignedSubjects.length > 0) {
      if (!isTeacherAssignedToSubject(teacher, subject, student.classLevel)) {
        return res.redirect(
          `/teacher/upload?error=${encodeURIComponent("Unauthorized: You are not assigned to record scores for this subject and class.")}`
        );
      }
    }

    // Validate CA1 (0-20), CA2 (0-20), CA1+CA2 <= 40, Exam (0-70), Total <= 100
    const ca1Val = Number(ca1 ?? 0);
    const ca2Val = Number(ca2 ?? 0);
    const examVal = Number(exam ?? 0);

    if (isNaN(ca1Val) || ca1Val < 0 || ca1Val > 20) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent("CA 1 score must be between 0 and 20.")}`);
    }
    if (isNaN(ca2Val) || ca2Val < 0 || ca2Val > 20) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent("CA 2 score must be between 0 and 20.")}`);
    }
    if (ca1Val + ca2Val > 40) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent("Total CA (CA 1 + CA 2) cannot exceed 40.")}`);
    }
    if (isNaN(examVal) || examVal < 0 || examVal > 70) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent("Exam score must be between 0 and 70.")}`);
    }

    const subjectTotal = ca1Val + ca2Val + examVal;
    if (subjectTotal > 100) {
      return res.redirect(`/teacher/upload?error=${encodeURIComponent("Total score cannot exceed 100.")}`);
    }

    const { grade, remark } = computeGradeAndRemark(subjectTotal);

    const subjectEntry = {
      name: subject.trim(),
      ca1: ca1Val,
      ca2: ca2Val,
      exam: examVal,
      total: subjectTotal,
      grade,
      remark,
    };

    // Find existing result document by editResultId (if same student/term/session) or student+term+session
    let result = null;
    if (editResultId && editResultId.match(/^[0-9a-fA-F]{24}$/)) {
      const candidate = await Result.findById(editResultId);
      if (
        candidate &&
        candidate.student.toString() === student._id.toString() &&
        candidate.term.trim().toLowerCase() === term.trim().toLowerCase() &&
        candidate.session.trim().toLowerCase() === session.trim().toLowerCase()
      ) {
        result = candidate;
      }
    }

    if (!result) {
      result = await Result.findOne({
        student: student._id,
        term: term.trim(),
        session: session.trim(),
      });
    }

    if (result) {
      const targetSubjNorm = normalizeSubject(subject);
      const origSubjNorm = originalSubject ? normalizeSubject(originalSubject) : null;

      const existingNewIdx = result.subjects.findIndex((s) => normalizeSubject(s.name) === targetSubjNorm);
      const existingOrigIdx = origSubjNorm
        ? result.subjects.findIndex((s) => normalizeSubject(s.name) === origSubjNorm)
        : -1;

      if (existingOrigIdx >= 0 && existingNewIdx >= 0 && existingOrigIdx !== existingNewIdx) {
        result.subjects[existingNewIdx] = subjectEntry;
        result.subjects.splice(existingOrigIdx, 1);
      } else if (existingOrigIdx >= 0) {
        result.subjects[existingOrigIdx] = subjectEntry;
      } else if (existingNewIdx >= 0) {
        result.subjects[existingNewIdx] = subjectEntry;
      } else {
        result.subjects.push(subjectEntry);
      }

      if (editResultId) {
        result.teacherRemark = teacherRemark !== undefined ? teacherRemark.trim() : result.teacherRemark;
      } else if (teacherRemark) {
        result.teacherRemark = teacherRemark.trim();
      }
    } else {
      result = new Result({
        student: student._id,
        term: term.trim(),
        session: session.trim(),
        subjects: [subjectEntry],
        teacherRemark: teacherRemark ? teacherRemark.trim() : "",
      });
    }

    // Recalculate summary metrics
    const totalScore = result.subjects.reduce((sum, s) => sum + (s.total || 0), 0);
    const average = totalScore / result.subjects.length;
    result.totalScore = totalScore;
    result.average = Number(average.toFixed(2));
    result.gpa = Number(computeGPA(average));
    result.resultStatus = average >= 40 ? "Pass" : "Fail";

    await result.save();

    const actionVerb = editResultId ? "updated" : "saved";
    return res.redirect(
      `/teacher/upload?success=${encodeURIComponent(`Scores ${actionVerb} successfully for ${student.name} (${subject.trim()}: ${subjectTotal}).`)}`
    );
  } catch (error) {
    console.error("Teacher upload error:", error);
    return res.redirect(`/teacher/upload?error=${encodeURIComponent(error.message || "Failed to save score.")}`);
  }
});

// ==========================================
// 5. REVIEW / VIEW RESULTS
// ==========================================

router.get("/review", requireTeacherAuth, async (req, res) => {
  try {
    const teacher = req.teacher;
    const { class: filterClass, term: filterTerm } = req.query;
    const assignedClasses = getEffectiveAssignedClasses(teacher);
    const assignedNormClasses = assignedClasses.map(normalizeClass);

    // Fetch all active students and normalize class comparisons ("SSS2" === "SSS 2")
    const allActiveStudents = await Student.find({ isArchived: false }).select("_id classLevel");

    let matchingStudents = [];
    if (filterClass && filterClass !== "all") {
      const targetNorm = normalizeClass(filterClass);
      const isAllowedClass = assignedNormClasses.length === 0 || assignedNormClasses.includes(targetNorm);
      if (isAllowedClass) {
        matchingStudents = allActiveStudents.filter((s) => normalizeClass(s.classLevel) === targetNorm);
      }
    } else if (assignedNormClasses.length > 0) {
      matchingStudents = allActiveStudents.filter((s) =>
        assignedNormClasses.includes(normalizeClass(s.classLevel))
      );
    } else {
      matchingStudents = allActiveStudents;
    }

    const studentIds = matchingStudents.map((s) => s._id);

    const resultQuery = { student: { $in: studentIds } };
    if (filterTerm && filterTerm !== "all") {
      resultQuery.term = new RegExp(`^${filterTerm.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
    }

    const rawResults = await Result.find(resultQuery)
      .populate("student")
      .sort({ updatedAt: -1, createdAt: -1 });

    // Attach teacher's editable subject name to each result row
    const results = rawResults.map((r) => {
      const obj = r.toObject();
      const studentClass = obj.student ? obj.student.classLevel : "";
      const editableSub =
        (obj.subjects || []).find((s) => isTeacherAssignedToSubject(teacher, s.name, studentClass)) ||
        (obj.subjects && obj.subjects[0]) ||
        null;
      obj.editableSubject = editableSub ? editableSub.name : "";
      return obj;
    });

    res.render("teacher/review", {
      title: "View Results - Teacher Portal",
      path: "/teacher/review",
      results,
      assignedClassesList: assignedClasses,
      selectedClass: filterClass || "all",
      selectedClassNorm: normalizeClass(filterClass || "all"),
      selectedTerm: filterTerm || "all",
    });
  } catch (error) {
    console.error("Teacher review error:", error);
    res.render("error", { message: "Failed to load results: " + error.message });
  }
});

// ==========================================
// 6. SETTINGS VIEW & PASSWORD UPDATE
// ==========================================

router.get("/settings", requireTeacherAuth, (req, res) => {
  res.render("teacher/settings", {
    title: "Settings - Teacher Portal",
    path: "/teacher/settings",
    teacher: req.teacher,
    error: req.query.error || null,
    success: req.query.success || null,
  });
});

router.post("/settings/password", requireTeacherAuth, async (req, res) => {
  try {
    const { oldPassword, newPassword, confirmPassword } = req.body;

    if (!oldPassword || !newPassword || !confirmPassword) {
      return res.redirect(`/teacher/settings?error=${encodeURIComponent("All password fields are required.")}`);
    }

    if (newPassword !== confirmPassword) {
      return res.redirect(`/teacher/settings?error=${encodeURIComponent("New passwords do not match.")}`);
    }

    if (newPassword.length < 6) {
      return res.redirect(`/teacher/settings?error=${encodeURIComponent("New password must be at least 6 characters.")}`);
    }

    const teacher = await User.findById(req.teacher._id).select("+password");
    const isMatch = await teacher.comparePassword(oldPassword);
    if (!isMatch) {
      return res.redirect(`/teacher/settings?error=${encodeURIComponent("Current password is incorrect.")}`);
    }

    teacher.password = newPassword;
    await teacher.save();

    return res.redirect(`/teacher/settings?success=${encodeURIComponent("Password updated successfully.")}`);
  } catch (error) {
    console.error("Teacher password change error:", error);
    return res.redirect(`/teacher/settings?error=${encodeURIComponent(error.message || "Failed to update password.")}`);
  }
});

export default router;
