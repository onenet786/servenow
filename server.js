const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const mysql = require("mysql2/promise");
const path = require("path");
const rateLimit = require("express-rate-limit");
const morgan = require("morgan");
const compression = require("compression");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

// Load environment variables from .env and allow the .env values to override existing env vars
const dotenvResult = dotenv.config({ override: false });
console.log("Server starting... Environment variables loaded.");
if (dotenvResult.parsed) {
  console.log(
    `Loaded ${
      Object.keys(dotenvResult.parsed).length
    } variables from .env.`
  );
}

function getPortFromArgs(argv) {
  const equalsStyle = argv.find((arg) => arg.startsWith("--port="));
  if (equalsStyle) {
    return equalsStyle.split("=")[1];
  }

  const portFlagIndex = argv.findIndex((arg) => arg === "--port");
  if (portFlagIndex !== -1) {
    const nextArg = argv[portFlagIndex + 1];
    if (nextArg && !nextArg.startsWith("--")) {
      return nextArg;
    }
  }

  return undefined;
}

// Force the PORT value to the one declared in .env (or fallback to 3002), unless already set
const forcedPortFromArg = getPortFromArgs(process.argv);
const forcedPort =
  forcedPortFromArg ||
  process.env.PORT ||
  (dotenvResult.parsed && dotenvResult.parsed.PORT
    ? dotenvResult.parsed.PORT
    : "3002");
process.env.PORT = forcedPort;
console.log(`Force-set process.env.PORT => ${process.env.PORT}`);

function validateEnvironment() {
  const required = ["JWT_SECRET", "DB_HOST", "DB_USER", "DB_NAME"];
  if (process.env.NODE_ENV === "production") required.push("DB_PASSWORD", "ALLOWED_ORIGINS");
  const missing = required.filter((name) => !String(process.env[name] || "").trim());
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  if (String(process.env.JWT_SECRET).length < 32) throw new Error("JWT_SECRET must contain at least 32 characters");
  // Refuse publicly known secrets: the .env.example placeholder, and secrets
  // that were committed to git history (stored here only as SHA-256 hashes).
  const jwtSecret = String(process.env.JWT_SECRET);
  const leakedSecretHashes = new Set([
    "faafe2ca0338ca0124840081d7b3af3be06077ba90a34ebf9f741d14e4a39e3b",
  ]);
  const jwtSecretHash = require("crypto").createHash("sha256").update(jwtSecret).digest("hex");
  if (/change_in_production|your_secret|example|placeholder/i.test(jwtSecret) || leakedSecretHashes.has(jwtSecretHash)) {
    throw new Error("JWT_SECRET is a known/leaked value. Generate a new one, e.g. node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\"");
  }
  if (process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_WEBHOOK_SECRET) {
    throw new Error("STRIPE_WEBHOOK_SECRET is required when Stripe is enabled");
  }
}
validateEnvironment();

// Import routes
const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/users");
const storeRoutes = require("./routes/stores");
const productRoutes = require("./routes/products");
const orderRoutes = require("./routes/orders");
const categoryRoutes = require("./routes/categories");
const riderRoutes = require("./routes/riders");
const adminRoutes = require("./routes/admin");
const unitRoutes = require("./routes/units");
const sizeRoutes = require("./routes/sizes");
const paymentRoutes = require("./routes/payments");
const walletRoutes = require("./routes/wallets");
const financialRoutes = require("./routes/financial");
const hrRoutes = require("./routes/hr");
const marginRoutes = require("./routes/margin");
const permissionRoutes = require("./routes/permissions");
const aiagentRoutes = require("./routes/aiagent");
const branchRoutes = require("./routes/branches");
const { branchGuard } = require("./middleware/branchGuard");
const { getAccountStatus } = require("./middleware/auth");
const { staffScope, toBranchId, STAFF_TYPES } = require("./utils/branches");
const { logError } = require("./utils/debugLogger");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
// Enable reverse proxy support (aaPanel / Nginx / Cloudflare) to read real client IP from X-Forwarded-For
app.set("trust proxy", 1);

