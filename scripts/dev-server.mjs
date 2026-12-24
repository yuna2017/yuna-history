// 零配置本地全栈预览：直接运行 functions/ 里的线上代码。
//
// - .dev.vars 未填 GITHUB_TOKEN：使用本地模拟 GitHub 仓库（scripts/lib/mock-github.mjs）。
//   主线的每次提交都会同步写回工作区的 data/、public/data/、public/assets/photos/，
//   投稿分支与 PR 队列保存在 .local-archive/mock-github.json。
// - 填了 GITHUB_TOKEN：直连真实 GitHub 仓库（请使用测试仓库）。
//
// 热更新：
// - 前端（public/ 下的 HTML/CSS/JS）改动后，浏览器通过 /__dev/livereload（SSE）自动刷新；
//   public/data/ 与 public/assets/photos/ 是存档数据，不触发刷新。
// - 后端（functions/、scripts/）改动由 npm run dev:watch（node --watch-path）重启进程，
//   浏览器的 SSE 断开重连后同样自动刷新。
// - LIVE_RELOAD=0 关闭。
//
// 需要在真实 workerd 运行时里调试时用 npm run dev:cf（wrangler pages dev）。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildTimelineBundle } from "./build-bundle.mjs";
import { createAssetsBinding, loadPagesFunctions } from "./lib/functions-runtime.mjs";
import { MockGitHub, materializeTree, snapshotWorkdir } from "./lib/mock-github.mjs";
import { MemoryKV } from "./lib/memory-kv.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");
const localArchiveDir = path.join(rootDir, ".local-archive");
const mockStatePath = path.join(localArchiveDir, "mock-github.json");
const kvStatePath = path.join(localArchiveDir, "auth-kv.json");

const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || "127.0.0.1";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const LIVE_RELOAD = process.env.LIVE_RELOAD !== "0";
const LIVE_RELOAD_PATH = "/__dev/livereload";
const LIVE_RELOAD_IGNORE = [path.join(publicDir, "data") + path.sep, path.join(publicDir, "assets", "photos") + path.sep];

// 页面连上后记下进程启动时间；重连时发现进程换了（后端热重启）也刷新
const bootId = String(Date.now());
const liveClients = new Set();

const LIVE_RELOAD_SNIPPET = `<script>
(() => {
  let boot = null;
  const connect = () => {
    const es = new EventSource("${LIVE_RELOAD_PATH}");
    es.addEventListener("hello", (e) => {
      if (boot && boot !== e.data) location.reload();
      boot = e.data;
    });
    es.addEventListener("reload", () => location.reload());
    es.onerror = () => { es.close(); setTimeout(connect, 800); };
  };
  connect();
})();
</script>`;

function broadcastReload(file) {
  for (const res of liveClients) res.write(`event: reload\ndata: ${file}\n\n`);
}

if (LIVE_RELOAD) {
  let timer = null;
  let lastFile = "";
  fs.watch(publicDir, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const full = path.join(publicDir, filename.toString());
    if (LIVE_RELOAD_IGNORE.some((dir) => full.startsWith(dir))) return;
    lastFile = filename.toString();
    clearTimeout(timer);
    timer = setTimeout(() => {
      console.log(`[livereload] ${lastFile}`);
      broadcastReload(lastFile);
    }, 120);
  });
}

function handleLiveReload(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  res.write(`retry: 800\nevent: hello\ndata: ${bootId}\n\n`);
  liveClients.add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 25000);
  req.on("close", () => {
    clearInterval(ping);
    liveClients.delete(res);
  });
}

function loadDotVars() {
  const vars = {};
  const file = path.join(rootDir, ".dev.vars");
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
        val = val.slice(1, -1);
      }
      vars[key] = val;
    }
  }
  return vars;
}

function readWranglerVars() {
  // 只解析 [vars] 段里的简单 KEY = "value"，与线上公开变量保持一致
  const file = path.join(rootDir, "wrangler.toml");
  const vars = {};
  if (!fs.existsSync(file)) return vars;
  let inVars = false;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith("[")) inVars = t === "[vars]";
    else if (inVars) {
      const m = t.match(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"/);
      if (m) vars[m[1]] = m[2];
    }
  }
  return vars;
}

const env = { ...readWranglerVars(), ...loadDotVars() };
for (const key of Object.keys(env)) {
  if (process.env[key]) env[key] = process.env[key];
}

if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 16) {
  env.SESSION_SECRET = "local-dev-session-secret-yuna-history-2027";
}
if (!env.ACCESS_CODES) {
  env.ACCESS_CODES = JSON.stringify([
    { code: "yuna-admin-demo", name: "协会管理员", allowCustomName: true, label: "管理员安全码（本地演示）" },
  ]);
}
env.ASSETS = createAssetsBinding(publicDir);

