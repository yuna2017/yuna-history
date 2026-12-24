import type { AccessCodeEntry, Env, PublicSessionUser, SessionUser } from "./types";
import { HttpError, isHttpsRequest } from "./http";
import { findIssuedCode, getIssuedCode } from "./access-codes";

export const COOKIE_NAME = "yuna_history_session";
const SESSION_TTL_SEC = 7 * 24 * 3600;

// 登录失败限流（计数存 AUTH_KV）：按 IP 与全站两级计数（与 yuna.team-new 的 login-throttle 同一思路）。
// 安全码数量少且长期有效，单靠按 IP 计数挡不住换 IP 的分布式爆破，所以另设全站上限。
export const LOGIN_WINDOW_SEC = 10 * 60;
export const LOGIN_IP_LIMIT = 8;
export const LOGIN_GLOBAL_LIMIT = 60;

const memoryFailures = new Map<string, { count: number; windowStart: number }>();

function encoder(): TextEncoder {
  return new TextEncoder();
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", encoder().encode(input));
  return new Uint8Array(buf);
}

async function constantTimeStringEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder().encode(data));
  return toBase64Url(new Uint8Array(sig));
}

/** 安全码指纹：用 SESSION_SECRET 做 HMAC，拿到 Cookie 也无法离线反推安全码 */
async function codeFingerprint(secret: string, code: string): Promise<string> {
  return (await hmacSign(secret, `access-code:${code}`)).slice(0, 22);
}

/**
 * 配置文件里的安全码，全部是管理员安全码。
 * 投稿码由管理员在后台签发（见 access-codes.ts），不写进配置；
 * 旧配置里显式标了 role: "contributor" 的条目会被忽略，不会被当成管理员。
 */
export function parseAccessCodes(env: Env): AccessCodeEntry[] {
  const raw = (env.ACCESS_CODES || "").trim();
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(500, "服务端 ACCESS_CODES 配置格式非法（需为 JSON 数组）。");
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((item) => item && typeof item.code === "string" && item.code.trim().length > 0)
    .filter((item) => item.role === undefined || item.role === "admin")
    .map((item) => ({
      code: String(item.code).trim(),
      role: "admin" as const,
      name: String(item.name || "管理员").trim(),
      label: String(item.label || "管理员").trim(),
      allowCustomName: item.allowCustomName !== false,
    }));
}

// ---------- 登录限流 ----------

async function throttleKeys(request: Request): Promise<{ ip: string; global: string }> {
  // Pages 上 CF-Connecting-IP 由 Cloudflare 写入，客户端无法伪造；不回退到 X-Forwarded-For。
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await sha256Bytes(`yuna-history-login:${ip}`);
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return { ip: `login-fail:ip:${hex}`, global: "login-fail:global" };
}

interface FailureRecord {
  count: number;
  windowStart: number;
}

async function readFailure(env: Env, key: string, now: number): Promise<FailureRecord | null> {
  let rec: FailureRecord | null = null;
  if (env.AUTH_KV) {
    rec = await env.AUTH_KV.get<FailureRecord>(key, "json");
  } else {
    rec = memoryFailures.get(key) || null;
  }
  if (!rec || rec.windowStart + LOGIN_WINDOW_SEC <= now) return null;
  return rec;
}

async function writeFailure(env: Env, key: string, rec: FailureRecord): Promise<void> {
  if (env.AUTH_KV) {
    // KV 的 TTL 最少 60 秒；窗口过期后记录自动消失
    await env.AUTH_KV.put(key, JSON.stringify(rec), { expirationTtl: LOGIN_WINDOW_SEC + 60 });
  } else {
    memoryFailures.set(key, rec);
  }
}

/** 已被限流时抛出 429。 */
export async function checkLoginRateLimit(env: Env, request: Request, nowMs = Date.now()): Promise<void> {
  const now = Math.floor(nowMs / 1000);
  const keys = await throttleKeys(request);
  const [ipRec, globalRec] = await Promise.all([
    readFailure(env, keys.ip, now),
    readFailure(env, keys.global, now),
  ]);

  let waitSec = 0;
  if (ipRec && ipRec.count >= LOGIN_IP_LIMIT) {
    waitSec = Math.max(waitSec, ipRec.windowStart + LOGIN_WINDOW_SEC - now);
  }
  if (globalRec && globalRec.count >= LOGIN_GLOBAL_LIMIT) {
    waitSec = Math.max(waitSec, globalRec.windowStart + LOGIN_WINDOW_SEC - now);
  }
  if (waitSec > 0) {
    const waitMin = Math.max(1, Math.ceil(waitSec / 60));
    throw new HttpError(429, `安全码错误次数过多，请 ${waitMin} 分钟后再试。`, {
      retryAfter: waitSec,
    });
  }
}

export async function recordLoginFailure(env: Env, request: Request, nowMs = Date.now()): Promise<void> {
  const now = Math.floor(nowMs / 1000);
  const keys = await throttleKeys(request);
  for (const key of [keys.ip, keys.global]) {
    const rec = await readFailure(env, key, now);
    await writeFailure(env, key, rec ? { count: rec.count + 1, windowStart: rec.windowStart } : { count: 1, windowStart: now });
  }
}

export async function clearLoginFailure(env: Env, request: Request): Promise<void> {
  const { ip } = await throttleKeys(request);
  if (env.AUTH_KV) {
    await env.AUTH_KV.delete(ip);
  } else {
    memoryFailures.delete(ip);
  }
}