const server = http.createServer(app);

// Optimize TCP connection reuse for mobile apps and web browsers (eliminates TLS renegotiation lag)
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
const allowedOrigins = String(process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const isAllowedOrigin = (origin) => {
  if (!origin) return true; // Same-origin or non-browser client (mobile apps, curl)
  const norm = origin.trim().replace(/\/+$/, "");
  if (allowedOrigins.includes(norm)) return true;
  if (process.env.NODE_ENV !== "production" && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(norm)) {
    return true;
  }
  // Automatically trust servenow.pk and its subdomains
  try {
    const parsed = new URL(norm);
    if (parsed.hostname === "servenow.pk" || parsed.hostname.endsWith(".servenow.pk")) {
      return true;
    }
  } catch (_) {}
  return false;
};
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
    methods: ["GET", "POST"],
    credentials: true,
  },
  transports: ["websocket", "polling"],
  pingInterval: 60000,
  pingTimeout: 30000,
  maxHttpBufferSize: 1e6,
});

io.use((socket, next) => {
  const authHeader = socket.handshake.headers.authorization || "";
  // Query-string tokens are rejected (as for HTTP routes) because URLs leak into logs.
  const authToken = socket.handshake.auth?.token || socket.handshake.auth?.accessToken || "";
  const xAccessToken = socket.handshake.headers?.["x-access-token"] || "";

  let rawToken = authToken || (authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader) || xAccessToken;

  if (typeof rawToken === "string") {
    rawToken = rawToken.trim();
    if (rawToken.startsWith("Bearer ")) {
      rawToken = rawToken.slice(7).trim();
    }
  }

  if (!rawToken) return next(new Error("Authentication required"));
  try {
    socket.user = jwt.verify(rawToken, process.env.JWT_SECRET);
  } catch (_) {
    return next(new Error("Invalid or expired token"));
  }
  // Staff: which room they join depends on their branch, read from the database (not the token).
  if (!STAFF_TYPES.has(socket.user.user_type)) return next();
  getAccountStatus(pool, socket.user)
    .then((status) => {
      if (!status.ok) return next(new Error("Account is inactive"));
      socket.user.branch_id = toBranchId(status.branch_id);
      return next();
    })
    .catch(() => next(new Error("Authentication service unavailable")));
});

// Export io for use in other files
module.exports = { io };

const fs = require("fs");
const debugLog = (msg) => {
  if (process.env.NODE_ENV === "production") return;
  const logMsg = `[${new Date().toISOString()}] ${msg}\n`;
  if (process.env.NODE_ENV !== "production") fs.appendFile(path.join(__dirname, "socket_debug.log"), logMsg, (err) => {
    if (err) console.error("Failed to write socket debug log:", err.message);
  });
};

io.on("connection", (socket) => {
  debugLog(`New client connected: ${socket.id}`);
  console.log(`[Socket.IO] New connection: ${socket.id}`);
  
  socket.on("identify_user", () => {
    const userId = String(socket.user.id);
    const userType = String(socket.user.user_type);
    if (userId && userType) {
      
      const userRoom = `user_${userId}`;
      const typeRoom = `${userType}_${userId}`;
      
      // Riders live in a separate table, so their numeric id can collide with a
      // users-table id. They only join their typed room (rider_<id>).
      if (userType !== 'rider') {
        socket.join(userRoom);
      }
      socket.join(typeRoom);
      
      if (userType === 'admin' || userType === 'standard_user') {
        // Head office hears every branch; a branch account only its own.
        const scope = staffScope(socket.user);
        const staffRoom = scope === null ? 'admins' : `admins_b${scope}`;
        socket.join(staffRoom);
        console.log(`[Socket.IO] Admin/Manager ${socket.id} joined "${staffRoom}" room`);
      }
      
      debugLog(`Client ${socket.id} joined rooms: ${userRoom}, ${typeRoom}`);
      
      const allSockets = io.engine.clientsCount || 0;
      console.log(`[Socket.IO] Total connected clients: ${allSockets}`);
    } else {
      socket.disconnect(true);
    }
  });
  
  socket.on("disconnect", () => {
    debugLog(`Client disconnected: ${socket.id}`);
    console.log(`[Socket.IO] Client disconnected: ${socket.id}`);
  });
  
  socket.on("error", (error) => {
    console.error(`[Socket.IO] Error from ${socket.id}:`, error);
  });
});

