// Standalone server for the data-analysis console.
//
// Serves the statically built client (`standalone/dist`) and dispatches
// `POST /actions` to the tower's own action handlers
// (`server/src/actions.ts`) — the same code the Muse runtime runs, with
// a locally built `Ctx`:
//
// - `ctx.db` — drizzle over bun:sqlite on `DATABASE_PATH`
//   (default `./data/app.db`); migrations from `./drizzle` run on startup.
// - `ctx.executePrivileged` — the FINRA xlsx handler runs in-process
//   (it is plain `node:zlib` + fetch code; no host needed).
// - `ctx.invalidateQueries` — no-op (each browser tab refetches on its
//   own staleTime; there is no cross-client broadcast here).
// - `ctx.agent` / `ctx.inference` / `ctx.tool` / `ctx.blobs` — stubs that
//   throw; the tower never calls them.
//
// Refresh: the Muse version uses 18 managed cron jobs; here a single
// in-process timer calls the same `refreshData` action every
// `REFRESH_INTERVAL_MINUTES` (default 60, `0` disables). On first boot
// with an empty database a backfill refresh starts in the background
// (`REFRESH_ON_START=auto`, set `never` to skip, `always` to force).
//
// Site login gate (v2.10): enabled only when SITE_AUTH_HASH is set in
// .env to SHA256("user:password") as hex — there is no built-in
// default account. When enabled, every page/API requires a signed
// session cookie from POST /login, except /login itself, /logout,
// /robots.txt and /healthz (Docker healthcheck; counts only, no
// market data). Changing the hash invalidates existing sessions.
// 5 failed logins from one IP lock that IP out for 10 minutes.
// When SITE_AUTH_HASH is unset the gate is OFF (open, LAN self-host
// default) — set it before exposing the site beyond your LAN.
// Login != admin: write actions still need ADMIN_TOKEN as before.
//
// Public exposure (e.g. behind a Cloudflare Tunnel): read actions are
// served from an in-memory cache (TTL `CACHE_TTL_SECONDS`, default 60)
// and only ever read SQLite — a public request never triggers an
// upstream fetch. Every non-read action (refresh / writes / key setters,
// and any future action not on the read allowlist) requires the
// `x-admin-token` header to match `ADMIN_TOKEN`; with `ADMIN_TOKEN`
// unset they are all rejected. Manual refresh is single-flight with a
// minimum interval (`MANUAL_REFRESH_MIN_INTERVAL_MINUTES`, default 10);
// the internal timer is unaffected. `/actions` is rate-limited per IP
// (`ACTIONS_RATE_LIMIT_PER_MINUTE`, default 60; real IP from
// `cf-connecting-ip` behind the tunnel). No Redis: single instance,
// small NAS — SQLite + this in-memory cache is enough.
//
// Keys: FRED / BEA are read exactly as the tower reads them — database
// first (`server_secrets`, writable via the `setFredApiKey` /
// `setBeaApiKey` actions), environment second. `.env` at the repo root
// is loaded here (Bun only auto-loads `.env` from the working
// directory, so a run from `standalone/` would otherwise miss it).
// Never commit `.env` or `data/` — both are gitignored.

import { Database } from "bun:sqlite";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { count } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "../../server/src/schema";
import { Actions } from "../../server/src/actions";
import { privilegedHandlers } from "../../server/src/privileged";
import {
  createPrivilegedExecutor,
  isAction,
  z,
  type ActionDefinition,
  type AgentClient,
  type BlobClient,
  type Ctx,
  type InferenceClient,
  type SpaceDbAccessor,
  type SpaceToolClient,
} from "@hatch/space-sdk";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const DIST_DIR = resolve(REPO_ROOT, "standalone/dist");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Load KEY=VALUE files into process.env without overwriting real env vars. */
function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile(join(REPO_ROOT, ".env"));
loadEnvFile(join(REPO_ROOT, ".env.local"));

