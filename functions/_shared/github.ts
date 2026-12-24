import type { Env, EventItem, GalleryItem, PendingPhotoUpload, TimelineBundle } from "./types";
import { HttpError, MAX_PENDING_PHOTOS } from "./http";
import {
  canonicalBundle,
  canonicalJson,
  normalizeGalleryInput,
  MAX_EVENT_PHOTOS,
  normalizeEventInput,
  sortEventsChronologically,
  validateBundleIntegrity,
  validatePendingPhoto,
} from "./validate";

export interface GitHubConfig {
  owner: string;
  repo: string;
  /** 主线（访客看到的内容） */
  branch: string;
  /** 草稿分支：管理员的改动先写在这里，发布时合成一个提交进主线 */
  draftBranch: string;
  token: string;
  authorName: string;
  authorEmail: string;
}

/**
 * 待写入的文件。三选一：
 * - encoding "utf-8"：文本内容直接内联进 tree（省一次 blob 请求）
 * - encoding "base64"：二进制内容先建 blob
 * - sha：直接复用仓库里已有的 blob（合并投稿时复用 PR 分支上的照片）
 */
export interface FileUpsert {
  path: string;
  content?: string;
  encoding?: "utf-8" | "base64";
  sha?: string;
}

export interface CommitResult {
  sha: string;
  url: string;
  branch: string;
  message: string;
}

export interface PrResult {
  number: number;
  url: string;
  branch: string;
  title: string;
}

const BUNDLE_REPO_PATH = "public/data/timeline.bundle.json";
const BRANCHES_REPO_PATH = "data/branches.json";
const META_REPO_PATH = "data/meta.json";
export const PHOTO_REPO_PREFIX = "public/assets/photos/";
const MEDIA_URL_PREFIX = "/api/media/";
const SUBMIT_BRANCH_PREFIX = "submit/";

/** 投稿 PR 允许包含的文件 */
const PR_EVENT_PATH_RE = /^data\/events\/([a-z0-9][a-z0-9_-]{1,63})\.json$/;
const PR_PHOTO_PATH_RE = /^public\/assets\/photos\/\d{4}\/[a-z0-9][a-z0-9_-]*-[0-9a-f]{8}\.(?:webp|jpg|png)$/;
/** 媒体相对路径：年份目录 / 文件名 */
export const MEDIA_REL_PATH_RE = /^\d{4}\/[a-z0-9][a-z0-9_-]*-[0-9a-f]{8}\.(?:webp|jpg|png)$/;

const MUTATE_MAX_ATTEMPTS = 3;

export function getGitHubConfig(env: Env): GitHubConfig | null {
  const token = (env.GITHUB_TOKEN || "").trim();
  const repoFull = (env.GITHUB_REPO || "").trim();
  if (!token || !repoFull || !repoFull.includes("/")) return null;
  const [owner, repo] = repoFull.split("/", 2);
  if (!owner || !repo) return null;
  return {
    owner,
    repo,
    branch: (env.GITHUB_BRANCH || "main").trim() || "main",
    draftBranch: (env.GITHUB_DRAFT_BRANCH || "draft").trim() || "draft",
    token,
    authorName: (env.GITHUB_COMMIT_AUTHOR_NAME || "YUNA History Bot").trim(),
    authorEmail: (env.GITHUB_COMMIT_AUTHOR_EMAIL || "history-bot@yuna.team").trim(),
  };
}

export function requireGitHubConfig(env: Env): GitHubConfig {
  const cfg = getGitHubConfig(env);
  if (!cfg) {
    throw new HttpError(
      503,
      "服务端尚未配置 GitHub 存档参数（GITHUB_REPO 与 GITHUB_TOKEN）。为确保所有修改均在 GitHub 存档，当前禁止写入。",
    );
  }
  return cfg;
}

export function repoPath(cfg: GitHubConfig): string {
  return `/repos/${cfg.owner}/${cfg.repo}`;
}

export function encodePath(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}