// Heartbeat for debugging (only in development)
const heartbeatInterval = process.env.NODE_ENV === "production" ? 120000 : 60000;
setInterval(() => {
  if (io) {
    io.emit('heartbeat', { time: new Date() });
    if (process.env.NODE_ENV !== "production") {
      debugLog(`Heartbeat emitted. Clients connected: ${io.engine.clientsCount}`);
    }
  }
}, heartbeatInterval);

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

console.log("Express application created.");

// Middleware
console.log("Setting up middleware...");

// Make io available to routes
app.use((req, res, next) => {
  if (!io) {
    console.error("Socket.io instance (io) is not initialized!");
  }
  req.io = io;
  next();
});

// Compression middleware - gzip responses for better bandwidth usage
app.use(compression({
  level: 6,
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers["x-no-compression"]) return false;
    return compression.filter(req, res);
  }
}));
console.log("Response compression enabled.");

// Request logging (less verbose in production)
if (process.env.NODE_ENV === "production") {
  app.use(morgan("combined", {
    skip: (req, res) => {
      return res.statusCode < 400 && !req.path.startsWith("/api/");
    }
  }));
} else {
  app.use(morgan("dev"));
}
console.log("Morgan request logging configured.");

// Rate limiting - production-safe configuration.
// Limits are per client IP. Mobile networks in Pakistan put many customers behind one
// shared (carrier-NAT) IP, and the app polls order/store status, so the general API
// limit must be generous; login/guest/reset limits stay strict. Messages are JSON so
// the app can show them. Override with RATE_LIMIT_MAX_REQUESTS / AUTH_RATE_LIMIT_MAX_ATTEMPTS.
const isProdEnv = process.env.NODE_ENV === "production";
const envLimit = (name, fallback) => {
  const value = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const limitMessage = (message) => ({ success: false, message });
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: envLimit("RATE_LIMIT_MAX_REQUESTS", isProdEnv ? 6000 : 10000),
  message: limitMessage("Too many requests right now. Please wait a minute and try again."),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Skip rate limiting for health checks and static assets
    return (
      req.path === "/health" ||
      req.path.match(
        /\.(js|css|html|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot)$/
      )
    );
  },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: envLimit("AUTH_RATE_LIMIT_MAX_ATTEMPTS", isProdEnv ? 20 : 50), // failed attempts only
  message: limitMessage("Too many login attempts. Please wait 15 minutes and try again."),
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
});

const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: process.env.NODE_ENV === "production" ? 3 : 30,
  message: limitMessage("Too many password or verification requests. Please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
});

const orderLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute window
  max: process.env.NODE_ENV === "production" ? 20 : 100, // Prevent order spam
  message: limitMessage("Too many order requests. Please wait a minute and try again."),
  standardHeaders: true,
  legacyHeaders: false,
});

// The kiosk asks about a face every second or so while someone stands there, from one office address.
const kioskLimiter = rateLimit({ windowMs: 60 * 1000, max: 240, standardHeaders: true, legacyHeaders: false });
app.use("/api/hr/kiosk/screen", kioskLimiter);
app.use("/api/", (req, res, next) => (req.path.startsWith("/hr/kiosk/screen") ? next() : limiter(req, res, next)));
app.use("/api/auth/login", authLimiter);
app.use("/api/auth/register", authLimiter);
app.use("/api/auth/forgot-password", passwordResetLimiter);
app.use("/api/auth/verify-reset-otp", passwordResetLimiter);
app.use("/api/auth/reset-password", passwordResetLimiter);
app.use("/api/auth/resend-verification", passwordResetLimiter);
app.use("/api/auth/resend-code", passwordResetLimiter);
app.use("/api/users/request-deletion", passwordResetLimiter);

