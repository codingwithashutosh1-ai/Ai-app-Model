const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");
require("dotenv").config();

const { generateNotes } = require("./src/notesEngine");
const { generateQA } = require("./src/qaEngine");

const app = express();
app.use(helmet());
app.use(cors({ origin: true }));
app.use(express.json({ limit: "2mb" }));
app.use(morgan("dev"));

const uploadsDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadsDir, { recursive: true });

const pythonPath = process.env.PYTHON_PATH || "python";
const ffmpegPath = process.env.FFMPEG_PATH || "ffmpeg";
const ytdlpPath = process.env.YTDLP_PATH || "yt-dlp";
const jwtSecret = process.env.JWT_SECRET || "change_me_in_env";
const jwtExpiry = process.env.JWT_EXPIRY || "7d";
const frontendUrl = process.env.FRONTEND_URL || "http://localhost:5173";

function deriveFfprobePath() {
  if (!ffmpegPath) return "ffprobe";
  const p = ffmpegPath.trim();
  if (p.toLowerCase().endsWith("ffmpeg.exe")) return p.slice(0, -"ffmpeg.exe".length) + "ffprobe.exe";
  if (p.toLowerCase().endsWith("ffmpeg")) return p.slice(0, -"ffmpeg".length) + "ffprobe";
  // If FFMPEG_PATH is a directory or wrapper, fallback.
  return "ffprobe";
}

const ffprobePath = deriveFfprobePath();

// In-memory job store (production: replace with Redis / DB)
const jobs = new Map();
const users = new Map(); // email -> { id, email, passwordHash, name, createdAt }
const otpStore = new Map(); // email -> { code, expiresAt, attempts }
const magicStore = new Map(); // token -> { email, expiresAt }

let smtpTransport = null;
if (process.env.SMTP_HOST && process.env.SMTP_PORT && process.env.SMTP_USER && process.env.SMTP_PASS) {
  smtpTransport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: String(process.env.SMTP_SECURE || "false") === "true",
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

function makeJob(id) {
  jobs.set(id, {
    id,
    status: "queued",
    progress: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    result: null,
    error: null,
  });
}

function updateJob(id, patch) {
  const j = jobs.get(id);
  if (!j) return;
  Object.assign(j, patch);
  j.updatedAt = Date.now();
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function signJwt(user) {
  return jwt.sign({ sub: user.id, email: user.email, name: user.name || "" }, jwtSecret, { expiresIn: jwtExpiry });
}

async function sendAuthEmail({ to, subject, html, text }) {
  if (!smtpTransport) {
    // eslint-disable-next-line no-console
    console.log(`[AUTH EMAIL FALLBACK] to=${to}\nsubject=${subject}\n${text || html}`);
    return;
  }
  await smtpTransport.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    html,
    text,
  });
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Authentication required." });
  try {
    const payload = jwt.verify(token, jwtSecret);
    req.auth = payload;
    return next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token." });
  }
}