export async function ghRequest(
  cfg: GitHubConfig,
  method: string,
  endpoint: string,
  body?: unknown,
  accept = "application/vnd.github+json",
): Promise<Response> {
  return fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "yuna-history-cfpages/2.1",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function toGitHubError(res: Response): Promise<HttpError> {
  const errText = await res.text().catch(() => "");
  let msg = `GitHub API 请求失败 (HTTP ${res.status})`;
  try {
    const parsed = JSON.parse(errText);
    if (parsed?.message) msg = `GitHub API: ${parsed.message}`;
  } catch {
    // ignore
  }
  // 422 多为 ref 非快进（并发写入）或 ref 已存在，统一按冲突处理
  const status = res.status === 404 ? 404 : res.status === 409 || res.status === 422 ? 409 : 502;
  return new HttpError(status, msg);
}

export async function ghFetch<T>(
  cfg: GitHubConfig,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<T> {
  const res = await ghRequest(cfg, method, endpoint, body);
  if (!res.ok) throw await toGitHubError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * 以 raw 媒体类型读取文本文件（不受 Contents API 1MB 的 content 字段限制，上限 100MB）。
 * 文件不存在时返回 null。
 */
export async function ghReadText(cfg: GitHubConfig, path: string, ref: string): Promise<string | null> {
  const res = await ghRequest(
    cfg,
    "GET",
    `${repoPath(cfg)}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`,
    undefined,
    "application/vnd.github.raw+json",
  );
  if (res.status === 404) return null;
  if (!res.ok) throw await toGitHubError(res);
  return res.text();
}

export async function getBranchHead(cfg: GitHubConfig, branch: string): Promise<string> {
  const ref = await ghFetch<{ object: { sha: string } }>(
    cfg,
    "GET",
    `${repoPath(cfg)}/git/ref/heads/${encodePath(branch)}`,
  );
  return ref.object.sha;
}

async function shortHashBase64(b64: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(b64));
  const arr = Array.from(new Uint8Array(buf).slice(0, 4));
  return arr.map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 读取 GitHub 仓库当前主线上的 timeline.bundle.json 与 HEAD SHA
 */
export async function loadBundleFromGitHub(
  env: Env,
): Promise<{ bundle: TimelineBundle; headSha: string }> {
  const cfg = requireGitHubConfig(env);
  const headSha = await getBranchHead(cfg, cfg.branch);
  return { bundle: await loadBundleAt(cfg, headSha), headSha };
}

/** 读取某个提交上的 bundle */
export async function loadBundleAt(cfg: GitHubConfig, commitSha: string): Promise<TimelineBundle> {
  const text = await ghReadText(cfg, BUNDLE_REPO_PATH, commitSha);
  if (text === null) {
    throw new HttpError(500, `GitHub 仓库缺少 ${BUNDLE_REPO_PATH}`);
  }
  const bundle = JSON.parse(text) as TimelineBundle;
  if (!Array.isArray(bundle.gallery)) bundle.gallery = [];
  return bundle;
}

/** 草稿分支的 HEAD；分支不存在时从主线 HEAD 创建 */
export async function ensureDraftHead(cfg: GitHubConfig): Promise<string> {
  try {
    return await getBranchHead(cfg, cfg.draftBranch);
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 404) throw err;
  }
  const mainHead = await getBranchHead(cfg, cfg.branch);
  try {
    await ghFetch(cfg, "POST", `${repoPath(cfg)}/git/refs`, {
      ref: `refs/heads/${cfg.draftBranch}`,
      sha: mainHead,
    });
    return mainHead;
  } catch (err) {
    // 另一个请求刚好也在创建
    if (err instanceof HttpError && err.status === 409) return getBranchHead(cfg, cfg.draftBranch);
    throw err;
  }
}

/** 管理员看到的内容：草稿分支上的 bundle */
export async function loadDraftBundle(env: Env): Promise<{ bundle: TimelineBundle; headSha: string }> {
  const cfg = requireGitHubConfig(env);
  const headSha = await ensureDraftHead(cfg);
  return { bundle: await loadBundleAt(cfg, headSha), headSha };
}

/** 站内照片地址 /api/media/<rel> 对应的仓库路径；外链照片返回 null */
export function photoRepoPathFromSrc(src: string): string | null {
  if (!src.startsWith(MEDIA_URL_PREFIX)) return null;
  const rel = src.slice(MEDIA_URL_PREFIX.length).split(/[?#]/)[0];
  if (!MEDIA_REL_PATH_RE.test(rel)) return null;
  return `${PHOTO_REPO_PREFIX}${rel}`;
}

/** 节点与照片墙引用的全部站内照片（判断哪些照片已无人引用、可以删除） */
export function referencedPhotoPaths(bundle: TimelineBundle): Set<string> {
  const out = new Set<string>();
  const add = (src: string | undefined) => {
    const repo = photoRepoPathFromSrc(src || "");
    if (repo) out.add(repo);
  };
  for (const ev of bundle.events || []) {
    for (const p of ev.photos || []) add(p.src);
  }
  for (const g of bundle.gallery || []) add(g.src);
  return out;
}

/**
 * 把待上传的照片转成 GitHub FileUpsert，并把 /api/media/... 地址回填进事件对象
 */
export async function preparePhotoUpserts(
  event: EventItem,
  pendingPhotos: PendingPhotoUpload[] = [],
): Promise<{ event: EventItem; photoUpserts: FileUpsert[] }> {
  if (!Array.isArray(pendingPhotos) || !pendingPhotos.length) {
    return { event, photoUpserts: [] };
  }
  if (pendingPhotos.length > MAX_PENDING_PHOTOS) {
    throw new HttpError(400, `单次提交最多附加 ${MAX_PENDING_PHOTOS} 张照片。`);
  }
  const existingCount = (event.photos || []).length;
  if (existingCount + pendingPhotos.length > MAX_EVENT_PHOTOS) {
    throw new HttpError(400, `单个节点最多保存 ${MAX_EVENT_PHOTOS} 张照片（当前已有 ${existingCount} 张）。`);
  }

  const photoUpserts: FileUpsert[] = [];
  const nextPhotos = [...(event.photos || [])];
  const yearDir = String(event.year || new Date().getUTCFullYear());

  for (const raw of pendingPhotos) {
    const decoded = validatePendingPhoto(raw);
    const hash = await shortHashBase64(decoded.base64);
    const relMediaPath = `${yearDir}/${event.id}-${hash}.${decoded.ext}`;
    const repoFile = `${PHOTO_REPO_PREFIX}${relMediaPath}`;
    if (photoUpserts.some((u) => u.path === repoFile)) continue; // 同一张图重复选择

    photoUpserts.push({
      path: repoFile,
      content: decoded.base64,
      encoding: "base64",
    });

    nextPhotos.push({
      src: `${MEDIA_URL_PREFIX}${relMediaPath}`,
      caption: decoded.caption || event.title,
      credit: decoded.credit || "",
    });
  }

  return {
    event: { ...event, photos: nextPhotos },
    photoUpserts,
  };
}

/**
 * 原子多文件提交到指定分支（Git Data API: blobs -> tree -> commit -> ref）。
 * ref 更新不使用 force，若分支在此期间被别人推进，GitHub 返回 422（这里映射为 409）。
 */
export async function commitAtomicToBranch(
  cfg: GitHubConfig,
  opts: {
    branch: string;
    baseCommitSha?: string;
    /** 额外父提交（合并投稿时传入 PR 头提交，GitHub 会自动把 PR 标记为已合并） */
    extraParents?: string[];
    message: string;
    actorName: string;
    upserts: FileUpsert[];
    deletes?: string[];
    /** 重试之间复用已上传的二进制 blob：content -> sha */
    blobCache?: Map<string, string>;
  },
): Promise<CommitResult> {
  const parentSha = opts.baseCommitSha || (await getBranchHead(cfg, opts.branch));

  const parentCommit = await ghFetch<{ sha: string; tree: { sha: string } }>(
    cfg,
    "GET",
    `${repoPath(cfg)}/git/commits/${parentSha}`,
  );

  const treeEntries: Array<{
    path: string;
    mode: string;
    type: string;
    sha?: string | null;
    content?: string;
  }> = [];

  for (const file of opts.upserts) {
    if (file.sha) {
      treeEntries.push({ path: file.path, mode: "100644", type: "blob", sha: file.sha });
      continue;
    }
    if ((file.encoding || "utf-8") === "utf-8") {
      treeEntries.push({ path: file.path, mode: "100644", type: "blob", content: file.content || "" });
      continue;
    }
    const content = file.content || "";
    let blobSha = opts.blobCache?.get(content);
    if (!blobSha) {
      const blob = await ghFetch<{ sha: string }>(cfg, "POST", `${repoPath(cfg)}/git/blobs`, {
        content,
        encoding: "base64",
      });
      blobSha = blob.sha;
      opts.blobCache?.set(content, blobSha);
    }
    treeEntries.push({ path: file.path, mode: "100644", type: "blob", sha: blobSha });
  }

  const upsertPaths = new Set(opts.upserts.map((u) => u.path));
  const wantDeletes = [...new Set(opts.deletes || [])].filter((p) => !upsertPaths.has(p));
  if (wantDeletes.length) {
    // 删除不存在的路径会让 GitHub 拒绝整个 tree，先按基线树过滤
    const baseTree = await ghFetch<{ tree: Array<{ path: string; type: string }>; truncated?: boolean }>(
      cfg,
      "GET",
      `${repoPath(cfg)}/git/trees/${parentCommit.tree.sha}?recursive=1`,
    );
    const existing = new Set(baseTree.tree.filter((t) => t.type === "blob").map((t) => t.path));
    for (const delPath of wantDeletes) {
      if (!existing.has(delPath)) continue;
      treeEntries.push({ path: delPath, mode: "100644", type: "blob", sha: null });
    }
  }

  const newTree = await ghFetch<{ sha: string }>(cfg, "POST", `${repoPath(cfg)}/git/trees`, {
    base_tree: parentCommit.tree.sha,
    tree: treeEntries,
  });

  const now = new Date().toISOString();
  const commit = await ghFetch<{ sha: string }>(cfg, "POST", `${repoPath(cfg)}/git/commits`, {
    message: opts.message,
    tree: newTree.sha,
    parents: [parentSha, ...(opts.extraParents || [])],
    author: {
      name: opts.actorName || cfg.authorName,
      email: cfg.authorEmail,
      date: now,
    },
    committer: {
      name: cfg.authorName,
      email: cfg.authorEmail,
      date: now,
    },
  });

  await ghFetch(cfg, "PATCH", `${repoPath(cfg)}/git/refs/heads/${encodePath(opts.branch)}`, {
    sha: commit.sha,
    force: false,
  });

  return {
    sha: commit.sha,
    url: `https://github.com/${cfg.owner}/${cfg.repo}/commit/${commit.sha}`,
    branch: opts.branch,
    message: opts.message,
  };
}

/**
 * 管理员写入草稿：读取草稿上的最新 bundle -> 应用变更 -> 校验拓扑 -> 单次原子提交（拆片 + 照片 + bundle）。
 * 不再被任何节点或照片墙引用的站内照片会在同一次提交里删除。遇到并发冲突最多重试 3 次。
 * 访客看不到草稿，发布（draft.ts 的 publishDraft）后才进入主线。
 */
export async function mutateDraft(
  env: Env,
  opts: {
    actorName: string;
    message: string;
    apply: (bundle: TimelineBundle) => Promise<{
      nextBundle: TimelineBundle;
      upserts: FileUpsert[];
      deletes?: string[];
    }>;
  },
): Promise<{ bundle: TimelineBundle; commit: CommitResult }> {
  const cfg = requireGitHubConfig(env);
  const blobCache = new Map<string, string>();

  for (let attempt = 1; attempt <= MUTATE_MAX_ATTEMPTS; attempt += 1) {
    const { bundle, headSha } = await loadDraftBundle(env);
    const applied = await opts.apply(bundle);
    const nextBundle = canonicalBundle(applied.nextBundle);
    const { upserts, deletes } = applied;
    validateBundleIntegrity(nextBundle);

    const stillUsed = referencedPhotoPaths(nextBundle);
    const orphanPhotos = [...referencedPhotoPaths(bundle)].filter((p) => !stillUsed.has(p));

    const allUpserts: FileUpsert[] = [
      ...upserts,
      {
        path: BUNDLE_REPO_PATH,
        content: JSON.stringify(nextBundle, null, 2) + "\n",
        encoding: "utf-8",
      },
    ];

    try {
      const commit = await commitAtomicToBranch(cfg, {
        branch: cfg.draftBranch,
        baseCommitSha: headSha,
        message: opts.message,
        actorName: opts.actorName,
        upserts: allUpserts,
        deletes: [...(deletes || []), ...orphanPhotos],
        blobCache,
      });
      return { bundle: nextBundle, commit };
    } catch (err) {
      if (attempt < MUTATE_MAX_ATTEMPTS && err instanceof HttpError && err.status === 409) {
        continue;
      }
      if (err instanceof HttpError && err.status === 409) {
        throw new HttpError(409, "并发保存冲突，请刷新页面后重试。");
      }
      throw err;
    }
  }

  throw new HttpError(409, "并发保存冲突，请刷新页面后重试。");
}

function prMetaComment(meta: Record<string, unknown>): string {
  // JSON 里的 -- 与 > 转义，保证 HTML 注释不会被标题等字段提前闭合
  const safe = JSON.stringify(meta).replace(/-/g, "\\u002d").replace(/>/g, "\\u003e");
  return `<!-- yuna-history-pr:${safe} -->`;
}

function parsePrMeta(body: string | undefined | null): Record<string, string> {
  const m = String(body || "").match(/<!--\s*yuna-history-pr:(\{[\s\S]*?\})\s*-->/);
  if (!m) return {};
  try {
    return JSON.parse(m[1]);
  } catch {
    return {};
  }
}

/**
 * 投稿者提交流程：切新分支 submit/<ts>-<slug> -> 提交事件 JSON + 照片 -> 创建 GitHub PR
 */
export async function submitEventAsPullRequest(
  env: Env,
  opts: {
    actorName: string;
    action: "create" | "update";
    event: EventItem;
    pendingPhotos?: PendingPhotoUpload[];
  },
): Promise<PrResult> {
  const cfg = requireGitHubConfig(env);
  const { bundle, headSha } = await loadBundleFromGitHub(env);

  const existing = bundle.events.find((e) => e.id === opts.event.id) || null;
  const exists = Boolean(existing);
  if (opts.action === "create" && exists) {
    throw new HttpError(409, `事件 id "${opts.event.id}" 已存在，请更换 id。`);
  }
  if (opts.action === "update" && !exists) {
    throw new HttpError(404, `未找到事件节点 "${opts.event.id}"。`);
  }

  // 先在内存里校验合并后的拓扑合法性，避免提交脏 PR
  const prepared = await preparePhotoUpserts(opts.event, opts.pendingPhotos);
  const candidateEvents =
    opts.action === "create"
      ? [...bundle.events, prepared.event]
      : bundle.events.map((e) => (e.id === prepared.event.id ? prepared.event : e));
  validateBundleIntegrity({ ...bundle, events: candidateEvents });

  const verb = opts.action === "create" ? "新增节点" : "编辑节点";
  return openSubmissionPr(cfg, {
    headSha,
    slug: prepared.event.id,
    actorName: opts.actorName,
    commitMessage: `submit(timeline): ${verb} ${prepared.event.date} ${prepared.event.title} (by ${opts.actorName})`,
    upserts: [
      {
        path: `data/events/${prepared.event.id}.json`,
        content: JSON.stringify(prepared.event, null, 2) + "\n",
        encoding: "utf-8",
      },
      ...prepared.photoUpserts,
    ],
    title: `[投稿] ${verb}：${prepared.event.date} ${prepared.event.title}`,
    bodyLines: [
      `- **操作类型**：${verb}`,
      `- **节点 ID**：\`${prepared.event.id}\``,
      `- **日期 / 届次**：${prepared.event.date}${prepared.event.term ? ` · ${prepared.event.term}` : ""}`,
      `- **所属分支**：\`${prepared.event.branch}\`（\`${prepared.event.kind || "milestone"}\`）`,
      `- **附带照片**：${prepared.photoUpserts.length} 张`,
      ``,
      `### 摘要`,
      prepared.event.summary || "（无摘要）",
    ],
    meta: {
      kind: "event",
      action: opts.action,
      eventId: prepared.event.id,
      title: prepared.event.title,
      branch: prepared.event.branch,
      date: prepared.event.date,
      photoCount: prepared.photoUpserts.length,
      // 所改节点在投稿时的版本，审核时用来提示“投稿后又被改过”
      ...(existing ? { baseHash: await eventFingerprint(existing) } : {}),
    },
  });
}

/** 投稿的公共流程：从主线切 submit/ 分支 → 一次提交写入文件 → 开 PR（失败时清理分支） */
async function openSubmissionPr(
  cfg: GitHubConfig,
  opts: {
    headSha: string;
    slug: string;
    actorName: string;
    commitMessage: string;
    upserts: FileUpsert[];
    title: string;
    bodyLines: string[];
    meta: Record<string, unknown>;
  },
): Promise<PrResult> {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const prBranch = `${SUBMIT_BRANCH_PREFIX}${ts}-${randomHex(2)}-${opts.slug}`.slice(0, 100);

  await ghFetch(cfg, "POST", `${repoPath(cfg)}/git/refs`, {
    ref: `refs/heads/${prBranch}`,
    sha: opts.headSha,
  });

  try {
    await commitAtomicToBranch(cfg, {
      branch: prBranch,
      baseCommitSha: opts.headSha,
      message: opts.commitMessage,
      actorName: opts.actorName,
      upserts: opts.upserts,
    });

    const body = [
      `## 时间线投稿审核`,
      ``,
      `- **投稿人**：${opts.actorName}`,
      ...opts.bodyLines,
      ``,
      `> 请在时间线站点的「待审核投稿」面板中审核。通过后进入待发布草稿，管理员发布后上线。`,
      ``,
      prMetaComment({ ...opts.meta, actor: opts.actorName }),
    ].join("\n");

    const pr = await ghFetch<{ number: number; html_url: string; title: string }>(
      cfg,
      "POST",
      `${repoPath(cfg)}/pulls`,
      { title: opts.title, head: prBranch, base: cfg.branch, body },
    );
    return { number: pr.number, url: pr.html_url, branch: prBranch, title: pr.title };
  } catch (err) {
    // PR 没建成时清理孤立分支
    await ghFetch(cfg, "DELETE", `${repoPath(cfg)}/git/refs/heads/${encodePath(prBranch)}`).catch(() => {});
    throw err;
  }
}

/**
 * 照片墙：把一批上传的照片变成 GalleryItem 与对应的照片文件。
 * 每张照片一个条目，文件名 <条目 id>-<内容哈希>.<ext>。
 */
export async function prepareGalleryItems(
  input: {
    date: string;
    branch?: string;
    eventId?: string;
    credit?: string;
    photos: Array<PendingPhotoUpload & { caption?: string; credit?: string }>;
  },
): Promise<{ items: GalleryItem[]; photoUpserts: FileUpsert[] }> {
  const photos = Array.isArray(input.photos) ? input.photos : [];
  if (!photos.length) throw new HttpError(400, "请至少选择一张照片。");
  if (photos.length > MAX_PENDING_PHOTOS) {
    throw new HttpError(400, `单次最多上传 ${MAX_PENDING_PHOTOS} 张照片。`);
  }
  const items: GalleryItem[] = [];
  const photoUpserts: FileUpsert[] = [];
  for (const raw of photos) {
    const decoded = validatePendingPhoto(raw);
    const hash = await shortHashBase64(decoded.base64);
    // 先用占位 src 校验日期等字段，拿到年份后再生成正式路径
    const probe = normalizeGalleryInput(
      { ...input, caption: decoded.caption, credit: decoded.credit || input.credit },
      `p-${hash}`,
      "/",
    );
    const id = `${probe.year}-${randomHex(3)}`;
    const rel = `${probe.year}/${id}-${hash}.${decoded.ext}`;
    items.push({ ...probe, id, src: `${MEDIA_URL_PREFIX}${rel}` });
    photoUpserts.push({ path: `${PHOTO_REPO_PREFIX}${rel}`, content: decoded.base64, encoding: "base64" });
  }
  return { items, photoUpserts };
}

export function galleryFileUpserts(items: GalleryItem[]): FileUpsert[] {
  return items.map((g) => ({
    path: `data/gallery/${g.id}.json`,
    content: JSON.stringify(g, null, 2) + "\n",
    encoding: "utf-8" as const,
  }));
}

/** 投稿者向照片墙投照片：生成 PR，审核通过后进入草稿 */
export async function submitGalleryAsPullRequest(
  env: Env,
  opts: { actorName: string; items: GalleryItem[]; photoUpserts: FileUpsert[] },
): Promise<PrResult> {
  const cfg = requireGitHubConfig(env);
  const { bundle, headSha } = await loadBundleFromGitHub(env);
  validateBundleIntegrity({ ...bundle, gallery: [...(bundle.gallery || []), ...opts.items] });
  const first = opts.items[0];
  const n = opts.items.length;
  return openSubmissionPr(cfg, {
    headSha,
    slug: first.id,
    actorName: opts.actorName,
    commitMessage: `submit(gallery): 照片墙 ${n} 张照片 ${first.date} (by ${opts.actorName})`,
    upserts: [...galleryFileUpserts(opts.items), ...opts.photoUpserts],
    title: `[投稿] 照片墙：${first.caption}${n > 1 ? ` 等 ${n} 张` : ""}`,
    bodyLines: [
      `- **操作类型**：照片墙投稿（${n} 张）`,
      `- **拍摄时间**：${first.date}`,
      ...(first.branch ? [`- **所属分支**：\`${first.branch}\``] : []),
      ``,
      `### 照片说明`,
      ...opts.items.map((g) => `- ${g.caption}${g.credit ? `（供图：${g.credit}）` : ""}`),
    ],
    meta: {
      kind: "gallery",
      action: "create",
      title: first.caption,
      count: n,
      date: first.date,
      branch: first.branch || "",
    },
  });
}

export interface TimelinePrSummary {
  number: number;
  title: string;
  url: string;
  headBranch: string;
  createdAt: string;
  actor: string;
  kind: "event" | "gallery";
  action: string;
  /** 列表上显示的标题 / 日期 / 分支（来自 PR 元信息，不额外读文件） */
  label: string;
  date: string;
  branch: string;
  photoCount: number;
}

interface GitHubPull {
  number: number;
  title: string;
  html_url: string;
  state: string;
  body?: string | null;
  created_at: string;
  head: { ref: string; sha: string; repo?: { full_name?: string } | null };
}

function isOwnSubmission(cfg: GitHubConfig, pr: GitHubPull): boolean {
  return (
    Boolean(pr.head?.ref?.startsWith(SUBMIT_BRANCH_PREFIX)) &&
    pr.head?.repo?.full_name?.toLowerCase() === `${cfg.owner}/${cfg.repo}`.toLowerCase()
  );
}

export async function listOpenSubmissions(env: Env): Promise<TimelinePrSummary[]> {
  const cfg = requireGitHubConfig(env);
  const pulls = await ghFetch<GitHubPull[]>(
    cfg,
    "GET",
    `${repoPath(cfg)}/pulls?state=open&base=${encodeURIComponent(cfg.branch)}&per_page=50`,
  );
  return pulls
    .filter((p) => isOwnSubmission(cfg, p))
    .map((pr) => {
      const meta = parsePrMeta(pr.body);
      const kind = meta.kind === "gallery" ? "gallery" : "event";
      return {
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        headBranch: pr.head.ref,
        createdAt: pr.created_at,
        actor: meta.actor || "投稿者",
        kind,
        action: meta.action || "create",
        label: meta.title || pr.title,
        date: meta.date || "",
        branch: meta.branch || "",
        photoCount: Number(kind === "gallery" ? meta.count : meta.photoCount) || 0,
      };
    });
}

const PR_GALLERY_PATH_RE = /^data\/gallery\/([a-z0-9][a-z0-9_-]{1,63})\.json$/;

interface SubmissionContent {
  kind: "event" | "gallery";
  /** kind = event 时：节点文件与清洗后的节点 */
  eventFile: { path: string; id: string } | null;
  event: EventItem | null;
  /** kind = gallery 时：清洗后的照片墙条目 */
  gallery: GalleryItem[];
  photoUpserts: FileUpsert[];
  /** 投稿新增的照片相对路径（<年>/<文件名>），用于审核时预览 */
  newPhotos: string[];
}

/**
 * 读取并检查投稿 PR 的内容。只允许两种形状：
 *   1 个节点文件 + 若干照片；或 1~6 个照片墙文件 + 对应照片。
 * 文件内容按在线编辑的同一规则重新清洗（分支上的文件可能被人手工改过）。
 */
async function readSubmissionContent(cfg: GitHubConfig, pr: GitHubPull): Promise<SubmissionContent> {
  const prNumber = pr.number;
  const files = await ghFetch<
    Array<{ filename: string; status: string; sha: string; previous_filename?: string }>
  >(cfg, "GET", `${repoPath(cfg)}/pulls/${prNumber}/files?per_page=100`);

  let eventFile: { path: string; id: string } | null = null;
  const galleryFiles: Array<{ path: string; id: string }> = [];
  const photoUpserts: FileUpsert[] = [];
  const newPhotos: string[] = [];
  for (const f of files) {
    if (f.status === "removed" || f.status === "renamed") {
      throw new HttpError(400, `PR #${prNumber} 删除或重命名了文件 ${f.filename}，请在 GitHub 上人工处理。`);
    }
    const ev = f.filename.match(PR_EVENT_PATH_RE);
    if (ev) {
      if (eventFile) throw new HttpError(400, `PR #${prNumber} 包含多个节点文件，请在 GitHub 上人工处理。`);
      eventFile = { path: f.filename, id: ev[1] };
      continue;
    }
    const gm = f.filename.match(PR_GALLERY_PATH_RE);
    if (gm) {
      galleryFiles.push({ path: f.filename, id: gm[1] });
      continue;
    }
    if (PR_PHOTO_PATH_RE.test(f.filename)) {
      photoUpserts.push({ path: f.filename, sha: f.sha });
      newPhotos.push(f.filename.slice(PHOTO_REPO_PREFIX.length));
      continue;
    }
    throw new HttpError(400, `PR #${prNumber} 包含不允许的文件 ${f.filename}，请在 GitHub 上人工处理。`);
  }
  if (eventFile && galleryFiles.length) {
    throw new HttpError(400, `PR #${prNumber} 同时包含节点和照片墙文件，请在 GitHub 上人工处理。`);
  }
  if (galleryFiles.length > MAX_PENDING_PHOTOS) {
    throw new HttpError(400, `PR #${prNumber} 的照片墙照片超过 ${MAX_PENDING_PHOTOS} 张，请在 GitHub 上人工处理。`);
  }
  if (!eventFile && !galleryFiles.length) {
    throw new HttpError(400, `PR #${prNumber} 中没有节点或照片墙文件。`);
  }

  const readJson = async (path: string): Promise<Record<string, unknown>> => {
    const text = await ghReadText(cfg, path, pr.head.sha);
    if (!text) throw new HttpError(404, `PR #${prNumber} 的文件 ${path} 读取失败。`);
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, `PR #${prNumber} 的文件 ${path} 不是合法 JSON。`);
    }
  };

  if (eventFile) {
    const raw = (await readJson(eventFile.path)) as Partial<EventItem>;
    return {
      kind: "event",
      eventFile,
      event: normalizeEventInput(raw, eventFile.id),
      gallery: [],
      photoUpserts,
      newPhotos,
    };
  }

  const gallery: GalleryItem[] = [];
  const photoSet = new Set(photoUpserts.map((u) => u.path));
  for (const gf of galleryFiles) {
    const raw = (await readJson(gf.path)) as Partial<GalleryItem>;
    const src = String(raw.src || "");
    const repo = photoRepoPathFromSrc(src);
    // 照片墙条目的照片必须是本次投稿一起上传的那张
    if (!repo || !photoSet.has(repo)) {
      throw new HttpError(400, `PR #${prNumber} 的照片墙条目 ${gf.id} 没有对应的照片文件，请在 GitHub 上人工处理。`);
    }
    gallery.push(normalizeGalleryInput(raw, gf.id, src));
  }
  return { kind: "gallery", eventFile: null, event: null, gallery, photoUpserts, newPhotos };
}

async function getOwnOpenSubmission(cfg: GitHubConfig, prNumber: number): Promise<GitHubPull> {
  const pr = await ghFetch<GitHubPull>(cfg, "GET", `${repoPath(cfg)}/pulls/${prNumber}`);
  if (pr.state !== "open") {
    throw new HttpError(409, `PR #${prNumber} 已非打开状态。`);
  }
  if (!isOwnSubmission(cfg, pr)) {
    throw new HttpError(400, `PR #${prNumber} 不是本站生成的投稿，请在 GitHub 上人工处理。`);
  }
  return pr;
}

/** 节点内容指纹：投稿时记下所改节点的版本，审核时用来判断是否又被改过 */
async function eventFingerprint(ev: EventItem): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(ev)));
  return Array.from(new Uint8Array(buf).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 把投稿内容并入一份 bundle（审核预览与合并共用） */
function applySubmission(bundle: TimelineBundle, sub: SubmissionContent): TimelineBundle {
  if (sub.kind === "event" && sub.event) {
    const ev = sub.event;
    const exists = bundle.events.some((e) => e.id === ev.id);
    return {
      ...bundle,
      events: exists ? bundle.events.map((e) => (e.id === ev.id ? ev : e)) : [...bundle.events, ev],
    };
  }
  const ids = new Set(sub.gallery.map((g) => g.id));
  return { ...bundle, gallery: [...(bundle.gallery || []).filter((g) => !ids.has(g.id)), ...sub.gallery] };
}

export interface SubmissionDetail {
  number: number;
  title: string;
  url: string;
  headBranch: string;
  createdAt: string;
  actor: string;
  kind: "event" | "gallery";
  action: "create" | "update";
  /** kind = event：清洗后的投稿节点与草稿上的现有版本 */
  event: EventItem | null;
  currentEvent: EventItem | null;
  /** kind = gallery：清洗后的照片墙条目 */
  gallery: GalleryItem[];
  /** 投稿新增的照片（<年>/<文件名>），预览时经 /api/prs/<n>/media/ 读取 */
  newPhotos: string[];
  /** 合并后会让整张图失效的问题；非空时不能合并 */
  problems: string[];
  /** 不阻止合并但需要审核者留意的情况 */
  warnings: string[];
  /** 并入草稿后的整份 bundle，用于在时间线中预览 */
  previewBundle: TimelineBundle | null;
}

/** 审核详情：投稿内容、草稿上的现状、合并预检结果，以及可直接用于预览的 bundle */
export async function getSubmissionDetail(env: Env, prNumber: number): Promise<SubmissionDetail> {
  const cfg = requireGitHubConfig(env);
  const pr = await getOwnOpenSubmission(cfg, prNumber);
  const meta = parsePrMeta(pr.body);
  const sub = await readSubmissionContent(cfg, pr);
  const { bundle } = await loadDraftBundle(env);

  const problems: string[] = [];
  const warnings: string[] = [];
  let currentEvent: EventItem | null = null;
  const action: "create" | "update" = meta.action === "update" ? "update" : "create";

  if (sub.kind === "event" && sub.event) {
    currentEvent = bundle.events.find((e) => e.id === sub.event!.id) || null;
    if (action === "create" && currentEvent) {
      warnings.push(`已有 id 为 “${sub.event.id}” 的节点，合并会用投稿内容覆盖它。`);
    }
    if (action === "update" && !currentEvent) {
      warnings.push("投稿修改的节点已被删除，合并会把它重新加回来。");
    }
    if (action === "update" && currentEvent && meta.baseHash && meta.baseHash !== (await eventFingerprint(currentEvent))) {
      warnings.push("投稿之后，这个节点又被修改过。合并会以投稿内容为准，覆盖那些修改。");
    }
  }

  let previewBundle: TimelineBundle | null = null;
  try {
    const candidate = canonicalBundle(applySubmission(bundle, sub));
    validateBundleIntegrity(candidate);
    previewBundle = candidate;
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }

  return {
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    headBranch: pr.head.ref,
    createdAt: pr.created_at,
    actor: meta.actor || "投稿者",
    kind: sub.kind,
    action,
    event: sub.event,
    currentEvent,
    gallery: sub.gallery,
    newPhotos: sub.newPhotos,
    problems,
    warnings,
    previewBundle,
  };
}

/** 审核预览用：读取投稿分支上的照片（只认本站生成的投稿） */
export async function readSubmissionMedia(
  env: Env,
  prNumber: number,
  relMediaPath: string,
): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  const cfg = requireGitHubConfig(env);
  if (!MEDIA_REL_PATH_RE.test(relMediaPath)) return null;
  const pr = await ghFetch<GitHubPull>(cfg, "GET", `${repoPath(cfg)}/pulls/${prNumber}`);
  if (!isOwnSubmission(cfg, pr)) return null;
  return readMediaAt(cfg, relMediaPath, pr.head.sha);
}