// 6-digit email verification codes: cap guesses per IP (successful checks don't count)
const verifyCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === "production" ? 10 : 100,
  message: limitMessage("Too many verification attempts. Please try again later."),
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use("/api/auth/verify-email", verifyCodeLimiter);

const guestLoginLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: isProdEnv ? 100 : 200,
  message: limitMessage("Too many guest sessions requested. Please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
});
app.use("/api/auth/guest-login", guestLoginLimiter);

// Only order placement is spam-limited; status polling and rider updates use the global limiter
app.post("/api/orders", orderLimiter);
console.log(
  `Rate limiting configured for ${
    process.env.NODE_ENV || "production"
  } environment.`
);

// CORS configuration - restrict in production
const corsOptions = {
  origin: function (origin, callback) {
    if (isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-access-token"],
  credentials: true,
};

app.use(cors(corsOptions));

// The AIAgent chat widget's server (AIAGENT_URL): its script, voice notes and live voice come from there.
const aiagentOrigin = (() => {
  try {
    return process.env.AIAGENT_URL ? new URL(process.env.AIAGENT_URL).origin : "";
  } catch (_) {
    console.error("AIAGENT_URL is not a valid address; the chat assistant stays off.");
    return "";
  }
})();

// Security headers middleware
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://js.stripe.com https://accounts.google.com${aiagentOrigin ? ` ${aiagentOrigin}` : ""}`,
      "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.googleapis.com https://accounts.google.com",
      "font-src 'self' data: https://cdnjs.cloudflare.com https://fonts.gstatic.com",
      "img-src 'self' data: blob: https:",
      "connect-src 'self' ws: wss: https:",
      `media-src 'self' blob: data:${aiagentOrigin ? ` ${aiagentOrigin}` : ""}`,
      "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://accounts.google.com",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "upgrade-insecure-requests",
    ].join("; ")
  );
  res.setHeader(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains"
  );
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    `geolocation=(self), microphone=(${aiagentOrigin ? "self" : ""}), camera=(self)`
  );
  next();
});

app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (process.env.NODE_ENV === "production" && res.statusCode >= 500 && body && typeof body === "object") {
      body = { success: false, message: body.message || "Something went wrong", correlation_id: crypto.randomUUID() };
    }
    return originalJson(body);
  };
  next();
});