const storage = multer.diskStorage({
  destination: function (_req, _file, cb) {
    cb(null, uploadsDir);
  },
  filename: function (_req, file, cb) {
    const ext = path.extname(file.originalname || "") || "";
    cb(null, `${uuidv4()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 1024 * 1024 * 1024 }, // 1GB
});

function isAudioOrVideo(mimetype) {
  if (!mimetype) return false;
  return mimetype.startsWith("audio/") || mimetype.startsWith("video/");
}

function runCommand(cmd, args, { logPrefix, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";

    const killTimer = timeoutMs
      ? setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new Error(`${logPrefix || "command"} timed out`));
        }, timeoutMs)
      : null;

    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });

    child.on("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      if (code === 0) resolve({ stdout, stderr, code });
      else reject(new Error(`${logPrefix || cmd} failed with code ${code}: ${stderr.slice(-500)}`));
    });
  });
}

async function ffprobeDurationSeconds(filePath) {
  const { stdout } = await runCommand(
    ffprobePath,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    { logPrefix: "ffprobe", timeoutMs: 30000 }
  );
  const seconds = Number(stdout.trim());
  return Number.isFinite(seconds) ? seconds : 0;
}

async function transcodeToWav({ inputPathOrUrl, wavPath }) {
  // 16kHz mono PCM wav: fast + compatible with Whisper.
  const args = [
    "-y",
    "-i",
    inputPathOrUrl,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-f",
    "wav",
    wavPath,
  ];
  await runCommand(ffmpegPath, args, { logPrefix: "ffmpeg transcode", timeoutMs: 1000 * 60 * 60 });
}

async function downloadYouTubeAudio({ youtubeUrl, outputTemplate }) {
  // Download best available audio stream to local file.
  await runCommand(
    ytdlpPath,
    ["--no-playlist", "-f", "bestaudio", "-o", outputTemplate, youtubeUrl],
    { logPrefix: "yt-dlp download", timeoutMs: 1000 * 60 * 60 }
  );
}

function findDownloadedMediaFile(jobDir, basenamePrefix) {
  const files = fs.readdirSync(jobDir);
  const candidates = files
    .filter((f) => f.startsWith(basenamePrefix) && !f.endsWith(".wav"))
    .map((f) => path.join(jobDir, f));
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const sa = fs.statSync(a).size;
    const sb = fs.statSync(b).size;
    return sb - sa;
  });
  return candidates[0];
}

async function whisperTranscribe({ wavPath, model }) {
  const scriptPath = path.join(__dirname, "transcribe.py");
  // whisper transcribe outputs only transcript text.
  const { stdout } = await runCommand(pythonPath, [scriptPath, wavPath, "--model", model], {
    logPrefix: "whisper",
    timeoutMs: 1000 * 60 * 60,
  });
  return (stdout || "").trim();
}

function basicValidate({ file, youtubeUrl }) {
  if (!file && !youtubeUrl) return { ok: false, status: 400, message: "Provide a file upload or a youtubeUrl." };
  if (file && !isAudioOrVideo(file.mimetype)) {
    return {
      ok: false,
      status: 400,
      message: "Unsupported file type. Upload an audio/video file.",
    };
  }
  if (youtubeUrl) {
    if (typeof youtubeUrl !== "string" || youtubeUrl.length < 8) {
      return { ok: false, status: 400, message: "Invalid youtubeUrl." };
    }
    // Lightweight URL validation
    try {
      // eslint-disable-next-line no-new
      new URL(youtubeUrl);
    } catch {
      return { ok: false, status: 400, message: "Invalid youtubeUrl format." };
    }
  }
  return { ok: true };
}

async function processJob(id, { filePath, youtubeUrl, model, language }) {
  try {
    updateJob(id, { status: "processing", progress: 5 });

    const jobDir = path.join(uploadsDir, id);
    fs.mkdirSync(jobDir, { recursive: true });

    const wavPath = path.join(jobDir, "audio.wav");

    updateJob(id, { progress: 20 });

    if (youtubeUrl) {
      updateJob(id, { progress: 30 });
      // Attempt direct ffmpeg URL processing first (fast path).
      try {
        await transcodeToWav({ inputPathOrUrl: youtubeUrl, wavPath });
      } catch (_directErr) {
        // Fallback: yt-dlp download + ffmpeg transcode.
        updateJob(id, { progress: 40 });
        const sourcePrefix = "yt_source";
        const sourceTemplate = path.join(jobDir, `${sourcePrefix}.%(ext)s`);
        await downloadYouTubeAudio({ youtubeUrl, outputTemplate: sourceTemplate });
        const downloadedPath = findDownloadedMediaFile(jobDir, sourcePrefix);
        if (!downloadedPath) {
          throw new Error(
            `Failed to download YouTube audio. Ensure yt-dlp is installed and set YTDLP_PATH correctly.`
          );
        }
        updateJob(id, { progress: 48 });
        await transcodeToWav({ inputPathOrUrl: downloadedPath, wavPath });
      }
    } else {
      updateJob(id, { progress: 30 });
      await transcodeToWav({ inputPathOrUrl: filePath, wavPath });
    }

    updateJob(id, { progress: 55 });

    const transcriptText = await whisperTranscribe({ wavPath, model });
    if (!transcriptText) throw new Error("Whisper returned empty transcript.");

    updateJob(id, { progress: 80 });

    let durationSeconds = 0;
    try {
      durationSeconds = await ffprobeDurationSeconds(wavPath);
    } catch (e) {
      // Non-fatal; we can still generate notes without precise timestamps.
      durationSeconds = 0;
    }

    const transcript = { text: transcriptText, language };

    const notes = generateNotes({ transcript: transcriptText, language, durationSeconds });

    updateJob(id, { progress: 100, status: "done", result: { transcript, notes } });
  } catch (err) {
    updateJob(id, { status: "error", progress: 100, error: { message: err.message || String(err) } });
  }
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.post("/api/auth/register", async (req, res) => {
  const { email, password, name } = req.body || {};
  const normalized = normalizeEmail(email);
  if (!normalized || !password || String(password).length < 8) {
    return res.status(400).json({ error: "Email and strong password (8+ chars) are required." });
  }
  if (users.has(normalized)) {
    return res.status(409).json({ error: "User already exists. Please login." });
  }
  const passwordHash = await bcrypt.hash(String(password), 12);
  const user = {
    id: uuidv4(),
    email: normalized,
    passwordHash,
    name: String(name || "").trim() || "User",
    createdAt: Date.now(),
  };
  users.set(normalized, user);
  const token = signJwt(user);
  return res.status(201).json({ token, user: { email: user.email, name: user.name } });
});

app.post("/api/auth/login-password", async (req, res) => {
  const { email, password } = req.body || {};
  const normalized = normalizeEmail(email);
  const user = users.get(normalized);
  if (!user || !user.passwordHash) return res.status(401).json({ error: "Invalid credentials." });
  const ok = await bcrypt.compare(String(password || ""), user.passwordHash);
  if (!ok) return res.status(401).json({ error: "Invalid credentials." });
  const token = signJwt(user);
  return res.json({ token, user: { email: user.email, name: user.name } });
});

app.post("/api/auth/request-otp", async (req, res) => {
  const { email } = req.body || {};
  const normalized = normalizeEmail(email);
  if (!normalized) return res.status(400).json({ error: "Email is required." });

  if (!users.has(normalized)) {
    users.set(normalized, {
      id: uuidv4(),
      email: normalized,
      name: "User",
      passwordHash: null,
      createdAt: Date.now(),
    });
  }

  const code = String(crypto.randomInt(100000, 999999));
  otpStore.set(normalized, { code, expiresAt: Date.now() + 5 * 60 * 1000, attempts: 0 });

  await sendAuthEmail({
    to: normalized,
    subject: "Your Neon AI OTP Code",
    text: `Your OTP is ${code}. It expires in 5 minutes.`,
    html: `<p>Your OTP is <b>${code}</b>. It expires in 5 minutes.</p>`,
  });

  return res.json({ ok: true, message: "OTP sent to email." });
});

app.post("/api/auth/verify-otp", (req, res) => {
  const { email, otp } = req.body || {};
  const normalized = normalizeEmail(email);
  const rec = otpStore.get(normalized);
  if (!rec) return res.status(400).json({ error: "OTP not requested." });
  if (Date.now() > rec.expiresAt) {
    otpStore.delete(normalized);
    return res.status(400).json({ error: "OTP expired." });
  }
  rec.attempts += 1;
  if (rec.attempts > 5) {
    otpStore.delete(normalized);
    return res.status(429).json({ error: "Too many attempts." });
  }
  if (String(otp || "") !== rec.code) return res.status(401).json({ error: "Invalid OTP." });

  otpStore.delete(normalized);
  const user = users.get(normalized);
  const token = signJwt(user);
  return res.json({ token, user: { email: user.email, name: user.name } });
});

app.post("/api/auth/request-magic-link", async (req, res) => {
  const { email } = req.body || {};
  const normalized = normalizeEmail(email);
  if (!normalized) return res.status(400).json({ error: "Email is required." });

  if (!users.has(normalized)) {
    users.set(normalized, {
      id: uuidv4(),
      email: normalized,
      name: "User",
      passwordHash: null,
      createdAt: Date.now(),
    });
  }

  const token = crypto.randomBytes(32).toString("hex");
  magicStore.set(token, { email: normalized, expiresAt: Date.now() + 10 * 60 * 1000 });
  const link = `${frontendUrl.replace(/\/$/, "")}/login.html?magic_token=${token}`;

  await sendAuthEmail({
    to: normalized,
    subject: "Your Neon AI Magic Login Link",
    text: `Click to login: ${link}\nExpires in 10 minutes.`,
    html: `<p><a href="${link}">Click here to login</a>. Expires in 10 minutes.</p>`,
  });

  return res.json({ ok: true, message: "Magic link sent." });
});

app.get("/api/auth/magic-login", (req, res) => {
  const token = String(req.query.token || "");
  const rec = magicStore.get(token);
  if (!rec) return res.status(400).json({ error: "Invalid magic token." });
  if (Date.now() > rec.expiresAt) {
    magicStore.delete(token);
    return res.status(400).json({ error: "Magic token expired." });
  }
  magicStore.delete(token);
  const user = users.get(rec.email);
  const jwtToken = signJwt(user);
  return res.json({ token: jwtToken, user: { email: user.email, name: user.name } });
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  return res.json({ user: { email: req.auth.email, name: req.auth.name || "User" } });
});

app.post("/api/upload", requireAuth, upload.single("file"), async (req, res) => {
  const youtubeUrl = req.body.youtubeUrl;
  const model = req.body.model || "base";
  const language = req.body.language || "en";
  const file = req.file;

  const validation = basicValidate({ file, youtubeUrl });
  if (!validation.ok) {
    return res.status(validation.status).json({ error: validation.message });
  }

  // create a job id first, then kick off processing in background.
  const id = uuidv4();
  makeJob(id);

  const filePath = file ? path.join(uploadsDir, file.filename) : null;
  processJob(id, { filePath, youtubeUrl: youtubeUrl || null, model, language }).catch(() => {});

  return res.status(202).json({ jobId: id });
});

// YouTube URL upload (JSON)
app.post("/api/upload-url", requireAuth, express.json({ limit: "1mb" }), async (req, res) => {
  const { youtubeUrl, model, language } = req.body || {};

  const validation = basicValidate({ file: null, youtubeUrl });
  if (!validation.ok) {
    return res.status(validation.status).json({ error: validation.message });
  }

  const id = uuidv4();
  makeJob(id);

  processJob(id, { filePath: null, youtubeUrl, model: model || "base", language: language || "en" }).catch(() => {});

  return res.status(202).json({ jobId: id });
});

app.get("/api/jobs/:jobId", requireAuth, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "Job not found." });
  // Keep payload small; transcript can be large.
  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    error: job.error,
    result:
      job.status === "done"
        ? job.result
        : null,
  });
});

app.post("/api/notes", requireAuth, express.json({ limit: "5mb" }), (req, res) => {
  const { transcript, language } = req.body || {};
  if (!transcript || typeof transcript !== "string") {
    return res.status(400).json({ error: "Missing transcript text." });
  }
  const notes = generateNotes({ transcript, language: language || "en", durationSeconds: 0 });
  res.json({ notes });
});

app.post("/api/qa", requireAuth, express.json({ limit: "5mb" }), (req, res) => {
  const { transcript, question, language, durationSeconds } = req.body || {};
  if (!question || typeof question !== "string") {
    return res.status(400).json({ error: "Missing question." });
  }
  if (!transcript || typeof transcript !== "string") {
    return res.status(400).json({ error: "Missing transcript." });
  }
  const qa = generateQA({ transcript, question, language: language || "en", durationSeconds: durationSeconds || 0 });
  res.json({ qa });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Backend listening on http://localhost:${PORT}`);
  // eslint-disable-next-line no-console
  console.log(`Using python: ${pythonPath}`);
  // eslint-disable-next-line no-console
  console.log(`Using ffmpeg: ${ffmpegPath}`);
  // eslint-disable-next-line no-console
  console.log(`Using yt-dlp: ${ytdlpPath}`);
  // eslint-disable-next-line no-console
  console.log(`Auth frontend URL: ${frontendUrl}`);
});

