// 草稿与发布。
//
// 管理员的所有写入（节点、分支、站点信息、照片墙、审核通过的投稿）都先提交到草稿分支（默认 draft），
// 访客看到的主线不变；管理员点「发布」时，草稿相对主线的全部改动合成一个提交写进主线，只触发一次部署。
//
// 分支关系：
//   main   ── M ─────────── P            P = 发布提交（单父提交 M，主线历史保持干净）
//                \            \
//   draft          d1 ─ d2 ─ S          S = 同步提交（父提交 [d2, P]，树与 P 相同）
// 发布后草稿与主线的共同祖先变为 P，草稿上“待发布改动”清零。
import type { BranchDef, Env, EventItem, GalleryItem, TimelineBundle } from "./types";
import { HttpError } from "./http";
import {
  BUNDLE_REPO_PATH,
  CommitResult,
  FileUpsert,
  GitHubConfig,
  ensureDraftHead,
  getBranchHead,
  ghFetch,
  loadBundleAt,
  mutateDraft,
  photoRepoPathFromSrc,
  repoPath,
  requireGitHubConfig,
} from "./github";
import { canonicalBundle, validateBundleIntegrity } from "./validate";

const EVENT_PATH_RE = /^data\/events\/([a-z0-9][a-z0-9_-]{1,63})\.json$/;
const GALLERY_PATH_RE = /^data\/gallery\/([a-z0-9][a-z0-9_-]{1,63})\.json$/;
const BRANCHES_PATH = "data/branches.json";
const META_PATH = "data/meta.json";
const PUBLISH_MAX_ATTEMPTS = 3;

export type ChangeAction = "add" | "modify" | "remove";

export interface DraftChange {
  /** event:<id> / gallery:<id> / branches / meta */
  key: string;
  type: "event" | "gallery" | "branches" | "meta";
  action: ChangeAction;
  label: string;
  /** 节点日期或照片拍摄时间，便于在列表里辨认 */
  date?: string;
}

interface DraftState {
  mainHead: string;
  draftHead: string;
  baseSha: string;
  baseTree: Map<string, string>;
  draftTree: Map<string, string>;
  changes: DraftChange[];
  baseBundle: TimelineBundle;
  draftBundle: TimelineBundle;
}

type Tree = Map<string, string>;

async function commitTreeSha(cfg: GitHubConfig, commitSha: string): Promise<string> {
  const c = await ghFetch<{ tree: { sha: string } }>(cfg, "GET", `${repoPath(cfg)}/git/commits/${commitSha}`);
  return c.tree.sha;
}

async function readTree(cfg: GitHubConfig, commitSha: string): Promise<{ sha: string; files: Tree }> {
  const sha = await commitTreeSha(cfg, commitSha);
  const t = await ghFetch<{ tree: Array<{ path: string; type: string; sha: string }>; truncated?: boolean }>(
    cfg,
    "GET",
    `${repoPath(cfg)}/git/trees/${sha}?recursive=1`,
  );
  if (t.truncated) throw new HttpError(500, "仓库文件过多，GitHub 返回的文件树被截断，无法比较草稿。");
  return { sha, files: new Map(t.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.sha])) };
}

async function mergeBase(cfg: GitHubConfig, mainHead: string, draftHead: string): Promise<string> {
  if (mainHead === draftHead) return mainHead;
  const cmp = await ghFetch<{ merge_base_commit: { sha: string } }>(
    cfg,
    "GET",
    `${repoPath(cfg)}/compare/${mainHead}...${draftHead}`,
  );
  return cmp.merge_base_commit.sha;
}

/** 两棵树之间变化的路径：path -> 新 sha（null 表示删除） */
function treeDiff(from: Tree, to: Tree): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const [p, sha] of to) if (from.get(p) !== sha) out.set(p, sha);
  for (const p of from.keys()) if (!to.has(p)) out.set(p, null);
  return out;
}