// The Stripe webhook and the AIAgent tool endpoint must receive the raw body for signature
// verification, so the JSON parser skips them (their routes apply express.raw).
const jsonParser = express.json({ limit: "10mb" });
app.use((req, res, next) => {
  if (req.path === "/api/payments/webhook/stripe" || req.path === "/integrations/aiagent/tools") return next();
  return jsonParser(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
console.log("Middleware setup complete.");

// Static files - High-performance caching options
console.log("Setting up static file serving...");
const isProd = process.env.NODE_ENV === "production";

// Images & uploads: Cache for 30 days in production with immutable directive
const staticMediaOptions = {
  maxAge: isProd ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000,
  etag: true,
  lastModified: true,
  setHeaders: (res) => {
    if (isProd) {
      res.setHeader("Cache-Control", "public, max-age=2592000, immutable");
    } else {
      res.setHeader("Cache-Control", "public, max-age=86400");
    }
  },
};

// Web scripts & styles: Cache for 7 days in production
const staticAssetOptions = {
  maxAge: isProd ? 7 * 24 * 60 * 60 * 1000 : 0,
  etag: true,
  lastModified: true,
  dotfiles: "deny",
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html")) {
      res.setHeader("Cache-Control", "no-cache");
    } else if (isProd) {
      res.setHeader("Cache-Control", "public, max-age=604800");
    }
  },
};

// Only serve image files from /uploads, so any non-image uploaded before
// signature checks existed (e.g. .html/.svg) can never render on this origin.
// .jfif (a JPEG saved by Windows/phones) and .avif are not in the static MIME
// table, so set their type explicitly: with nosniff, browsers would refuse them.
const UPLOAD_IMAGE_TYPES = { jfif: "image/jpeg", avif: "image/avif" };
app.use("/uploads", (req, res, next) => {
  const match = /\.(jpe?g|jfif|png|gif|webp|avif|bmp)$/i.exec(req.path);
  if (!match) {
    return res.status(404).end();
  }
  const explicitType = UPLOAD_IMAGE_TYPES[match[1].toLowerCase()];
  if (explicitType) res.setHeader("Content-Type", explicitType);
  next();
});
app.use("/uploads", express.static(path.join(__dirname, "uploads"), staticMediaOptions));
app.use("/images", express.static(path.join(__dirname, "images"), staticMediaOptions));
app.use("/next", express.static(path.join(__dirname, "webapp_v2"), staticAssetOptions));
console.log("Static files configured with 30-day client cache for /uploads and /images.");

// Database connection pool
let pool;
async function connectDB() {
  console.log("Attempting to connect to database...");
  try {
    const connectionLimit = isProd ? 25 : 10;
    // TLS to the database: on by default in production for a remote DB server, off for a
    // DB on the same machine (local MySQL/MariaDB usually has no TLS). DB_SSL=true/false overrides.
    const dbIsLocal = ["localhost", "127.0.0.1", "::1"].includes(String(process.env.DB_HOST || "").trim());
    const useDbSsl = process.env.DB_SSL ? process.env.DB_SSL === "true" : isProd && !dbIsLocal;
    const ssl = useDbSsl ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== "false" } : undefined;
    pool = await mysql.createPool({
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      port: process.env.DB_PORT,
      ssl,
      waitForConnections: true,
      connectionLimit: connectionLimit,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      maxIdle: connectionLimit,
      idleTimeout: 60000
    });
    console.log(`Connected to MySQL database pool: ${process.env.DB_NAME}`);
    console.log(`Connection pool size: ${connectionLimit}`);
    await assertBranchSchema(pool);
    // Staff keep the order, product, fuel and approval actions they already had (once, logged).
    if (process.env.NODE_ENV !== "test") {
      await require("./utils/rightsUpgrade").grantSplitRights(pool)
        .catch((err) => console.error("[rights] upgrade failed (will retry on next start):", err.message));
    }
    startLedgerSync(pool);
  } catch (error) {
    console.error("Database connection failed:", error);
    process.exit(1);
  }
}

// Branches need database columns that database/migrations/2026-11-01-branches.sql adds. Refuse
// to start without them (with the reason) instead of failing on every login.
async function assertBranchSchema(dbPool) {
  if (process.env.NODE_ENV === "test") return;
  const [rows] = await dbPool.execute(
    `SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'branch_id' AND TABLE_NAME IN ('users','stores','riders','orders')`
  );
  const have = new Set(rows.map((r) => r.TABLE_NAME));
  const missing = ["users", "stores", "riders", "orders"].filter((t) => !have.has(t));
  if (missing.length) {
    throw new Error(`Branch columns are missing on: ${missing.join(", ")}. Run database/migrations/2026-11-01-branches.sql in phpMyAdmin first.`);
  }
  const [money] = await dbPool.execute(
    `SELECT TABLE_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'branch_id' AND TABLE_NAME IN ('gl_journals','rider_cash_movements','cash_payment_vouchers','payments')`
  );
  if (money.length < 4) {
    throw new Error("Branch columns are missing on the money tables. Run database/migrations/2026-11-01-branches-2-finance.sql in phpMyAdmin first.");
  }
  const [copyColumn] = await dbPool.execute(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stores' AND COLUMN_NAME = 'source_store_id'`
  );
  if (!copyColumn.length) {
    throw new Error("Column stores.source_store_id is missing. Run the latest database/migrations/2026-11-01-branches.sql in phpMyAdmin first.");
  }
  const [sessionColumns] = await dbPool.execute(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'password_changed_at' AND TABLE_NAME IN ('users','riders')`
  );
  if (sessionColumns.length < 2) {
    throw new Error("Column password_changed_at is missing. Run database/migrations/2026-11-01-branches-3-security.sql in phpMyAdmin first.");
  }
  const [voucherColumns] = await dbPool.execute(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'gl_account_code'
        AND TABLE_NAME IN ('cash_payment_vouchers','cash_receipt_vouchers','admin_expenses')`
  );
  if (voucherColumns.length < 3) {
    throw new Error("Column gl_account_code is missing. Run database/migrations/2026-11-02-voucher-accounts.sql in phpMyAdmin.");
  }
  const [[b]] = await dbPool.execute("SELECT COUNT(*) AS n FROM branches WHERE id = 1");
  if (!Number(b.n)) throw new Error("Branch 1 (Kot Addu) is missing from the branches table. Run the branches migration.");
}

