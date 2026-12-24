// 管理员在后台签发的投稿码，存放在 KV（AUTH_KV）里。
// 配置文件（ACCESS_CODES）只放管理员安全码；投稿码不进 Git、不进配置，签发与撤销即时生效。
//
// KV 键：
//   code:<id>        投稿码记录（也作为 list 的 metadata，列表不用逐条读取）
//   hash:<sha256>    安全码摘要 → id，登录时按摘要查找
// 只保存摘要，明文只在签发时返回一次。投稿码有约 100 位随机熵，SHA-256 摘要无法被反推。
import type { Env } from "./types";
import { HttpError } from "./http";

export interface IssuedCodeRecord {
  id: string;
  label: string;
  name: string;
  allowCustomName: boolean;
  createdAt: string;
  createdBy: string;
  /** ISO 时间；null 表示长期有效 */
  expiresAt: string | null;
}

interface StoredRecord extends IssuedCodeRecord {
  hash: string;
}

const CODE_PREFIX = "code:";
const HASH_PREFIX = "hash:";
/** Crockford base32：去掉易混淆的 I L O U */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ISSUED_CODE_RE = /^YUNA(?:-[0-9A-HJKMNP-TV-Z]{4}){5}$/;
export const MAX_ISSUED_CODES = 500;

export function issuingAvailable(env: Env): boolean {
  return Boolean(env.AUTH_KV);
}

function requireKv(env: Env): KVNamespace {
  if (!env.AUTH_KV) {
    throw new HttpError(503, "服务端尚未绑定 AUTH_KV，暂时无法签发投稿码。");
  }
  return env.AUTH_KV;
}

/** 用户输入的安全码规范化：去空格、转大写，便于口头转述或手抄 */
export function normalizeIssuedCode(input: string): string {
  return String(input || "").replace(/\s+/g, "").toUpperCase();
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const chars = Array.from(bytes, (b) => ALPHABET[b & 31]);
  const groups = [0, 4, 8, 12, 16].map((i) => chars.slice(i, i + 4).join(""));
  return `YUNA-${groups.join("-")}`;
}

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isExpired(rec: { expiresAt: string | null }, now = Date.now()): boolean {
  return Boolean(rec.expiresAt) && Date.parse(rec.expiresAt as string) <= now;
}

function publicRecord(rec: StoredRecord): IssuedCodeRecord {
  const { hash: _hash, ...rest } = rec;
  return rest;
}

/** 登录：按摘要查找有效的投稿码 */
export async function findIssuedCode(env: Env, input: string): Promise<IssuedCodeRecord | null> {
  if (!env.AUTH_KV) return null;
  const code = normalizeIssuedCode(input);
  if (!ISSUED_CODE_RE.test(code)) return null;
  const hash = await sha256Hex(code);
  const id = await env.AUTH_KV.get(`${HASH_PREFIX}${hash}`);
  if (!id) return null;
  return getIssuedCode(env, id);
}

/** 会话校验：按 id 读取，已撤销或已过期返回 null */
export async function getIssuedCode(env: Env, id: string): Promise<IssuedCodeRecord | null> {
  if (!env.AUTH_KV || !/^[0-9a-f]{16}$/.test(id)) return null;
  const rec = await env.AUTH_KV.get<StoredRecord>(`${CODE_PREFIX}${id}`, "json");
  if (!rec || isExpired(rec)) return null;
  return publicRecord(rec);
}

export async function listIssuedCodes(env: Env): Promise<IssuedCodeRecord[]> {
  const kv = requireKv(env);
  const out: IssuedCodeRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list<IssuedCodeRecord>({ prefix: CODE_PREFIX, cursor });
    for (const key of page.keys) {
      let rec = key.metadata as IssuedCodeRecord | undefined;
      if (!rec) {
        const full = await kv.get<StoredRecord>(key.name, "json");
        rec = full ? publicRecord(full) : undefined;
      }
      if (rec && !isExpired(rec)) out.push(rec);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export async function issueCode(
  env: Env,
  opts: { label: string; name: string; allowCustomName: boolean; expiresInDays: number | null; createdBy: string },
): Promise<{ code: string; record: IssuedCodeRecord }> {
  const kv = requireKv(env);
  const existing = await listIssuedCodes(env);
  if (existing.length >= MAX_ISSUED_CODES) {
    throw new HttpError(400, `有效投稿码已达上限 ${MAX_ISSUED_CODES} 个，请先撤销不再使用的投稿码。`);
  }

  const code = randomCode();
  const hash = await sha256Hex(code);
  const now = Date.now();
  const days = opts.expiresInDays;
  const record: StoredRecord = {
    id: randomId(),
    label: opts.label,
    name: opts.name,
    allowCustomName: opts.allowCustomName,
    createdAt: new Date(now).toISOString(),
    createdBy: opts.createdBy,
    expiresAt: days ? new Date(now + days * 86400_000).toISOString() : null,
    hash,
  };
  // 过期的记录由 KV 自动清理
  const ttl = days ? { expirationTtl: days * 86400 + 3600 } : {};
  await kv.put(`${HASH_PREFIX}${hash}`, record.id, ttl);
  await kv.put(`${CODE_PREFIX}${record.id}`, JSON.stringify(record), { ...ttl, metadata: publicRecord(record) });
  return { code, record: publicRecord(record) };
}

export async function revokeIssuedCode(env: Env, id: string): Promise<boolean> {
  const kv = requireKv(env);
  if (!/^[0-9a-f]{16}$/.test(id)) return false;
  const rec = await kv.get<StoredRecord>(`${CODE_PREFIX}${id}`, "json");
  if (!rec) return false;
  // 先删记录：会话校验按 id 读取，删掉即失效
  await kv.delete(`${CODE_PREFIX}${id}`);
  await kv.delete(`${HASH_PREFIX}${rec.hash}`);
  return true;
}