function describeChanges(
  diff: Map<string, string | null>,
  base: Tree,
  baseBundle: TimelineBundle,
  draftBundle: TimelineBundle,
): DraftChange[] {
  const out: DraftChange[] = [];
  const actionOf = (p: string, sha: string | null): ChangeAction => (sha === null ? "remove" : base.has(p) ? "modify" : "add");
  for (const [p, sha] of diff) {
    const action = actionOf(p, sha);
    let m = p.match(EVENT_PATH_RE);
    if (m) {
      const id = m[1];
      const ev = (action === "remove" ? baseBundle : draftBundle).events.find((e) => e.id === id);
      out.push({ key: `event:${id}`, type: "event", action, label: ev?.title || id, date: ev?.date });
      continue;
    }
    m = p.match(GALLERY_PATH_RE);
    if (m) {
      const id = m[1];
      const g = ((action === "remove" ? baseBundle : draftBundle).gallery || []).find((x) => x.id === id);
      out.push({ key: `gallery:${id}`, type: "gallery", action, label: g?.caption || id, date: g?.date });
      continue;
    }
    if (p === BRANCHES_PATH) out.push({ key: "branches", type: "branches", action: "modify", label: "分支轨道" });
    else if (p === META_PATH) out.push({ key: "meta", type: "meta", action: "modify", label: "站点信息与时期" });
  }
  const order = { meta: 0, branches: 1, event: 2, gallery: 3 } as const;
  return out.sort((a, b) => order[a.type] - order[b.type] || String(a.date || "").localeCompare(String(b.date || "")));
}

async function readDraftState(cfg: GitHubConfig): Promise<DraftState> {
  const draftHead = await ensureDraftHead(cfg);
  const mainHead = await getBranchHead(cfg, cfg.branch);
  const baseSha = await mergeBase(cfg, mainHead, draftHead);
  const [base, draft] = await Promise.all([readTree(cfg, baseSha), readTree(cfg, draftHead)]);
  const [baseBundle, draftBundle] = await Promise.all([loadBundleAt(cfg, baseSha), loadBundleAt(cfg, draftHead)]);
  const diff = treeDiff(base.files, draft.files);
  return {
    mainHead,
    draftHead,
    baseSha,
    baseTree: base.files,
    draftTree: draft.files,
    changes: describeChanges(diff, base.files, baseBundle, draftBundle),
    baseBundle,
    draftBundle,
  };
}

export async function getDraftSummary(env: Env): Promise<{ changes: DraftChange[]; behindMain: boolean }> {
  const cfg = requireGitHubConfig(env);
  const st = await readDraftState(cfg);
  return { changes: st.changes, behindMain: st.baseSha !== st.mainHead };
}

/** 一个节点 / 照片墙条目在某份 bundle 里用到的照片文件路径 */
function photoPathsOf(item: EventItem | GalleryItem | undefined): string[] {
  if (!item) return [];
  const srcs = "photos" in item ? (item.photos || []).map((p) => p.src) : [(item as GalleryItem).src];
  return srcs.map((s) => photoRepoPathFromSrc(s || "")).filter((p): p is string => Boolean(p));
}

/**
 * 撤销草稿里的一项改动：把它恢复成与主线（共同祖先）一致。
 * 被删除的节点 / 照片恢复时，连同它引用的照片文件一起从共同祖先里取回。
 */
export async function revertDraftChange(
  env: Env,
  key: string,
  actorName: string,
): Promise<{ bundle: TimelineBundle; commit: CommitResult }> {
  const cfg = requireGitHubConfig(env);
  const st = await readDraftState(cfg);
  const change = st.changes.find((c) => c.key === key);
  if (!change) throw new HttpError(404, "这项改动已不在草稿里，请刷新后再试。");

  const restorePhotos = (paths: string[]): FileUpsert[] =>
    paths.filter((p) => st.baseTree.has(p)).map((p) => ({ path: p, sha: st.baseTree.get(p)! }));

  return mutateDraft(env, {
    actorName,
    message: `draft: 撤销「${change.label}」的改动 (by ${actorName})`,
    apply: async (bundle) => {
      if (change.type === "event") {
        const id = key.slice("event:".length);
        const path = `data/events/${id}.json`;
        const baseEv = st.baseBundle.events.find((e) => e.id === id);
        const events = bundle.events.filter((e) => e.id !== id);
        if (!baseEv) return { nextBundle: { ...bundle, events }, upserts: [], deletes: [path] };
        return {
          nextBundle: { ...bundle, events: [...events, baseEv] },
          upserts: [{ path, sha: st.baseTree.get(path)! }, ...restorePhotos(photoPathsOf(baseEv))],
        };
      }
      if (change.type === "gallery") {
        const id = key.slice("gallery:".length);
        const path = `data/gallery/${id}.json`;
        const baseItem = (st.baseBundle.gallery || []).find((g) => g.id === id);
        const gallery = (bundle.gallery || []).filter((g) => g.id !== id);
        if (!baseItem) return { nextBundle: { ...bundle, gallery }, upserts: [], deletes: [path] };
        return {
          nextBundle: { ...bundle, gallery: [...gallery, baseItem] },
          upserts: [{ path, sha: st.baseTree.get(path)! }, ...restorePhotos(photoPathsOf(baseItem))],
        };
      }
      if (change.type === "branches") {
        return {
          nextBundle: { ...bundle, branches: st.baseBundle.branches as BranchDef[] },
          upserts: [{ path: BRANCHES_PATH, sha: st.baseTree.get(BRANCHES_PATH)! }],
        };
      }
      return {
        nextBundle: {
          ...bundle,
          version: st.baseBundle.version,
          meta: st.baseBundle.meta,
          eras: st.baseBundle.eras,
        },
        upserts: [{ path: META_PATH, sha: st.baseTree.get(META_PATH)! }],
      };
    },
  });
}

