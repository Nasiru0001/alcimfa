import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import path from "path";
import { fileURLToPath } from "url";
import session from "express-session";
import MongoStore from "connect-mongo";

// Import API routes
import authRoutes from "./routes/authRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import studentRoutes from "./routes/studentRoutes.js";
import resultRoutes from "./routes/resultRoutes.js";
import userRoutes from "./routes/userRoutes.js";

// Import VIEW route
import adminViewRoutes from "./routes/adminViewRoutes.js";
import userViewRoutes from "./routes/userViewRoutes.js";
import teacherViewRoutes from "./routes/teacherViewRoutes.js";
import connectDB from "./config/db.js";
import { loginUser } from "./controllers/userController.js";
import { redirectIfLoggedIn } from "./middleware/renderMiddleware.js";

dotenv.config();

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(cors({ origin: true, credentials: true }));
app.use(morgan("dev"));

// MongoDB URI
const uri = process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/myDatabase';

// Session middleware with MongoDB store
app.use(session({
  secret: process.env.SESSION_SECRET || 'your-secret-key',
  resave: false,
  saveUninitialized: false,
  store: MongoStore.create({ mongoUrl: uri }),
  cookie: { maxAge: 24 * 60 * 60 * 1000 } // 24 hours
}));

// Make session data available to all views
app.use((req, res, next) => {
  res.locals.user = req.session?.user || null;
  res.locals.admin = req.session?.admin || null;
  res.locals.teacher = req.session?.teacher || (req.session?.user && req.session.user.role === 'teacher' ? req.session.user : null);
  next();
});

// Set EJS as view engine
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// Serve static files
app.use(express.static(path.join(__dirname, "public")));

// API Routes
app.use("/api/auth", authRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/users", userRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/results", resultRoutes);
app.use("/api/scores", resultRoutes);

// VIEW Routes
app.use("/admin", adminViewRoutes);
app.use("/user", userViewRoutes);
app.use("/teacher", teacherViewRoutes);

// Direct navigation shortcuts & login handling
app.post("/login", loginUser);
app.get("/login", redirectIfLoggedIn, (req, res) => {
  res.render("user/login", { 
    error: req.query.error || null, 
    success: req.query.success || null, 
    title: "User Login" 
  });
});
app.get("/teacher", (req, res) => res.redirect("/teacher/dashboard"));
app.get("/dashboard", (req, res) => {
  if (req.cookies?.token) {
    try {
      const decoded = jwt.verify(req.cookies.token, process.env.JWT_SECRET);
      if (decoded.role === "admin") return res.redirect("/admin/dashboard");
      if (decoded.role === "teacher") return res.redirect("/teacher/dashboard");
      return res.redirect("/user/dashboard");
    } catch (e) {}
  }
  if (req.session?.admin) return res.redirect("/admin/dashboard");
  if (req.session?.teacher || req.session?.user?.role === "teacher") return res.redirect("/teacher/dashboard");
  if (req.session?.user) return res.redirect("/user/dashboard");
  res.redirect("/login");
});
app.get("/adminlogin", (req, res) => res.redirect("/admin/login"));

// Root routes (public pages)
app.get("/", (req, res) => {
  res.render("public/index", { title: "Home" });
});

app.get("/about", (req, res) => {
  res.render("public/about", { title: "About" });
});

app.get("/check-result", (req, res) => {
  res.render("public/check-result", { title: "Check result" });
});

app.get("/contact", (req, res) => {
  res.render("public/contact", { title: "Contact" });
});

// Connect to MongoDB

await connectDB();

// 404 handler
app.use((req, res) => {
  if (req.originalUrl && req.originalUrl.startsWith("/api")) {
    return res.status(404).json({ success: false, message: "API endpoint not found" });
  }
  res.status(404).render('error', { 
    message: "Page not found",
    error: { status: 404 }
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error("Server Error:", err.stack || err.message);
  if (res.headersSent) {
    return next(err);
  }
  if (req.originalUrl && req.originalUrl.startsWith("/api")) {
    const status = err.status || err.statusCode || 500;
    return res.status(status).json({ 
      success: false, 
      message: err.message || "Internal server error",
      error: process.env.NODE_ENV === 'development' ? err : {}
    });
  }
  res.status(500).render('error', { 
    message: "Something went wrong!",
    error: process.env.NODE_ENV === 'development' ? err : {}
  });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