const PORT = envInt("PORT", 3000);
const HOST = process.env.HOST?.trim() || "0.0.0.0";
const DATABASE_PATH = resolve(REPO_ROOT, process.env.DATABASE_PATH?.trim() || "data/app.db");
const REFRESH_INTERVAL_MINUTES = envInt("REFRESH_INTERVAL_MINUTES", 60);
const REFRESH_ON_START = (process.env.REFRESH_ON_START?.trim() || "auto").toLowerCase();
// Admin gate for write/refresh actions. Empty = not configured = all rejected.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN?.trim() || "";
// Read-action response cache.
const CACHE_TTL_MS = Math.max(0, envInt("CACHE_TTL_SECONDS", 60)) * 1000;
const ACTIONS_MAX_AGE_SECONDS = Math.max(0, envInt("ACTIONS_CACHE_MAX_AGE_SECONDS", 30));
// Per-IP fixed-window rate limit on /actions (0 disables).
const RATE_LIMIT_PER_MINUTE = envInt("ACTIONS_RATE_LIMIT_PER_MINUTE", 60);
// Manual refresh: minimum gap between refresh sessions. The seconds
// variant exists for testing and wins when set.
const MANUAL_REFRESH_MIN_INTERVAL_MS = process.env.MANUAL_REFRESH_MIN_INTERVAL_SECONDS?.trim()
  ? Math.max(0, envInt("MANUAL_REFRESH_MIN_INTERVAL_SECONDS", 600)) * 1000
  : Math.max(0, envInt("MANUAL_REFRESH_MIN_INTERVAL_MINUTES", 10)) * 60 * 1000;
// The UI drives refreshStage stage-by-stage within one session; stage
// calls inside this window count as the same session, not new refreshes.
const REFRESH_STAGE_SESSION_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

mkdirSync(dirname(DATABASE_PATH), { recursive: true });
const sqlite = new Database(DATABASE_PATH);
// WAL: readers (public traffic) never block behind the hourly refresh
// writer; busy_timeout rides out brief lock contention instead of 500s.
sqlite.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;");
const db: BunSQLiteDatabase<typeof schema> = drizzle(sqlite, { schema });

migrate(db, { migrationsFolder: join(REPO_ROOT, "drizzle") });

async function seriesCount(): Promise<number> {
  const rows = await db.select({ n: count() }).from(schema.seriesPoints);
  return rows[0]?.n ?? 0;
}

// /healthz is polled by Docker + tunnel monitors; a full COUNT(*) over
// 300k rows every poll is waste. Cache 30s.
let seriesCache = { n: 0, at: 0 };
async function cachedSeriesCount(): Promise<number> {
  if (Date.now() - seriesCache.at > 30_000) {
    seriesCache = { n: await seriesCount(), at: Date.now() };
  }
  return seriesCache.n;
}

// ---------------------------------------------------------------------------
// Action context
// ---------------------------------------------------------------------------

function unavailable(name: string): Record<string, (...args: never[]) => Promise<never>> {
  return new Proxy(
    {},
    {
      get: () =>
        async () => {
          throw new Error(`${name} is not available in standalone mode`);
        },
    },
  );
}

function makeCtx<Req extends z.ZodType, Res extends z.ZodType>(
  def: ActionDefinition<Ctx, Req, Res>,
): Ctx {
  const executor = createPrivilegedExecutor(def.privileged ?? [], async (contract, args) => {
    const entry = privilegedHandlers.entries.find((e) => e.contract.name === contract.name);
    if (!entry) throw new Error(`no privileged handler registered for ${contract.name}`);
    return entry.handler(args as never);
  });
  const ctx = {
    slug: "data-analysis-console",
    invocationId: crypto.randomUUID(),
    spaceDir: REPO_ROOT,
    db: (() => db) as unknown as SpaceDbAccessor,
    blobs: unavailable("blobs") as unknown as BlobClient,
    agent: unavailable("agent") as unknown as AgentClient,
    inference: unavailable("inference") as unknown as InferenceClient,
    tool: unavailable("tool") as unknown as SpaceToolClient,
    emit: () => {},
    invalidateQueries: () => {},
    ...executor,
  };
  return ctx as unknown as Ctx;
}

// ---------------------------------------------------------------------------
// Action dispatch (same wire protocol as the Muse client)
// ---------------------------------------------------------------------------

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "SAMEORIGIN",
};

function jsonResponse(
  payload: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...SECURITY_HEADERS, ...extraHeaders },
  });
}

