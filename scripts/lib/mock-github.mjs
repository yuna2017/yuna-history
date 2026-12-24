// 本地模拟的 GitHub 仓库（REST API 子集），供本地开发服务器与测试使用。
// 只实现 functions/_shared/github.ts 用到的接口，并刻意复刻几条会影响正确性的线上行为：
//   - 更新 ref 时非快进返回 422（并发写入冲突）
//   - tree 里删除不存在的路径返回 422
//   - Contents API 的 JSON 形式对 >1MB 文件不返回 content（必须用 raw 媒体类型）
//   - PR 头提交进入目标分支后自动视为 merged
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");

function jsonRes(status, data) {
  return new Response(status === 204 ? null : JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
const notFound = () => jsonRes(404, { message: "Not Found" });
const unprocessable = (message) => jsonRes(422, { message });

/** 本地工作区里属于“存档仓库内容”的路径 */
export const ARCHIVE_PATH_RE = /^(data\/.+\.json|public\/data\/timeline\.bundle\.json|public\/assets\/photos\/.+\.(?:webp|jpg|jpeg|png))$/;

export class MockGitHub {
  constructor({ owner = "local", repo = "yuna-history", defaultBranch = "main" } = {}) {
    this.owner = owner;
    this.repo = repo;
    this.defaultBranch = defaultBranch;
    this.blobs = new Map(); // sha -> Buffer
    this.trees = new Map(); // sha -> Map(path -> blobSha)
    this.commits = new Map(); // sha -> { tree, parents, message, author, committer }
    this.refs = new Map(); // branch -> commit sha
    this.pulls = []; // { number, title, body, head, base, state, created_at, comments: [] }
    this.requestLog = [];
    /** 测试钩子：在 ref 更新前调用，可模拟并发推送 */
    this.beforeRefUpdate = null;
    /** 主线变化回调（本地开发服务器用来同步工作区文件） */
    this.onBranchUpdated = null;
  }

  // ---------- 对象存储 ----------
  putBlob(buf) {
    const sha = sha1(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf]));
    this.blobs.set(sha, buf);
    return sha;
  }

  putTree(map) {
    const sorted = [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    const sha = sha1(`tree ${JSON.stringify(sorted)}`);
    this.trees.set(sha, new Map(sorted));
    return sha;
  }

  putCommit(c) {
    const sha = sha1(`commit ${JSON.stringify(c)}:${this.commits.size}`);
    this.commits.set(sha, c);
    return sha;
  }

  /** 用一组文件直接在分支上建提交（初始化与测试准备数据用） */
  commitFiles(branch, files, message = "seed", { deletes = [] } = {}) {
    const parent = this.refs.get(branch);
    const base = parent ? new Map(this.trees.get(this.commits.get(parent).tree)) : new Map();
    for (const [p, content] of Object.entries(files)) {
      base.set(p, this.putBlob(Buffer.isBuffer(content) ? content : Buffer.from(content)));
    }
    for (const p of deletes) base.delete(p);
    const tree = this.putTree(base);
    const sha = this.putCommit({
      tree,
      parents: parent ? [parent] : [],
      message,
      author: { name: "seed", date: new Date().toISOString() },
      committer: { name: "seed", date: new Date().toISOString() },
    });
    this.setRef(branch, sha);
    return sha;
  }

  setRef(branch, sha) {
    const prev = this.refs.get(branch);
    this.refs.set(branch, sha);
    this.onBranchUpdated?.(branch, prev, sha);
  }

  resolveRef(ref) {
    if (this.refs.has(ref)) return this.refs.get(ref);
    if (this.commits.has(ref)) return ref;
    return null;
  }

  treeOf(commitSha) {
    return this.trees.get(this.commits.get(commitSha).tree);
  }

  readFile(ref, filePath) {
    const c = this.resolveRef(ref);
    if (!c) return null;
    const blob = this.treeOf(c).get(filePath);
    return blob ? this.blobs.get(blob) : null;
  }

  isAncestor(ancestor, descendant) {
    const stack = [descendant];
    const seen = new Set();
    while (stack.length) {
      const s = stack.pop();
      if (s === ancestor) return true;
      if (seen.has(s)) continue;
      seen.add(s);
      stack.push(...(this.commits.get(s)?.parents || []));
    }
    return false;
  }

  mergeBase(a, b) {
    const ancestorsA = new Set();
    const stack = [a];
    while (stack.length) {
      const s = stack.pop();
      if (ancestorsA.has(s)) continue;
      ancestorsA.add(s);
      stack.push(...(this.commits.get(s)?.parents || []));
    }
    const queue = [b];
    const seen = new Set();
    while (queue.length) {
      const s = queue.shift();
      if (ancestorsA.has(s)) return s;
      if (seen.has(s)) continue;
      seen.add(s);
      queue.push(...(this.commits.get(s)?.parents || []));
    }
    return null;
  }

  pullView(pr) {
    const baseHead = this.refs.get(pr.base);
    const merged = pr.state === "merged" || (baseHead && this.isAncestor(pr.headSha, baseHead));
    if (merged && pr.state === "open") pr.state = "merged";
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      html_url: "",
      state: pr.state === "open" ? "open" : "closed",
      merged: pr.state === "merged",
      created_at: pr.created_at,
      head: { ref: pr.head, sha: pr.headSha, repo: { full_name: `${this.owner}/${this.repo}` } },
      base: { ref: pr.base },
    };
  }

  // ---------- HTTP 入口 ----------
  /** 处理发往 api.github.com 的请求；其他域名返回 null */
  async handle(input, init = {}) {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== "api.github.com") return null;
    const method = req.method.toUpperCase();
    this.requestLog.push(`${method} ${url.pathname}${url.search}`);

    const prefix = `/repos/${this.owner}/${this.repo}/`;
    if (!url.pathname.startsWith(prefix)) return notFound();
    const rest = decodeURIComponent(url.pathname.slice(prefix.length));
    const body = method === "GET" || method === "DELETE" ? null : await req.json().catch(() => ({}));
    const raw = (req.headers.get("Accept") || "").includes("raw");
    let m;

    // refs
    if ((m = rest.match(/^git\/ref\/heads\/(.+)$/)) && method === "GET") {
      const sha = this.refs.get(m[1]);
      return sha ? jsonRes(200, { ref: `refs/heads/${m[1]}`, object: { sha, type: "commit" } }) : notFound();
    }
    if ((m = rest.match(/^git\/refs\/heads\/(.+)$/)) && method === "PATCH") {
      const current = this.refs.get(m[1]);
      if (!current) return unprocessable("Reference does not exist");
      if (!this.commits.has(body.sha)) return unprocessable("Object does not exist");
      await this.beforeRefUpdate?.(m[1]);
      const latest = this.refs.get(m[1]);
      if (!body.force && !this.isAncestor(latest, body.sha)) return unprocessable("Update is not a fast forward");
      this.setRef(m[1], body.sha);
      return jsonRes(200, { ref: `refs/heads/${m[1]}`, object: { sha: body.sha } });
    }
    if ((m = rest.match(/^git\/refs\/heads\/(.+)$/)) && method === "DELETE") {
      if (!this.refs.has(m[1])) return unprocessable("Reference does not exist");
      this.refs.delete(m[1]);
      return jsonRes(204);
    }
    if (rest === "git/refs" && method === "POST") {
      const name = String(body.ref || "").replace(/^refs\/heads\//, "");
      if (this.refs.has(name)) return unprocessable("Reference already exists");
      if (!this.commits.has(body.sha)) return unprocessable("Object does not exist");
      this.setRef(name, body.sha);
      return jsonRes(201, { ref: body.ref, object: { sha: body.sha } });
    }

    // objects
    if ((m = rest.match(/^git\/commits\/([0-9a-f]{40})$/)) && method === "GET") {
      const c = this.commits.get(m[1]);
      if (!c) return notFound();
      return jsonRes(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message });
    }
    if (rest === "git/blobs" && method === "POST") {
      const buf = Buffer.from(body.content || "", body.encoding === "base64" ? "base64" : "utf8");
      return jsonRes(201, { sha: this.putBlob(buf) });
    }
    if ((m = rest.match(/^git\/trees\/([0-9a-f]{40})$/)) && method === "GET") {
      const t = this.trees.get(m[1]);
      if (!t) return notFound();
      return jsonRes(200, {
        sha: m[1],
        truncated: false,
        tree: [...t.entries()].map(([p, sha]) => ({ path: p, type: "blob", mode: "100644", sha })),
      });
    }
    if (rest === "git/trees" && method === "POST") {
      const base = body.base_tree ? this.trees.get(body.base_tree) : new Map();
      if (!base) return unprocessable("base_tree does not exist");
      const next = new Map(base);
      for (const e of body.tree || []) {
        if (e.sha === null) {
          if (!next.has(e.path)) return unprocessable(`GitRPC::BadObjectState: ${e.path} does not exist`);
          next.delete(e.path);
        } else if (typeof e.content === "string") {
          next.set(e.path, this.putBlob(Buffer.from(e.content, "utf8")));
        } else if (this.blobs.has(e.sha)) {
          next.set(e.path, e.sha);
        } else {
          return unprocessable(`Object ${e.sha} does not exist`);
        }
      }
      return jsonRes(201, { sha: this.putTree(next) });
    }
    if (rest === "git/commits" && method === "POST") {
      if (!this.trees.has(body.tree)) return unprocessable("Tree does not exist");
      for (const p of body.parents || []) if (!this.commits.has(p)) return unprocessable("Parent does not exist");
      const sha = this.putCommit({
        tree: body.tree,
        parents: body.parents || [],
        message: body.message,
        author: body.author,
        committer: body.committer,
      });
      return jsonRes(201, { sha });
    }

    // contents
    if ((m = rest.match(/^contents\/(.+)$/)) && method === "GET") {
      const ref = url.searchParams.get("ref") || this.defaultBranch;
      const buf = this.readFile(ref, m[1]);
      if (!buf) return notFound();
      if (raw) return new Response(buf, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
      const tooLarge = buf.length > 1024 * 1024;
      return jsonRes(200, {
        path: m[1],
        size: buf.length,
        encoding: tooLarge ? "none" : "base64",
        content: tooLarge ? "" : buf.toString("base64"),
      });
    }

    // compare：只用到共同祖先
    if ((m = rest.match(/^compare\/([^.]+)\.\.\.(.+)$/)) && method === "GET") {
      const a = this.resolveRef(m[1]);
      const b = this.resolveRef(m[2]);
      if (!a || !b) return notFound();
      const base = this.mergeBase(a, b);
      return jsonRes(200, { merge_base_commit: { sha: base }, status: a === b ? "identical" : "diverged" });
    }

    // commits list（沿第一父提交）
    if (rest === "commits" && method === "GET") {
      let sha = this.resolveRef(url.searchParams.get("sha") || this.defaultBranch);
      const limit = Number(url.searchParams.get("per_page")) || 30;
      const out = [];
      while (sha && out.length < limit) {
        const c = this.commits.get(sha);
        out.push({ sha, html_url: "", commit: { message: c.message, author: c.author } });
        sha = c.parents[0];
      }
      return jsonRes(200, out);
    }

    // pulls
    if (rest === "pulls" && method === "GET") {
      const state = url.searchParams.get("state") || "open";
      const views = this.pulls.map((p) => this.pullView(p)).filter((p) => state === "all" || p.state === state);
      return jsonRes(200, views);
    }
    if (rest === "pulls" && method === "POST") {
      const headSha = this.refs.get(body.head);
      if (!headSha) return unprocessable("head does not exist");
      const pr = {
        number: this.pulls.reduce((n, p) => Math.max(n, p.number), 0) + 1,
        title: body.title,
        body: body.body,
        head: body.head,
        headSha,
        base: body.base,
        state: "open",
        created_at: new Date().toISOString(),
        comments: [],
      };
      this.pulls.push(pr);
      return jsonRes(201, { ...this.pullView(pr) });
    }
    if ((m = rest.match(/^pulls\/(\d+)$/))) {
      const pr = this.pulls.find((p) => p.number === Number(m[1]));
      if (!pr) return notFound();
      if (pr.state === "open" && this.refs.get(pr.head)) pr.headSha = this.refs.get(pr.head);
      if (method === "GET") return jsonRes(200, this.pullView(pr));
      if (method === "PATCH") {
        if (body.state === "closed" && pr.state === "open") pr.state = "closed";
        return jsonRes(200, this.pullView(pr));
      }
    }
    if ((m = rest.match(/^pulls\/(\d+)\/files$/)) && method === "GET") {
      const pr = this.pulls.find((p) => p.number === Number(m[1]));
      if (!pr) return notFound();
      const baseSha = this.mergeBase(this.refs.get(pr.base), pr.headSha);
      const before = baseSha ? this.treeOf(baseSha) : new Map();
      const after = this.treeOf(pr.headSha);
      const files = [];
      for (const [p, sha] of after) {
        if (!before.has(p)) files.push({ filename: p, status: "added", sha });
        else if (before.get(p) !== sha) files.push({ filename: p, status: "modified", sha });
      }
      for (const [p, sha] of before) if (!after.has(p)) files.push({ filename: p, status: "removed", sha });
      return jsonRes(200, files);
    }
    if ((m = rest.match(/^issues\/(\d+)\/comments$/)) && method === "POST") {
      const pr = this.pulls.find((p) => p.number === Number(m[1]));
      if (!pr) return notFound();
      pr.comments.push(body.body);
      return jsonRes(201, { id: pr.comments.length });
    }

    return jsonRes(404, { message: `mock-github: unsupported ${method} ${rest}` });
  }

  /** 返回一个包装过的 fetch：GitHub 请求走模拟仓库，其余走原始 fetch */
  wrapFetch(originalFetch) {
    return async (input, init) => {
      const handled = await this.handle(input, init);
      return handled || originalFetch(input, init);
    };
  }

  // ---------- 本地持久化 ----------
  toJSON() {
    return {
      owner: this.owner,
      repo: this.repo,
      defaultBranch: this.defaultBranch,
      blobs: [...this.blobs].map(([k, v]) => [k, v.toString("base64")]),
      trees: [...this.trees].map(([k, v]) => [k, [...v]]),
      commits: [...this.commits],
      refs: [...this.refs],
      pulls: this.pulls,
    };
  }

  static fromJSON(data) {
    const gh = new MockGitHub(data);
    gh.blobs = new Map(data.blobs.map(([k, v]) => [k, Buffer.from(v, "base64")]));
    gh.trees = new Map(data.trees.map(([k, v]) => [k, new Map(v)]));
    gh.commits = new Map(data.commits);
    gh.refs = new Map(data.refs);
    gh.pulls = data.pulls || [];
    return gh;
  }
}

/** 读取工作区里的存档文件（相对路径 -> Buffer） */
export function snapshotWorkdir(rootDir) {
  const files = {};
  const visit = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) visit(full);
      else {
        const rel = path.relative(rootDir, full).split(path.sep).join("/");
        if (ARCHIVE_PATH_RE.test(rel)) files[rel] = fs.readFileSync(full);
      }
    }
  };
  visit(path.join(rootDir, "data"));
  visit(path.join(rootDir, "public", "data"));
  visit(path.join(rootDir, "public", "assets", "photos"));
  return files;
}

/** 把主线的 tree 变化写回工作区（只动存档路径） */
export function materializeTree(gh, rootDir, prevCommit, nextCommit) {
  const before = prevCommit ? gh.treeOf(prevCommit) : new Map();
  const after = gh.treeOf(nextCommit);
  for (const [p, sha] of after) {
    if (!ARCHIVE_PATH_RE.test(p) || before.get(p) === sha) continue;
    const target = path.join(rootDir, ...p.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, gh.blobs.get(sha));
  }
  for (const p of before.keys()) {
    if (after.has(p) || !ARCHIVE_PATH_RE.test(p)) continue;
    fs.rmSync(path.join(rootDir, ...p.split("/")), { force: true });
  }
}