/** 放弃全部草稿：草稿分支直接指回主线 */
export async function discardDraft(env: Env): Promise<void> {
  const cfg = requireGitHubConfig(env);
  await ensureDraftHead(cfg);
  const mainHead = await getBranchHead(cfg, cfg.branch);
  await ghFetch(cfg, "PATCH", `${repoPath(cfg)}/git/refs/heads/${encodeURIComponent(cfg.draftBranch)}`, {
    sha: mainHead,
    force: true,
  });
}

const ACTION_VERB: Record<ChangeAction, string> = { add: "新增", modify: "修改", remove: "删除" };
const TYPE_NOUN: Record<DraftChange["type"], string> = { event: "节点", gallery: "照片", branches: "", meta: "" };

export function describeChange(c: DraftChange): string {
  if (c.type === "branches" || c.type === "meta") return `修改${c.label}`;
  return `${ACTION_VERB[c.action]}${TYPE_NOUN[c.type]}：${c.date ? `${c.date} ` : ""}${c.label}`;
}

/**
 * 主线在草稿创建后被别处改过（如直接在 GitHub 上改了 data/）时，按文件合并：
 * 只改了一边的文件直接取那一边；两边都改了且结果不同的文件视为冲突，停止发布。
 * bundle 按“主线 bundle + 草稿改动的条目”重新拼出，与 CI 从 data/ 重建的结果一致。
 */
function mergeBundles(
  mainBundle: TimelineBundle,
  draftBundle: TimelineBundle,
  draftDiff: Map<string, string | null>,
): TimelineBundle {
  let events = [...mainBundle.events];
  let gallery = [...(mainBundle.gallery || [])];
  let next: TimelineBundle = { ...mainBundle };
  for (const [p, sha] of draftDiff) {
    let m = p.match(EVENT_PATH_RE);
    if (m) {
      const id = m[1];
      events = events.filter((e) => e.id !== id);
      if (sha !== null) {
        const ev = draftBundle.events.find((e) => e.id === id);
        if (ev) events.push(ev);
      }
      continue;
    }
    m = p.match(GALLERY_PATH_RE);
    if (m) {
      const id = m[1];
      gallery = gallery.filter((g) => g.id !== id);
      if (sha !== null) {
        const g = (draftBundle.gallery || []).find((x) => x.id === id);
        if (g) gallery.push(g);
      }
      continue;
    }
    if (p === BRANCHES_PATH) next = { ...next, branches: draftBundle.branches };
    if (p === META_PATH) next = { ...next, version: draftBundle.version, meta: draftBundle.meta, eras: draftBundle.eras };
  }
  return canonicalBundle({ ...next, events, gallery });
}