/** gzip when the client accepts it and the body is worth compressing. */
function maybeGzip(req: Request, body: string, headers: Record<string, string>): Response {
  if (body.length > 1024 && (req.headers.get("accept-encoding") ?? "").includes("gzip")) {
    return new Response(Bun.gzipSync(body), {
      headers: { ...headers, "content-encoding": "gzip", vary: "accept-encoding" },
    });
  }
  return new Response(body, { headers });
}

// Read allowlist: these only read SQLite, are public, and are cached.
// Everything else (refresh, writes, key setters — and any future action
// not listed here) is admin-only. Default-deny beats enumerating writes.
const READ_ACTIONS = new Set(["getDashboard", "getChronicle", "getWatchlistPe", "getInstrumentChart", "getCloud", "getStockDetail"]);
const REFRESH_ACTIONS = new Set(["refreshData", "refreshStage"]);

// Shared refresh state: single-flight lock for timer + manual refresh,
// manual-session start for the minimum-interval gate, and health for
// /healthz (full refreshData runs only, any trigger).
let refreshRunning = false;
let lastManualRefreshStartedAt = 0;
let lastRefreshOk: boolean | null = null;
let lastRefreshAt: string | null = null;
let consecutiveRefreshFailures = 0;

function noteRefreshResult(ok: boolean): void {
  lastRefreshOk = ok;
  lastRefreshAt = new Date().toISOString();
  consecutiveRefreshFailures = ok ? 0 : consecutiveRefreshFailures + 1;
}

// --- Admin gate -------------------------------------------------------------

function adminAuthError(req: Request): Response | null {
  if (!ADMIN_TOKEN) {
    return jsonResponse({ error: "admin actions disabled: ADMIN_TOKEN not configured" }, 403);
  }
  const presented = req.headers.get("x-admin-token");
  if (!presented) return jsonResponse({ error: "admin token required" }, 401);
  // Hash both sides so timingSafeEqual never leaks length.
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(ADMIN_TOKEN).digest();
  if (!timingSafeEqual(a, b)) return jsonResponse({ error: "invalid admin token" }, 403);
  return null;
}


// --- Site login gate (v2.10) -------------------------------------------------

const SESSION_COOKIE = "site_session";
const SESSION_MAX_AGE_SEC = 7 * 24 * 60 * 60;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000;

function siteAuthHash(): string | null {
  const fromEnv = process.env.SITE_AUTH_HASH?.trim().toLowerCase() || "";
  return /^[0-9a-f]{64}$/.test(fromEnv) ? fromEnv : null;
}

/** Session signing key derives from the credential hash: stable across
 * restarts, and rotating the password invalidates all sessions. */
function sessionSecret(): Buffer {
  return createHash("sha256").update(`site-session:${siteAuthHash() ?? ""}`).digest();
}

function makeSessionToken(): string {
  const payload = Buffer.from(
    JSON.stringify({ exp: Date.now() + SESSION_MAX_AGE_SEC * 1000 }),
  ).toString("base64url");
  const sig = createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function isAuthed(req: Request): boolean {
  if (!siteAuthHash()) return true; // gate disabled: no SITE_AUTH_HASH configured
  const cookie = req.headers.get("cookie") || "";
  let token = "";
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) {
      token = part.slice(eq + 1).trim();
      break;
    }
  }
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return false;
  const payload = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(
    createHmac("sha256", sessionSecret()).update(payload).digest("base64url"),
  );
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof data.exp === "number" && data.exp > Date.now();
  } catch {
    return false;
  }
}

function sessionCookie(req: Request, value: string, maxAge: number): string {
  const secure =
    (req.headers.get("x-forwarded-proto") || "").split(",")[0].trim() === "https" ||
    req.headers.has("cf-connecting-ip");
  return (
    `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` +
    (secure ? "; Secure" : "")
  );
}

const loginFails = new Map<string, { fails: number; lockedUntil: number }>();