/**
 * 管理员审核通过投稿：投稿内容（节点或照片墙 + 照片）一次写入草稿；
 * 然后在 PR 下留言说明“已并入草稿”，关闭 PR、删除投稿分支。发布后才进入主线。
 */
export async function mergeSubmissionPr(
  env: Env,
  prNumber: number,
  adminName: string,
): Promise<{ commit: CommitResult; bundle: TimelineBundle }> {
  const cfg = requireGitHubConfig(env);
  const pr = await getOwnOpenSubmission(cfg, prNumber);
  const sub = await readSubmissionContent(cfg, pr);

  const fileUpserts: FileUpsert[] =
    sub.kind === "event" && sub.event && sub.eventFile
      ? [{ path: sub.eventFile.path, content: JSON.stringify(sub.event, null, 2) + "\n", encoding: "utf-8" }]
      : galleryFileUpserts(sub.gallery);

  const result = await mutateDraft(env, {
    actorName: adminName,
    message: `merge: ${pr.title} (#${prNumber})\n\nReviewed online by ${adminName}`,
    apply: async (bundle) => ({
      nextBundle: applySubmission(bundle, sub),
      upserts: [...fileUpserts, ...sub.photoUpserts],
    }),
  });

  await finishSubmissionPr(cfg, pr, `管理员 **${adminName}** 已通过此投稿，内容已加入待发布草稿（提交 ${result.commit.sha.slice(0, 7)}），发布后上线。`);
  return result;
}

