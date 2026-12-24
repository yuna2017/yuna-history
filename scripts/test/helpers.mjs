import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPagesFunctions } from "../lib/functions-runtime.mjs";
import crypto from "node:crypto";
import { MockGitHub, snapshotWorkdir } from "../lib/mock-github.mjs";
import { MemoryKV } from "../lib/memory-kv.mjs";

export const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/**
 * 测试用的固定样例数据（data/ + bundle）。不读工作区的 data/：
 * 线上内容会被管理员随时修改，测试不能依赖它。
 */
export const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixture");
export const ORIGIN = "https://history.example.test";
export const ADMIN_CODE = "admin-code-for-tests-0001";
/** 预先签发进 KV 的投稿码（格式与后台签发的一致） */
export const CONTRIB_CODE = "YUNA-TEST-AAAA-BBBB-CCCC-0001";
export const CONTRIB_CODE_ID = "00000000000000a1";

/** 同步写入一条已签发的投稿码记录（与 functions/_shared/access-codes.ts 的存储格式一致） */
export function seedIssuedCode(kv, code, { id, label = "测试投稿码", name = "测试投稿者", allowCustomName = true, expiresAt = null } = {}) {
  const hash = crypto.createHash("sha256").update(code).digest("hex");
  const record = { id, label, name, allowCustomName, createdAt: new Date().toISOString(), createdBy: "测试", expiresAt };
  kv.store.set(`hash:${hash}`, { value: id });
  kv.store.set(`code:${id}`, { value: JSON.stringify({ ...record, hash }), metadata: record });
}

let loaded = null;
export async function getFunctions() {
  if (!loaded) loaded = await loadPagesFunctions(rootDir);
  return loaded;
}

const realFetch = globalThis.fetch.bind(globalThis);

/** 每个用例一个全新的模拟仓库，内容取自当前工作区 */
export function setupRepo(extraFiles = {}) {
  const gh = new MockGitHub({ owner: "yuna2017", repo: "yuna-history" });
  gh.commitFiles("main", { ...snapshotWorkdir(fixtureDir), ...extraFiles }, "seed");
  globalThis.fetch = gh.wrapFetch(realFetch);
  const env = {
    GITHUB_REPO: "yuna2017/yuna-history",
    GITHUB_BRANCH: "main",
    GITHUB_TOKEN: "test-token",
    SESSION_SECRET: "test-session-secret-0123456789",
    ACCESS_CODES: ADMIN_CODE,
    AUTH_KV: new MemoryKV(),
  };
  seedIssuedCode(env.AUTH_KV, CONTRIB_CODE, { id: CONTRIB_CODE_ID });
  return { gh, env };
}

export function makeRequest(method, pathname, { body, cookie, origin = ORIGIN, headers = {} } = {}) {
  const h = new Headers(headers);
  if (origin) h.set("Origin", origin);
  if (cookie) h.set("Cookie", cookie);
  h.set("CF-Connecting-IP", headers["CF-Connecting-IP"] || "203.0.113.10");
  let payload;
  if (body !== undefined) {
    payload = typeof body === "string" ? body : JSON.stringify(body);
    if (!h.has("Content-Type")) h.set("Content-Type", "application/json");
  }
  return new Request(`${ORIGIN}${pathname}`, { method, headers: h, body: payload });
}

export async function call(env, method, pathname, opts) {
  const { handle } = await getFunctions();
  const res = await handle(makeRequest(method, pathname, opts), env);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

export async function login(env, code, displayName) {
  const res = await call(env, "POST", "/api/auth/login", { body: { code, displayName } });
  const setCookie = res.headers.get("Set-Cookie") || "";
  return { ...res, cookie: setCookie.split(";")[0] };
}

/** 最小合法 WebP 文件头 + 填充，供上传测试使用 */
export function fakeWebpDataUrl(seed = 0, size = 64) {
  const buf = Buffer.alloc(size, seed);
  buf.write("RIFF", 0, "ascii");
  buf.write("WEBP", 8, "ascii");
  return `data:image/webp;base64,${buf.toString("base64")}`;
}

export function mainFile(gh, p) {
  const buf = gh.readFile("main", p);
  return buf ? buf.toString("utf8") : null;
}

export function mainBundle(gh) {
  return JSON.parse(mainFile(gh, "public/data/timeline.bundle.json"));
}

/** 草稿分支（未创建时等同主线）上的文件 / bundle */
export function draftRef(gh) {
  return gh.refs.has("draft") ? "draft" : "main";
}

export function draftFile(gh, p) {
  const buf = gh.readFile(draftRef(gh), p);
  return buf ? buf.toString("utf8") : null;
}

export function draftBundle(gh) {
  return JSON.parse(draftFile(gh, "public/data/timeline.bundle.json"));
}

/** 以管理员身份发布草稿 */
export async function publish(env, cookie, note) {
  return call(env, "POST", "/api/draft", { cookie, body: { action: "publish", note } });
}