function loginPage(error: string, next: string, status = 200): Response {
  const safeNext = next.startsWith("/") && !next.startsWith("//") ? next : "/";
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>登录 · 市场数据终端</title>
<style>
  *{box-sizing:border-box} body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#090c10;color:#e9edf3;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;padding:16px}
  .card{width:100%;max-width:340px;background:#121922;border:1px solid #232f42;border-radius:12px;padding:28px 24px}
  h1{font-size:17px;margin:0 0 4px} p.sub{margin:0 0 20px;font-size:12px;color:#9dabbe}
  label{display:block;font-size:12px;color:#9dabbe;margin:14px 0 6px}
  input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid #232f42;background:#1a2331;color:#e9edf3;font-size:14px;outline:none}
  input:focus{border-color:#2962ff}
  button{width:100%;margin-top:20px;padding:11px;border:0;border-radius:8px;background:#2962ff;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
  .err{margin-top:14px;padding:9px 12px;border-radius:8px;background:rgba(242,54,69,.12);border:1px solid rgba(242,54,69,.4);color:#ff8a94;font-size:12px}
</style></head><body>
<form class="card" method="post" action="/login">
  <h1>市场数据终端</h1><p class="sub">登录后查看</p>
  <input type="hidden" name="next" value="${safeNext.replace(/"/g, "&quot;")}">
  <label for="u">账号</label><input id="u" name="username" autocomplete="username" autofocus required>
  <label for="p">密码</label><input id="p" name="password" type="password" autocomplete="current-password" required>
  ${error ? `<div class="err">${error}</div>` : ""}
  <button type="submit">登录</button>
</form></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS },
  });
}

async function handleLogin(req: Request, ip: string): Promise<Response> {
  const expectedHash = siteAuthHash();
  if (!expectedHash) {
    return new Response(null, { status: 303, headers: { location: "/" } });
  }
  let username = "";
  let password = "";
  let next = "/";
  const type = req.headers.get("content-type") || "";
  try {
    if (type.includes("application/json")) {
      const body = (await req.json()) as Record<string, unknown>;
      username = String(body.username ?? "");
      password = String(body.password ?? "");
      next = String(body.next ?? "/");
    } else {
      const form = await req.formData();
      username = String(form.get("username") ?? "");
      password = String(form.get("password") ?? "");
      next = String(form.get("next") ?? "/");
    }
  } catch {
    return loginPage("请求格式不正确，请重试。", next, 400);
  }
  const now = Date.now();
  const rec = loginFails.get(ip);
  if (rec && rec.lockedUntil > now) {
    const mins = Math.ceil((rec.lockedUntil - now) / 60000);
    return loginPage(`尝试次数过多，请 ${mins} 分钟后再试。`, next, 429);
  }
  const presented = createHash("sha256").update(`${username}:${password}`).digest();
  const expected = Buffer.from(expectedHash, "hex");
  if (timingSafeEqual(presented, expected)) {
    loginFails.delete(ip);
    const dest = next.startsWith("/") && !next.startsWith("//") ? next : "/";
    return new Response(null, {
      status: 303,
      headers: { location: dest, "set-cookie": sessionCookie(req, makeSessionToken(), SESSION_MAX_AGE_SEC), "cache-control": "no-store" },
    });
  }
  const fails = (rec?.fails ?? 0) + 1;
  if (fails >= LOGIN_MAX_FAILS) {
    loginFails.set(ip, { fails: 0, lockedUntil: now + LOGIN_LOCK_MS });
    return loginPage("尝试次数过多，已锁定 10 分钟。", next, 429);
  }
  loginFails.set(ip, { fails, lockedUntil: 0 });
  if (loginFails.size > 10_000) loginFails.clear();
  return loginPage("账号或密码不正确。", next, 401);
}

// --- Read cache -------------------------------------------------------------

interface CacheEntry {
  body: string;
  etag: string;
  expiresAt: number;
}
const readCache = new Map<string, CacheEntry>();

function etagFor(body: string): string {
  return `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
}

function readResponse(req: Request, entry: CacheEntry, cacheState: "HIT" | "MISS"): Response {
  const headers = {
    "content-type": "application/json",
    "cache-control": `private, max-age=${ACTIONS_MAX_AGE_SECONDS}`,
    etag: entry.etag,
    "x-cache": cacheState,
    ...SECURITY_HEADERS,
  };
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch.split(",").map((t) => t.trim()).includes(entry.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return maybeGzip(req, entry.body, headers);
}

// --- Per-IP rate limit (fixed window) ----------------------------------------

const rateWindows = new Map<string, { start: number; count: number }>();

/** Returns Retry-After seconds when over the limit, else null. */
function rateLimitRetryAfter(ip: string): number | null {
  if (RATE_LIMIT_PER_MINUTE <= 0) return null;
  const now = Date.now();
  let w = rateWindows.get(ip);
  if (!w || now - w.start >= 60_000) {
    w = { start: now, count: 0 };
    rateWindows.set(ip, w);
    if (rateWindows.size > 10_000) {
      for (const [key, value] of rateWindows) {
        if (now - value.start >= 60_000) rateWindows.delete(key);
      }
    }
  }
  w.count += 1;
  if (w.count > RATE_LIMIT_PER_MINUTE) {
    return Math.max(1, Math.ceil((w.start + 60_000 - now) / 1000));
  }
  return null;
}

function clientIp(req: Request, server: { requestIP(r: Request): { address: string } | null }): string {
  // Behind Cloudflare Tunnel the connection IP is the tunnel's; the real
  // visitor IP arrives in cf-connecting-ip. (Direct LAN callers could
  // spoof that header to dodge the rate limit — acceptable, it only
  // weakens rate limiting, never the admin gate.)
  return req.headers.get("cf-connecting-ip")?.trim() || server.requestIP(req)?.address || "unknown";
}

// --- Manual refresh gate ------------------------------------------------------

/** On success the caller owns refreshRunning and must clear it. */
function tryBeginManualRefresh(name: string): Response | null {
  const now = Date.now();
  if (refreshRunning) {
    return jsonResponse({ error: "refresh already running", running: true }, 409);
  }
  const continuingStageSession =
    name === "refreshStage" &&
    lastManualRefreshStartedAt > 0 &&
    now - lastManualRefreshStartedAt < REFRESH_STAGE_SESSION_MS;
  if (!continuingStageSession) {
    const waitMs = lastManualRefreshStartedAt + MANUAL_REFRESH_MIN_INTERVAL_MS - now;
    if (lastManualRefreshStartedAt > 0 && waitMs > 0) {
      return jsonResponse(
        {
          error: "manual refresh too soon",
          retryAfterSec: Math.ceil(waitMs / 1000),
        },
        409,
        { "retry-after": String(Math.ceil(waitMs / 1000)) },
      );
    }
    lastManualRefreshStartedAt = now;
  }
  refreshRunning = true;
  return null;
}

async function handleAction(req: Request): Promise<Response> {
  if (Number(req.headers.get("content-length") ?? 0) > 64 * 1024) {
    return jsonResponse({ error: "request body too large" }, 413);
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "invalid args: request body is not valid JSON", retrySafe: true }, 400);
  }
  const record = body as Record<string, unknown> | null;
  if (!record || typeof record.action !== "string") {
    return jsonResponse({ error: "invalid args: expected {action, args}", retrySafe: true }, 400);
  }
  const name = record.action;
  const def = (Actions as Record<string, unknown>)[name];
  if (!def || !isAction(def)) {
    return jsonResponse({ error: `unknown action: ${name}` }, 404);
  }
  const isRead = READ_ACTIONS.has(name);
  if (!isRead) {
    const authError = adminAuthError(req);
    if (authError) return authError;
  }
  let args: unknown;
  try {
    args = def.request.parse(record.args ?? {});
  } catch (err) {
    if (err instanceof z.ZodError) {
      return jsonResponse({ error: `invalid args: ${JSON.stringify(err.issues)}`, retrySafe: true }, 400);
    }
    throw err;
  }

  if (isRead) {
    const key = `${name}:${JSON.stringify(args)}`;
    const hit = readCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return readResponse(req, hit, "HIT");
    try {
      const result = await def.handler(makeCtx(def), args);
      const data = def.response.parse(result);
      const entry: CacheEntry = {
        body: JSON.stringify({ data }),
        etag: "",
        expiresAt: Date.now() + CACHE_TTL_MS,
      };
      entry.etag = etagFor(entry.body);
      if (CACHE_TTL_MS > 0) readCache.set(key, entry);
      return readResponse(req, entry, "MISS");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[actions] ${name} failed: ${message}`);
      // Stale-if-error: yesterday's numbers beat a blank page.
      if (hit) return readResponse(req, hit, "HIT");
      return jsonResponse({ error: message }, 500, { "cache-control": "no-store" });
    }
  }

  const isRefresh = REFRESH_ACTIONS.has(name);
  if (isRefresh) {
    const gateError = tryBeginManualRefresh(name);
    if (gateError) return gateError;
  }
  try {
    const result = await def.handler(makeCtx(def), args);
    const data = def.response.parse(result) as { ok?: unknown };
    if (name === "refreshData") noteRefreshResult(data.ok === true);
    readCache.clear();
    return jsonResponse({ data }, 200, { "cache-control": "no-store" });
  } catch (err) {
    if (name === "refreshData") noteRefreshResult(false);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[actions] ${name} failed: ${message}`);
    return jsonResponse({ error: message }, 500, { "cache-control": "no-store" });
  } finally {
    if (isRefresh) refreshRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Static client
// ---------------------------------------------------------------------------

async function serveStatic(req: Request, pathname: string): Promise<Response> {
  let decoded = pathname;
  try { decoded = decodeURIComponent(pathname); } catch { return new Response("not found", { status: 404 }); }
  if (decoded.includes("..") || decoded.includes("\\")) return new Response("not found", { status: 404 });
  pathname = decoded;
  const safe = pathname === "/" ? "/index.html" : pathname;
  let file = Bun.file(join(DIST_DIR, safe));
  let servedPath = safe;
  if (!(await file.exists())) {
    if (safe.startsWith("/assets/")) return new Response("not found", { status: 404 });
    file = Bun.file(join(DIST_DIR, "index.html"));
    servedPath = "/index.html";
    if (!(await file.exists())) {
      return new Response("client not built — run `bun run build` in standalone/ first", { status: 503 });
    }
  }
  // Hashed build assets never change under their name; index.html must
  // revalidate so a new deploy is picked up immediately.
  const cacheControl = servedPath.startsWith("/assets/")
    ? "private, max-age=31536000, immutable"
    : servedPath === "/index.html"
      ? "no-cache"
      : "private, max-age=3600";
  const etag = `W/"${file.size}-${Math.floor(file.lastModified)}"`;
  const headers: Record<string, string> = { "cache-control": cacheControl, etag, ...SECURITY_HEADERS };
  if (file.type) headers["content-type"] = file.type;
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch.split(",").map((t) => t.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (req.method === "HEAD") return new Response(null, { headers });
  const compressible = /^(text\/|application\/(javascript|json))/.test(file.type);
  if (compressible && file.size > 1024 && (req.headers.get("accept-encoding") ?? "").includes("gzip")) {
    return maybeGzip(req, await file.text(), headers);
  }
  return new Response(file, { headers });
}

// ---------------------------------------------------------------------------
// Refresh (timer + first-boot backfill)
// ---------------------------------------------------------------------------

// Timer/startup refresh only (manual refresh never auto-retries — the
// admin is watching). A failed run retries up to 2 times with
// exponential backoff; the lock is released while sleeping so a manual
// refresh can still go through, and a retry that finds the lock taken
// stands down. REFRESH_RETRY_BASE_SECONDS exists for testing.
const REFRESH_RETRY_BASE_MS = Math.max(0, envInt("REFRESH_RETRY_BASE_SECONDS", 60)) * 1000;
const REFRESH_MAX_RETRIES = 2;

async function runRefresh(reason: string): Promise<void> {
  for (let attempt = 0; attempt <= REFRESH_MAX_RETRIES; attempt++) {
    if (refreshRunning) {
      console.log(`[refresh] skipped (${reason}): a refresh is already running`);
      return;
    }
    refreshRunning = true;
    const started = Date.now();
    let ok = false;
    try {
      const def = Actions.refreshData;
      const result = await def.handler(makeCtx(def), {});
      ok = result.ok === true;
      console.log(
        `[refresh] ${reason}: ok=${result.ok} (${((Date.now() - started) / 1000).toFixed(1)}s)` +
          (attempt > 0 ? ` [retry ${attempt}]` : ""),
      );
    } catch (err) {
      console.error(`[refresh] ${reason} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      refreshRunning = false;
    }
    noteRefreshResult(ok);
    if (ok) {
      readCache.clear();
      return;
    }
    if (attempt < REFRESH_MAX_RETRIES) {
      const delayMs = REFRESH_RETRY_BASE_MS * 2 ** attempt;
      console.log(`[refresh] ${reason}: retry ${attempt + 1}/${REFRESH_MAX_RETRIES} in ${delayMs / 1000}s`);
      await Bun.sleep(delayMs);
    }
  }
  console.error(`[refresh] ${reason}: gave up after ${REFRESH_MAX_RETRIES} retries (consecutive failures: ${consecutiveRefreshFailures})`);
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