/** 留言 → 关闭 PR → 删除投稿分支（留言与删分支失败不阻塞） */
async function finishSubmissionPr(cfg: GitHubConfig, pr: GitHubPull, comment: string): Promise<void> {
  await ghFetch(cfg, "POST", `${repoPath(cfg)}/issues/${pr.number}/comments`, { body: comment }).catch(() => {});
  await ghFetch(cfg, "PATCH", `${repoPath(cfg)}/pulls/${pr.number}`, { state: "closed" });
  await ghFetch(cfg, "DELETE", `${repoPath(cfg)}/git/refs/heads/${encodePath(pr.head.ref)}`).catch(() => {});
}

export async function closeSubmissionPr(
  env: Env,
  prNumber: number,
  adminName: string,
  reason?: string,
): Promise<void> {
  const cfg = requireGitHubConfig(env);
  const pr = await getOwnOpenSubmission(cfg, prNumber);
  const note = String(reason || "").trim().slice(0, 500);
  await finishSubmissionPr(cfg, pr, `管理员 **${adminName}** 退回了此投稿${note ? `：${note}` : "。"}`);
}

export async function listRecentArchiveCommits(
  env: Env,
  limit = 20,
): Promise<
  Array<{
    sha: string;
    shortSha: string;
    message: string;
    author: string;
    date: string;
    url: string;
  }>
