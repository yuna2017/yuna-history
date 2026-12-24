// 在 Node 里直接运行 functions/ 下的 Pages Functions（本地开发服务器与测试共用）。
// 做法与 yuna.team-new 的测试一致：用 TypeScript 把源码逐个转译成 .mjs 放进临时目录，
// 再按 Cloudflare Pages 的文件路由规则（index / [param] / [[catchall]]）分发请求。
// 这样本地跑的就是线上同一份代码，不再维护第二套接口实现。
import fs from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

async function transpileTree(functionsDir) {
  const outDir = await mkdtemp(path.join(os.tmpdir(), "yuna-history-functions-"));
  for (const file of walk(functionsDir)) {
    const rel = path.relative(functionsDir, file);
    let output = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
      fileName: file,
    }).outputText;
    output = output.replace(/(from\s*["'])(\.{1,2}\/[^"']+)(["'])/g, (_, a, spec, b) => `${a}${spec}.mjs${b}`);
    const target = path.join(outDir, rel.replace(/\.ts$/, ".mjs"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, output);
  }
  return outDir;
}

function routeFromFile(rel) {
  const segs = rel.replace(/\.ts$/, "").split(path.sep);
  if (segs[segs.length - 1] === "index") segs.pop();
  return segs.map((s) => {
    let m = s.match(/^\[\[(\w+)\]\]$/);
    if (m) return { kind: "catchall", name: m[1] };
    m = s.match(/^\[(\w+)\]$/);
    if (m) return { kind: "param", name: m[1] };
    return { kind: "static", value: s };
  });
}

function matchRoute(route, parts) {
  const params = {};
  for (let i = 0; i < route.length; i++) {
    const seg = route[i];
    if (seg.kind === "catchall") {
      if (i >= parts.length) return null;
      params[seg.name] = parts.slice(i);
      return params;
    }
    if (i >= parts.length) return null;
    if (seg.kind === "static" && seg.value !== parts[i]) return null;
    if (seg.kind === "param") params[seg.name] = parts[i];
  }
  return route.length === parts.length ? params : null;
}

// 静态段优先、单参数次之、catch-all 最后（与 Pages 的匹配优先级一致）
function routeScore(route) {
  return route.map((s) => (s.kind === "static" ? "0" : s.kind === "param" ? "1" : "2")).join("");
}

/**
 * 加载 functions/ 并返回 handle(request, env)。
 * 只路由带 onRequest* 导出的文件，_shared 等下划线目录不参与路由。
 */
export async function loadPagesFunctions(rootDir) {
  const functionsDir = path.join(rootDir, "functions");
  const outDir = await transpileTree(functionsDir);
  const routes = [];
  for (const file of walk(functionsDir)) {
    const rel = path.relative(functionsDir, file);
    if (rel.split(path.sep).some((s) => s.startsWith("_"))) continue;
    const mod = await import(pathToFileURL(path.join(outDir, rel.replace(/\.ts$/, ".mjs"))).href);
    routes.push({ pattern: routeFromFile(rel), mod, rel });
  }
  routes.sort((a, b) => (routeScore(a.pattern) < routeScore(b.pattern) ? -1 : 1));

  async function importShared(name) {
    return import(pathToFileURL(path.join(outDir, "_shared", `${name}.mjs`)).href);
  }

  /**
   * @param {Request} request
   * @param {Record<string, unknown>} env
   * @returns {Promise<Response | null>} 没有匹配的函数时返回 null（交给静态资源）
   */
  async function handle(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    for (const r of routes) {
      const params = matchRoute(r.pattern, parts);
      if (!params) continue;
      const method = request.method.toUpperCase();
      const name = `onRequest${method[0]}${method.slice(1).toLowerCase()}`;
      const fn = r.mod[name] || r.mod.onRequest;
      if (!fn) {
        return new Response(JSON.stringify({ ok: false, error: `Method ${method} not allowed` }), {
          status: 405,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      const pending = [];
      const res = await fn({
        request,
        env,
        params,
        data: {},
        waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})),
        next: async () => new Response("Not Found", { status: 404 }),
        functionPath: url.pathname,
      });
      await Promise.all(pending);
      return res;
    }
    return null;
  }

  return { handle, importShared, outDir, routes: routes.map((r) => r.rel) };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

/** 模拟 Pages 的 env.ASSETS：从 public/ 读取静态文件 */
export function createAssetsBinding(publicDir) {
  const root = path.resolve(publicDir);
  return {
    async fetch(input) {
      const url = new URL(typeof input === "string" ? input : input.url);
      let rel;
      try {
        rel = decodeURIComponent(url.pathname);
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      if (rel.endsWith("/")) rel += "index.html";
      const target = path.resolve(root, "." + rel);
      if (!target.startsWith(root + path.sep)) return new Response("Forbidden", { status: 403 });
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(fs.readFileSync(target), {
        status: 200,
        headers: {
          "Content-Type": MIME[path.extname(target).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "no-cache",
        },
      });
    },
  };
}