const startedAt = Date.now();

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n", {
        headers: { "content-type": "text/plain", "cache-control": "public, max-age=86400" },
      });
    }
    if (url.pathname === "/login") {
      if (req.method === "POST") return handleLogin(req, clientIp(req, server));
      if (isAuthed(req)) return new Response(null, { status: 303, headers: { location: "/" } });
      return loginPage("", url.searchParams.get("next") || "/");
    }
    if (url.pathname === "/logout") {
      return new Response(null, {
        status: 303,
        headers: { location: siteAuthHash() ? "/login" : "/", "set-cookie": sessionCookie(req, "", 0), "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/healthz") {
      return Response.json({
        ok: true,
        series: await cachedSeriesCount(),
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        refreshRunning,
        lastRefreshOk,
        lastRefreshAt,
        consecutiveRefreshFailures,
      });
    }
    if (!isAuthed(req)) {
      if (url.pathname === "/actions" || (req.method !== "GET" && req.method !== "HEAD")) {
        return jsonResponse({ error: "login required" }, 401, { "cache-control": "no-store" });
      }
      const next = encodeURIComponent(url.pathname + url.search);
      return new Response(null, { status: 302, headers: { location: `/login?next=${next}`, "cache-control": "no-store" } });
    }
    if (url.pathname === "/actions" && req.method === "POST") {
      const retryAfter = rateLimitRetryAfter(clientIp(req, server));
      if (retryAfter !== null) {
        return jsonResponse({ error: "rate limit exceeded", retryAfterSec: retryAfter }, 429, {
          "retry-after": String(retryAfter),
          "cache-control": "no-store",
        });
      }
      return handleAction(req);
    }
    if (req.method === "GET" || req.method === "HEAD") return serveStatic(req, url.pathname);
    return new Response("not found", { status: 404 });
  },
});