// Keep the general ledger current: post new/changed source documents shortly after
// start-up and then every 10 minutes (reports also sync before reading).
function startLedgerSync(dbPool) {
  if (process.env.NODE_ENV === "test" || process.env.LEDGER_SYNC === "off") return;
  const ledger = require("./services/ledger");
  const run = () => ledger.syncLedgerIfStale(dbPool)
    .then((summary) => {
      if (summary && (summary.posted || summary.reversed || summary.unbalanced.length)) {
        console.log(`[ledger] posted ${summary.posted}, reversed ${summary.reversed}, unbalanced ${summary.unbalanced.length}`);
      }
    })
    .catch((err) => console.error("[ledger] sync failed:", err.message));
  setTimeout(run, 15 * 1000).unref();
  setInterval(run, 10 * 60 * 1000).unref();
}

// Make database pool available to routes
app.use((req, res, next) => {
  req.db = pool;
  next();
});

// Request logging middleware (only in development)
if (process.env.NODE_ENV !== "production") {
  app.use((req, res, next) => {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] ${req.method} ${req.path} - ${req.ip}`);
    next();
  });
}

// Routes
console.log("Setting up API routes...");
// Branch accounts only reach areas that are branch-aware; this runs before every route.
app.use(branchGuard);
app.use(aiagentRoutes);
console.log("AIAgent assistant routes mounted (/api/aiagent, /.well-known/aiagent.json, /integrations/aiagent)");
app.use("/api/branches", branchRoutes);
app.use("/api/auth", authRoutes);
console.log("Auth routes mounted at /api/auth");
app.use("/api/users", userRoutes);
console.log("User routes mounted at /api/users");
app.use("/api/stores", storeRoutes);
console.log("Store routes mounted at /api/stores");
app.use("/api/products", productRoutes);
console.log("Product routes mounted at /api/products");
app.use("/api/orders", orderRoutes);
console.log("Order routes mounted at /api/orders");
app.use("/api/categories", categoryRoutes);
console.log("Category routes mounted at /api/categories");
app.use("/api/riders", riderRoutes);
console.log("Rider routes mounted at /api/riders");
app.use("/api/admin", adminRoutes);
console.log("Admin routes mounted at /api/admin");
app.use("/api/units", unitRoutes);
console.log("Unit routes mounted at /api/units");
app.use("/api/sizes", sizeRoutes);
console.log("Size routes mounted at /api/sizes");
app.use("/api/payments", paymentRoutes);
console.log("Payment routes mounted at /api/payments");
app.use("/api/wallet", walletRoutes);
console.log("Wallet routes mounted at /api/wallet");
app.use("/api/financial", financialRoutes);
app.use("/api/margin", marginRoutes);
app.use("/api/hr", hrRoutes);
console.log("Financial routes mounted at /api/financial");
app.use("/api/permissions", permissionRoutes);
console.log("Permission routes mounted at /api/permissions");
console.log("All API routes configured.");

// Serve login.html for the root path
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "login.html"));
});

// Explicit route for data deletion request page (required for Play Store compliance)
app.get("/data-deletion", (req, res) => {
  res.sendFile(path.join(__dirname, "data-deletion.html"));
});

app.get("/data-deletion.html", (req, res) => {
  res.sendFile(path.join(__dirname, "data-deletion.html"));
});

// Dedicated route for the redesigned web experience.
app.get("/next", (req, res) => {
  res.sendFile(path.join(__dirname, "webapp_v2", "index.html"));
});

app.get("/next/", (req, res) => {
  res.sendFile(path.join(__dirname, "webapp_v2", "index.html"));
});

app.get("/next/login", (req, res) => {
  res.sendFile(path.join(__dirname, "webapp_v2", "login.html"));
});

app.get("/next/register", (req, res) => {
  res.sendFile(path.join(__dirname, "webapp_v2", "register.html"));
});

app.get("/next/forgot-password", (req, res) => {
  res.sendFile(path.join(__dirname, "webapp_v2", "forgot-password.html"));
});

app.get("/next/reset-password", (req, res) => {
  res.sendFile(path.join(__dirname, "webapp_v2", "reset-password.html"));
});

app.get("/next/verify-email", (req, res) => {
  res.sendFile(path.join(__dirname, "webapp_v2", "verify-email.html"));
});

// Serve static files from the root directory for the frontend
console.log("Setting up frontend static file serving...");
app.use("/css", express.static(path.join(__dirname, "css"), staticAssetOptions));
app.use("/js", express.static(path.join(__dirname, "js"), staticAssetOptions));
app.use("/style", express.static(path.join(__dirname, "style"), staticAssetOptions));
const publicHtmlFiles = new Set([
  "index.html", "login.html", "register.html", "forgot-password.html", "reset-password.html", "profile.html",
  "stores.html", "store.html", "products.html", "cart.html", "checkout.html", "orders.html",
  "order-confirmation.html", "wallet.html", "admin.html", "rider.html", "data-deletion.html",
  "assistant.html", "attendance.html", "kiosk.html"
]);
// The attendance kiosk on its own short address: /kiosk#key=... opens straight onto the screen.
app.get("/kiosk", (req, res) => {
  // "/kiosk/" would break the page's relative links, so it moves to "/kiosk" (the #key stays with the browser).
  if (req.path.endsWith("/")) return res.redirect(301, "/kiosk");
  return res.sendFile(path.join(__dirname, "kiosk.html"));
});
// Lets the kiosk be installed as its own full-screen app (Chrome or Edge: Install).
app.get("/kiosk.webmanifest", (req, res) => {
  res.type("application/manifest+json").send(JSON.stringify({
    name: "ServeNow Attendance",
    short_name: "Attendance",
    start_url: "/kiosk",
    scope: "/kiosk",
    display: "fullscreen",
    background_color: "#f3f6f4",
    theme_color: "#15803d",
    icons: [{ src: "/images/kiosk-icon.png", sizes: "192x192", type: "image/png", purpose: "any" }],
  }));
});

app.get("/:page([A-Za-z0-9-]+\\.html)", (req, res, next) => {
  if (!publicHtmlFiles.has(req.params.page)) return next();
  return res.sendFile(path.join(__dirname, req.params.page));
});
console.log("Frontend static files configured.");

// Catch all handler: send back index.html for any non-API routes
console.log("Setting up catch-all handler for frontend routing...");
app.get("*", (req, res) => {
  // Only serve index.html for non-API routes
  if (!req.path.startsWith("/api/")) {
    console.log(`Serving frontend: ${req.path} -> index.html`);
    res.sendFile(path.join(__dirname, "index.html"));
  } else {
    console.log(`[404] API endpoint not found: ${req.method} ${req.path}`);
    res.status(404).json({ message: "API endpoint not found", path: req.path });
  }
});
console.log("Catch-all handler configured.");

// Error handling middleware
console.log("Setting up error handling middleware...");
app.use((err, req, res, next) => {
  console.error(`[${new Date().toISOString()}] Error:`, err.stack);
  logError(`Global Handler (${req.method} ${req.path})`, err);
  res.status(500).json({
    success: false,
    message: "Something went wrong!",
    correlation_id: crypto.randomUUID(),
  });
});
console.log("Error handling middleware configured.");

// Start server
const PORT = forcedPortFromArg || process.env.PORT || 3002;
console.log(`Configured PORT: ${PORT}`);

async function startServer() {
  console.log("Starting server initialization...");
  await connectDB();

  // Create login_logs table if not exists
  try {
    await pool.query(`
            CREATE TABLE IF NOT EXISTS login_logs (
                id INT PRIMARY KEY AUTO_INCREMENT,
                user_id INT NOT NULL,
                user_type VARCHAR(20) NOT NULL,
                login_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                ip_address VARCHAR(45)
            )
        `);
    console.log("Verified login_logs table exists");
  } catch (err) {
    console.error("Error creating login_logs table:", err);
  }

  // Create refresh_tokens table if not exists
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id INT PRIMARY KEY AUTO_INCREMENT,
        user_id INT NOT NULL,
        user_type VARCHAR(32) NOT NULL,
        token_hash CHAR(64) NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        revoked_at TIMESTAMP NULL,
        replaced_by_hash CHAR(64) NULL,
        device_id VARCHAR(128) DEFAULT NULL,
        INDEX idx_refresh_token_hash (token_hash),
        INDEX idx_refresh_user (user_id, user_type),
        INDEX idx_refresh_expires (expires_at)
      )
    `);
    console.log("Verified refresh_tokens table exists");
  } catch (err) {
    console.error("Error creating refresh_tokens table:", err && err.message ? err.message : err);
  }

  try {
    const [cols] = await pool.execute(
      "SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1",
      [process.env.DB_NAME, "products", "cost_price"]
    );
    if (!cols || cols.length === 0) {
      await pool.execute(
        "ALTER TABLE products ADD COLUMN cost_price DECIMAL(10, 2) NULL"
      );
      console.log("Added products.cost_price column");
    }
  } catch (err) {
    console.error(
      "Error ensuring products.cost_price column:",
      err && err.message ? err.message : err
    );
  }

  // Create performance indexes
  const indexesToCreate = [
    { table: 'products', index: 'idx_products_is_available', columns: 'is_available' },
    { table: 'products', index: 'idx_products_store_is_available', columns: 'store_id, is_available' },
    { table: 'order_items', index: 'idx_order_items_product_id', columns: 'product_id' },
    { table: 'order_items', index: 'idx_order_items_store_id', columns: 'store_id' },
    { table: 'riders', index: 'idx_riders_is_active', columns: 'is_active' },
    { table: 'riders', index: 'idx_riders_is_available', columns: 'is_available' },
    { table: 'stores', index: 'idx_stores_is_active', columns: 'is_active' }
  ];

  for (const idx of indexesToCreate) {
    try {
      const [indexes] = await pool.execute(
        "SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1",
        [process.env.DB_NAME, idx.table, idx.index]
      );
      if (!indexes || indexes.length === 0) {
        await pool.execute(
          `CREATE INDEX ${idx.index} ON ${idx.table}(${idx.columns})`
        );
        console.log(`Created index: ${idx.index}`);
      }
    } catch (err) {
      console.error(
        `Error ensuring index ${idx.index}:`,
        err && err.message ? err.message : err
      );
    }
  }

  // Rights split into one right per sub-menu: whoever held the old one keeps their screens.
  try {
    await require("./utils/rightsMigration").applyRightSplits(pool);
  } catch (err) {
    console.error("Error applying user right splits:", err && err.message ? err.message : err);
  }

  console.log("Database connected. Starting HTTP server...");
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV}`);
    console.log(`Server accessible at: http://0.0.0.0:${PORT}`);
    console.log("Server startup complete. Ready to accept connections.");
  });
}

console.log("Initiating server startup...");
startServer().catch((error) => {
  console.error("Server startup failed:", error);
  process.exit(1);
});