> {
  const cfg = requireGitHubConfig(env);
  const commits = await ghFetch<
    Array<{
      sha: string;
      html_url: string;
      commit: {
        message: string;
        author: { name: string; date: string };
      };
    }>
  >(
    cfg,
    "GET",
    `${repoPath(cfg)}/commits?sha=${encodeURIComponent(cfg.branch)}&per_page=${Math.min(50, limit)}`,
  );

  return commits.map((c) => ({
    sha: c.sha,
    shortSha: c.sha.slice(0, 7),
    message: c.commit.message.split("\n")[0],
    author: c.commit.author?.name || "YUNA",
    date: c.commit.author?.date || "",
    url: c.html_url,
  }));
}

export async function readMediaFromGitHub(
  env: Env,
  relMediaPath: string,
  ref?: string,
): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  const cfg = getGitHubConfig(env);
  if (!cfg) return null;
  if (!MEDIA_REL_PATH_RE.test(relMediaPath)) return null;
  return readMediaAt(cfg, relMediaPath, ref || cfg.branch);
}

async function readMediaAt(
  cfg: GitHubConfig,
  relMediaPath: string,
  ref: string,
): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  const res = await ghRequest(
    cfg,
    "GET",
    `${repoPath(cfg)}/contents/${encodePath(PHOTO_REPO_PREFIX + relMediaPath)}?ref=${encodeURIComponent(ref)}`,
    undefined,
    "application/vnd.github.raw+json",
  );
  if (!res.ok) return null;
  const contentType = relMediaPath.endsWith(".webp")
    ? "image/webp"
    : relMediaPath.endsWith(".png")
      ? "image/png"
      : "image/jpeg";
  return { body: await res.arrayBuffer(), contentType };
}

export { BRANCHES_REPO_PATH, META_REPO_PATH, BUNDLE_REPO_PATH };