const hasDist = existsSync(join(DIST_DIR, "index.html"));
console.log(`[standalone] listening on http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${server.port}`);
console.log(`[standalone] database: ${DATABASE_PATH}`);
console.log(`[standalone] client bundle: ${hasDist ? DIST_DIR : "NOT BUILT — run `bun run build` in standalone/"}`);
console.log(
  `[standalone] refresh timer: ${
    REFRESH_INTERVAL_MINUTES > 0 ? `every ${REFRESH_INTERVAL_MINUTES} min` : "disabled"
  }`,
);
console.log(
  `[standalone] site login gate: ${siteAuthHash() ? "ON (7-day session, 5 fails/IP locks 10 min)" : "OFF (SITE_AUTH_HASH unset)"}` +
    `; admin actions: ${ADMIN_TOKEN ? "ADMIN_TOKEN configured" : "DISABLED (ADMIN_TOKEN unset)"}` +
    `; read cache TTL ${CACHE_TTL_MS / 1000}s; rate limit ${RATE_LIMIT_PER_MINUTE}/min/IP` +
    `; manual refresh min interval ${MANUAL_REFRESH_MIN_INTERVAL_MS / 1000}s`,
);

void (async () => {
  const n = await seriesCount();
  console.log(`[standalone] stored series points: ${n}`);
  if (REFRESH_ON_START === "always" || (REFRESH_ON_START === "auto" && n === 0)) {
    console.log(`[refresh] starting background backfill (REFRESH_ON_START=${REFRESH_ON_START})`);
    void runRefresh("startup backfill");
  }
})();

if (REFRESH_INTERVAL_MINUTES > 0) {
  setInterval(() => void runRefresh("timer"), REFRESH_INTERVAL_MINUTES * 60 * 1000);
}

process.on("SIGINT", () => {
  sqlite.close();
  server.stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  sqlite.close();
  server.stop();
  process.exit(0);
});