// 投稿码与登录限流用的 KV：本地用内存实现，落盘到 .local-archive/auth-kv.json，重启后签发的投稿码仍有效
{
  let entries = [];
  try {
    entries = JSON.parse(fs.readFileSync(kvStatePath, "utf8"));
  } catch {
    entries = [];
  }
  const kv = new MemoryKV(entries);
  kv.onChange = () => {
    fs.mkdirSync(localArchiveDir, { recursive: true });
    fs.writeFileSync(kvStatePath, JSON.stringify(kv));
  };
  env.AUTH_KV = kv;
}

const useMock = !env.GITHUB_TOKEN;
let mock = null;

function saveMockState() {
  fs.mkdirSync(localArchiveDir, { recursive: true });
  fs.writeFileSync(mockStatePath, JSON.stringify(mock.toJSON()));
}

if (useMock) {
  env.GITHUB_TOKEN = "local-mock-token";
  env.GITHUB_REPO = "local/yuna-history";
  env.GITHUB_BRANCH = "main";
  env.DEV_MOCK_GITHUB = "1";

  // 工作区里手工改过 data/ 时，先按 CI 的做法重建 bundle
  buildTimelineBundle(rootDir);

  if (fs.existsSync(mockStatePath)) {
    try {
      mock = MockGitHub.fromJSON(JSON.parse(fs.readFileSync(mockStatePath, "utf8")));
    } catch {
      mock = null;
    }
  }
  const files = snapshotWorkdir(rootDir);
  if (!mock || !mock.refs.get("main")) {
    mock = new MockGitHub({ owner: "local", repo: "yuna-history" });
    mock.commitFiles("main", files, "chore(local): 初始化本地模拟存档");
  } else {
    // 工作区与模拟主线不一致（手工编辑、切换分支等）：以工作区为准补一个提交
    const tree = mock.treeOf(mock.refs.get("main"));
    const changed = Object.entries(files).filter(([p, buf]) => {
      const sha = tree.get(p);
      return !sha || !mock.blobs.get(sha)?.equals(buf);
    });
    const removed = [...tree.keys()].filter((p) => !(p in files));
    if (changed.length || removed.length) {
      mock.commitFiles("main", Object.fromEntries(changed), "chore(local): 同步工作区改动", { deletes: removed });
    }
  }
  mock.onBranchUpdated = (branch, prev, next) => {
    if (branch === "main" && prev && next) materializeTree(mock, rootDir, prev, next);
  };
  saveMockState();
  globalThis.fetch = mock.wrapFetch(globalThis.fetch.bind(globalThis));
}

const functions = await loadPagesFunctions(rootDir);

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("请求体过大"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function toWebRequest(req) {
  const url = `http://${req.headers.host || `${HOST}:${PORT}`}${req.url || "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  headers.set("CF-Connecting-IP", req.socket.remoteAddress || "127.0.0.1");
  const method = (req.method || "GET").toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : await readRequestBody(req);
  return new Request(url, { method, headers, body });
}

async function sendWebResponse(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => {
    if (k !== "set-cookie") headers[k] = v;
  });
  const cookies = response.headers.getSetCookie?.() || [];
  if (cookies.length) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
}

const server = http.createServer(async (req, res) => {
  if (LIVE_RELOAD && req.url === LIVE_RELOAD_PATH) {
    handleLiveReload(req, res);
    return;
  }
  try {
    const request = await toWebRequest(req);
    const pathname = new URL(request.url).pathname;
    let response = pathname.startsWith("/api/") ? await functions.handle(request, env) : null;
    if (!response) {
      response = pathname.startsWith("/api/")
        ? new Response(JSON.stringify({ ok: false, error: `未知接口：${request.method} ${pathname}` }), {
            status: 404,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          })
        : await env.ASSETS.fetch(request);
      if (LIVE_RELOAD && (response.headers.get("Content-Type") || "").startsWith("text/html")) {
        const html = (await response.text()).replace(/<\/body>/i, `${LIVE_RELOAD_SNIPPET}</body>`);
        response = new Response(html, { status: response.status, headers: response.headers });
      }
    }
    if (useMock && request.method !== "GET") saveMockState();
    await sendWebResponse(res, response);
  } catch (err) {
    res.writeHead(err.status || 500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: err.message || "服务器错误" }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`YUNA History 本地全栈预览：http://${HOST}:${PORT}`);
  console.log(
    useMock
      ? "存档模式：本地模拟 GitHub（主线提交写回 data/ 与 public/，投稿 PR 存于 .local-archive/）"
      : `存档模式：直连 GitHub ${env.GITHUB_REPO}（${env.GITHUB_BRANCH || "main"}）`,
  );
  console.log(`已加载 ${functions.routes.length} 个接口文件${LIVE_RELOAD ? " · 前端热刷新已开启" : ""}`);
  if (HOST === "0.0.0.0" || HOST === "::") {
    console.log("注意：正在监听所有网卡，局域网内任何人都能访问本预览并用安全码登录写入本地存档。");
  }
});