/** 仅供测试使用 */
export function resetMemoryLoginThrottle(): void {
  memoryFailures.clear();
}

// ---------- 安全码校验与会话 ----------

export async function authenticateByCode(
  env: Env,
  inputCode: string,
  customName?: string,
): Promise<SessionUser | null> {
  const entries = parseAccessCodes(env);
  if (!entries.length) {
    throw new HttpError(503, "服务端尚未配置管理员安全码（ACCESS_CODES）。");
  }
  const secret = getSessionSecret(env);

  const candidate = inputCode.trim();
  if (!candidate) return null;
  const cleanedName = String(customName || "").trim().slice(0, 32);
  const now = Math.floor(Date.now() / 1000);

  // 1. 管理员安全码：遍历所有条目做常量时间比对，避免通过响应耗时猜测安全码
  let matched: AccessCodeEntry | null = null;
  for (const entry of entries) {
    const eq = await constantTimeStringEqual(candidate, entry.code);
    if (eq) matched = entry;
  }
  if (matched) {
    return {
      name: matched.allowCustomName && cleanedName ? cleanedName : matched.name,
      role: "admin",
      label: matched.label || "管理员",
      exp: now + SESSION_TTL_SEC,
      kid: `c:${await codeFingerprint(secret, matched.code)}`,
    };
  }

  // 2. 后台签发的投稿码（按摘要查 KV）
  const issued = await findIssuedCode(env, candidate);
  if (!issued) return null;
  const codeExp = issued.expiresAt ? Math.floor(Date.parse(issued.expiresAt) / 1000) : Infinity;
  return {
    name: issued.allowCustomName && cleanedName ? cleanedName : issued.name,
    role: "contributor",
    label: issued.label || "投稿者",
    exp: Math.min(now + SESSION_TTL_SEC, codeExp),
    kid: `i:${issued.id}`,
  };
}

export function toPublicUser(user: SessionUser | null): PublicSessionUser | null {
  if (!user) return null;
  const { kid: _kid, ...rest } = user;
  return rest;
}

function getSessionSecret(env: Env): string {
  const secret = (env.SESSION_SECRET || "").trim();
  if (secret.length < 16) {
    throw new HttpError(503, "服务端尚未配置合法的 SESSION_SECRET（至少 16 位）。");
  }
  return secret;
}

export async function createSessionCookie(
  env: Env,
  request: Request,
  user: SessionUser,
): Promise<string> {
  const secret = getSessionSecret(env);
  const payload = toBase64Url(encoder().encode(JSON.stringify(user)));
  const sig = await hmacSign(secret, payload);
  const token = `${payload}.${sig}`;
  const attrs = [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    `Max-Age=${SESSION_TTL_SEC}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isHttpsRequest(request)) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearSessionCookie(request: Request): string {
  const attrs = [
    `${COOKIE_NAME}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isHttpsRequest(request)) attrs.push("Secure");
  return attrs.join("; ");
}

function parseCookieHeader(header: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) result[k] = v;
  }
  return result;
}

/**
 * 读取并校验会话。除签名与过期时间外，还会回查安全码当前是否有效：
 * 管理员码按指纹比对 ACCESS_CODES，投稿码按 id 查 KV。被删除、撤销或过期后会话立即失效。
 */
export async function readSession(env: Env, request: Request): Promise<SessionUser | null> {
  const secret = (env.SESSION_SECRET || "").trim();
  if (secret.length < 16) return null;

  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  const token = cookies[COOKIE_NAME];
  if (!token) return null;

  const dot = token.indexOf(".");
  if (dot <= 0) return null;

  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = await hmacSign(secret, payload);
  const valid = await constantTimeStringEqual(sig, expectedSig);
  if (!valid) return null;

  let user: SessionUser;
  try {
    user = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as SessionUser;
  } catch {
    return null;
  }
  if (!user || !user.role || !user.name || !user.exp || !user.kid) return null;
  if (user.exp < Math.floor(Date.now() / 1000)) return null;

  // 后台签发的投稿码：撤销或过期后会话立即失效
  if (user.kid.startsWith("i:")) {
    const issued = await getIssuedCode(env, user.kid.slice(2));
    if (!issued) return null;
    return {
      ...user,
      role: "contributor",
      label: issued.label || user.label,
      name: issued.allowCustomName ? user.name : issued.name,
    };
  }

  // 配置文件里的管理员安全码：从配置中删除或更换后会话立即失效
  if (!user.kid.startsWith("c:")) return null;
  let entries: AccessCodeEntry[];
  try {
    entries = parseAccessCodes(env);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (`c:${await codeFingerprint(secret, entry.code)}` === user.kid) {
      return {
        ...user,
        role: "admin",
        label: entry.label || user.label,
        name: entry.allowCustomName ? user.name : entry.name,
      };
    }
  }
  return null;
}

export async function requireAuth(env: Env, request: Request): Promise<SessionUser> {
  const user = await readSession(env, request);
  if (!user) {
    throw new HttpError(401, "请先使用安全码登录。");
  }
  return user;
}

export async function requireAdmin(env: Env, request: Request): Promise<SessionUser> {
  const user = await requireAuth(env, request);
  if (user.role !== "admin") {
    throw new HttpError(403, "当前安全码仅拥有投稿权限，该操作需要管理员安全码。");
  }
  return user;
}
