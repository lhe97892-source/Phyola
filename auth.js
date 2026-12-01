import express from "express";
import pg from "pg";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

const { Pool } = pg;
const router = express.Router();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : undefined
});

const COOKIE_NAME = "streamhub_session";

async function createTable() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS streamhub_users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(40) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function createToken(user) {
  if (!process.env.SESSION_SECRET ||
      process.env.SESSION_SECRET.length < 32) {
    throw new Error("SESSION_SECRET is not configured");
  }

  return jwt.sign(
    { id: user.id, username: user.username },
    process.env.SESSION_SECRET,
    { expiresIn: "7d" }
  );
}

function setCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/"
  });
}

export async function requireLogin(req, res, next) {
  try {
    const cookieHeader = req.headers.cookie || "";
const token = cookieHeader
  .split(";")
  .map(part => part.trim())
  .find(part => part.startsWith(COOKIE_NAME + "="))
  ?.slice(COOKIE_NAME.length + 1);

    if (!token) {
      return res.status(401).json({ error: "Login required" });
    }

    req.user = jwt.verify(token, process.env.SESSION_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Please login again" });
  }
}

router.post("/register", async (req, res) => {
  try {
    await createTable();

    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");

    if (!/^[a-zA-Z0-9_]{3,40}$/.test(username)) {
      return res.status(400).json({
        error: "Username must be 3-40 letters, numbers or underscores"
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        error: "Password must be at least 8 characters"
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await pool.query(
      `INSERT INTO streamhub_users (username, password_hash)
       VALUES ($1, $2)
       RETURNING id, username`,
      [username, passwordHash]
    );

    const user = result.rows[0];
    setCookie(res, createToken(user));

    res.status(201).json({ ok: true, user });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "Username already exists" });
    }

    console.error("Register error:", error.message);
    res.status(500).json({ error: "Registration failed" });
  }
});

router.post("/login", async (req, res) => {
  try {
    await createTable();

    const username = String(req.body.username || "").trim();
    const password = String(req.body.password || "");

    const result = await pool.query(
      `SELECT id, username, password_hash
       FROM streamhub_users WHERE username = $1`,
      [username]
    );

    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({
        error: "Incorrect username or password"
      });
    }

    setCookie(res, createToken(user));

    res.json({
      ok: true,
      user: { id: user.id, username: user.username }
    });
  } catch (error) {
    console.error("Login error:", error.message);
    res.status(500).json({ error: "Login failed" });
  }
});

router.post("/logout", (req, res) => {
  res.clearCookie(COOKIE_NAME, {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/"
  });

  res.json({ ok: true });
});

router.get("/me", requireLogin, (req, res) => {
  res.json({ ok: true, user: req.user });
});

export default router;