export async function publishDraft(
  env: Env,
  opts: { actorName: string; note?: string },
): Promise<{ commit: CommitResult; bundle: TimelineBundle; published: DraftChange[] }> {
  const cfg = requireGitHubConfig(env);
  const now = () => new Date().toISOString();
  const person = (name: string) => ({ name, email: cfg.authorEmail, date: now() });

  for (let attempt = 1; attempt <= PUBLISH_MAX_ATTEMPTS; attempt += 1) {
    const st = await readDraftState(cfg);
    if (!st.changes.length) throw new HttpError(400, "草稿里没有待发布的改动。");

    let treeSha: string;
    let bundle: TimelineBundle;
    if (st.baseSha === st.mainHead) {
      // 主线没动过：直接用草稿的树
      treeSha = await commitTreeSha(cfg, st.draftHead);
      bundle = st.draftBundle;
    } else {
      const main = await readTree(cfg, st.mainHead);
      const draftDiff = treeDiff(st.baseTree, st.draftTree);
      const mainDiff = treeDiff(st.baseTree, main.files);
      draftDiff.delete(BUNDLE_REPO_PATH);
      mainDiff.delete(BUNDLE_REPO_PATH);
      const conflicts = [...draftDiff.keys()].filter((p) => mainDiff.has(p) && mainDiff.get(p) !== draftDiff.get(p));
      if (conflicts.length) {
        throw new HttpError(
          409,
          `主线上有人同时改了这些文件，无法自动合并：${conflicts.join("、")}。请先撤销草稿里对应的改动，或在 GitHub 上处理后再发布。`,
          { code: "publish-conflict", conflicts },
        );
      }
      bundle = mergeBundles(await loadBundleAt(cfg, st.mainHead), st.draftBundle, draftDiff);
      validateBundleIntegrity(bundle);
      const entries: Array<{ path: string; mode: string; type: string; sha?: string | null; content?: string }> = [];
      for (const [p, sha] of draftDiff) {
        if (sha === null && !main.files.has(p)) continue; // 两边都删了
        entries.push({ path: p, mode: "100644", type: "blob", sha });
      }
      entries.push({ path: BUNDLE_REPO_PATH, mode: "100644", type: "blob", content: JSON.stringify(bundle, null, 2) + "\n" });
      const tree = await ghFetch<{ sha: string }>(cfg, "POST", `${repoPath(cfg)}/git/trees`, {
        base_tree: main.sha,
        tree: entries,
      });
      treeSha = tree.sha;
    }

    const lines = st.changes.map((c) => `- ${describeChange(c)}`);
    const note = String(opts.note || "").trim().slice(0, 200);
    const message = [`publish: ${note || `发布 ${st.changes.length} 项改动`} (by ${opts.actorName})`, "", ...lines].join("\n");

    const published = await ghFetch<{ sha: string }>(cfg, "POST", `${repoPath(cfg)}/git/commits`, {
      message,
      tree: treeSha,
      parents: [st.mainHead],
      author: person(opts.actorName),
      committer: person(cfg.authorName),
    });
    const sync = await ghFetch<{ sha: string }>(cfg, "POST", `${repoPath(cfg)}/git/commits`, {
      message: `chore(draft): 同步已发布的 ${published.sha.slice(0, 7)}`,
      tree: treeSha,
      parents: [st.draftHead, published.sha],
      author: person(cfg.authorName),
      committer: person(cfg.authorName),
    });

    try {
      // 先推进草稿（快进）：期间有人往草稿里保存过，这一步失败，主线还没动，重来即可
      await ghFetch(cfg, "PATCH", `${repoPath(cfg)}/git/refs/heads/${encodeURIComponent(cfg.draftBranch)}`, {
        sha: sync.sha,
        force: false,
      });
      // 再推进主线（快进）：失败说明主线刚被改过，下一轮会基于新的主线重新合并
      await ghFetch(cfg, "PATCH", `${repoPath(cfg)}/git/refs/heads/${encodeURIComponent(cfg.branch)}`, {
        sha: published.sha,
        force: false,
      });
    } catch (err) {
      if (attempt < PUBLISH_MAX_ATTEMPTS && err instanceof HttpError && err.status === 409) continue;
      if (err instanceof HttpError && err.status === 409) {
        throw new HttpError(409, "发布时有人正在保存，请稍后重试。");
      }
      throw err;
    }

    return {
      commit: {
        sha: published.sha,
        url: `https://github.com/${cfg.owner}/${cfg.repo}/commit/${published.sha}`,
        branch: cfg.branch,
        message,
      },
      bundle,
      published: st.changes,
    };
  }
  throw new HttpError(409, "发布时有人正在保存，请稍后重试。");
}
