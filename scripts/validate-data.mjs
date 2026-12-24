import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const VALID_KINDS = new Set(["root", "branch-start", "milestone", "sync", "merge"]);
// 与 functions/_shared/validate.ts 保持一致：直接在仓库里改 data/ 时也走同样的规则
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const MEDIA_SRC_RE = /^\/api\/media\/\d{4}\/[a-z0-9][a-z0-9_-]*-[0-9a-f]{8}\.(?:webp|jpg|png)$/;

function isSafeHref(h) {
  if (typeof h !== "string" || !h.trim()) return false;
  if ((h.startsWith("/") && !h.startsWith("//")) || h.startsWith("#")) return true;
  try {
    return ["https:", "http:"].includes(new URL(h).protocol);
  } catch {
    return false;
  }
}

function isSafePhotoSrc(src) {
  if (typeof src !== "string") return false;
  if (src.startsWith("/api/media/")) return MEDIA_SRC_RE.test(src);
  if (src.startsWith("/") && !src.startsWith("//")) return true;
  try {
    return new URL(src).protocol === "https:";
  } catch {
    return false;
  }
}

const errors = [];
const warnings = [];

let data;
if (process.argv[2]) {
  const target = path.resolve(process.cwd(), process.argv[2]);
  data = JSON.parse(fs.readFileSync(target, "utf8"));
  console.log(`校验单文件：${path.relative(rootDir, target)}`);
} else {
  const metaDoc = JSON.parse(fs.readFileSync(path.join(rootDir, "data", "meta.json"), "utf8"));
  const branches = JSON.parse(fs.readFileSync(path.join(rootDir, "data", "branches.json"), "utf8"));
  const eventsDir = path.join(rootDir, "data", "events");
  const files = fs.readdirSync(eventsDir).filter((f) => f.endsWith(".json")).sort();
  const events = files.map((f) => {
    const ev = JSON.parse(fs.readFileSync(path.join(eventsDir, f), "utf8"));
    const expectedName = `${ev.id}.json`;
    if (f !== expectedName) {
      errors.push(`事件文件名 "${f}" 与内部 id "${ev.id}" 不一致（应为 ${expectedName}）`);
    }
    return ev;
  });
  const galleryDir = path.join(rootDir, "data", "gallery");
  const gallery = fs.existsSync(galleryDir)
    ? fs.readdirSync(galleryDir).filter((f) => f.endsWith(".json")).sort().map((f) => {
        const g = JSON.parse(fs.readFileSync(path.join(galleryDir, f), "utf8"));
        if (f !== `${g.id}.json`) errors.push(`照片墙文件名 "${f}" 与内部 id "${g.id}" 不一致`);
        return g;
      })
    : [];
  data = { version: metaDoc.version || 2, meta: metaDoc.meta || {}, eras: metaDoc.eras || [], branches, events, gallery };
  console.log(`校验拆片目录：data/meta.json + data/branches.json + data/events/ (${files.length} 个文件)`);
}

if (!Array.isArray(data.branches) || !data.branches.length) {
  errors.push("branches 必须是非空数组");
}
if (!Array.isArray(data.events) || !data.events.length) {
  errors.push("events 必须是非空数组");
}

const branchIds = new Set();
for (const b of data.branches || []) {
  if (!b.id || typeof b.id !== "string") {
    errors.push(`分支缺少 id：${JSON.stringify(b)}`);
    continue;
  }
  if (branchIds.has(b.id)) errors.push(`分支 id 重复：${b.id}`);
  if (!SLUG_RE.test(b.id)) errors.push(`分支 id "${b.id}" 需为 2~64 位小写字母、数字、- 或 _`);
  if (b.color !== undefined && !HEX_COLOR_RE.test(String(b.color))) errors.push(`分支 "${b.id}" 的颜色 "${b.color}" 需为十六进制色值`);
  branchIds.add(b.id);
}

for (const b of data.branches || []) {
  if (b.parentBranch && !branchIds.has(b.parentBranch)) {
    errors.push(`分支 "${b.id}" 的 parentBranch "${b.parentBranch}" 不存在`);
  }
}

for (const l of data.meta?.siteLinks || []) {
  if (!isSafeHref(l?.href)) errors.push(`meta.siteLinks 的链接 "${l?.href}" 只能是站内路径或 http(s)`);
}

const eraIds = new Set((data.eras || []).map((e) => e.id));
const eventIds = new Set();
let sampleCount = 0;

for (const ev of data.events || []) {
  if (!ev.id) {
    errors.push(`事件缺少 id：${JSON.stringify(ev).slice(0, 80)}`);
    continue;
  }
  if (eventIds.has(ev.id)) errors.push(`事件 id 重复：${ev.id}`);
  if (!SLUG_RE.test(ev.id)) errors.push(`事件 id "${ev.id}" 需为 2~64 位小写字母、数字、- 或 _`);
  for (const l of ev.links || []) {
    if (!isSafeHref(l?.href)) errors.push(`事件 "${ev.id}" 的链接 "${l?.href}" 只能是站内路径或 http(s)`);
  }
  for (const p of ev.photos || []) {
    if (!isSafePhotoSrc(p?.src)) errors.push(`事件 "${ev.id}" 的照片地址 "${p?.src}" 不合法`);
  }
  eventIds.add(ev.id);

  for (const f of ["date", "title", "branch"]) {
    if (!ev[f]) errors.push(`事件 "${ev.id}" 缺少必填字段 "${f}"`);
  }
  if (ev.branch && !branchIds.has(ev.branch)) {
    errors.push(`事件 "${ev.id}" 引用了未知分支 "${ev.branch}"`);
  }
  const kind = ev.kind || "milestone";
  if (!VALID_KINDS.has(kind)) {
    errors.push(`事件 "${ev.id}" 的 kind "${kind}" 非法`);
  }
  if (ev.fromBranch && !branchIds.has(ev.fromBranch)) {
    errors.push(`事件 "${ev.id}" 的 fromBranch "${ev.fromBranch}" 不存在`);
  }
  for (const tid of ev.linksTo || []) {
    if (!branchIds.has(tid)) errors.push(`事件 "${ev.id}" 的 linksTo "${tid}" 不存在`);
  }
  for (const sid of ev.mergeFrom || []) {
    if (!branchIds.has(sid)) errors.push(`事件 "${ev.id}" 的 mergeFrom "${sid}" 不存在`);
  }
  if (ev.era && eraIds.size > 0 && !eraIds.has(ev.era)) {
    warnings.push(`事件 "${ev.id}" 的 era "${ev.era}" 未在 eras[] 中定义`);
  }
  for (const p of ev.photos || []) {
    if (p.src && p.src.startsWith("/api/media/")) {
      const rel = p.src.slice("/api/media/".length);
      const localPhoto = path.join(rootDir, "public", "assets", "photos", rel);
      if (!fs.existsSync(localPhoto)) {
        warnings.push(`事件 "${ev.id}" 引用的照片暂未存在于本地 public/assets/photos/${rel}`);
      }
    }
  }
  if (ev.sample) sampleCount += 1;
}

const galleryIds = new Set();
for (const g of data.gallery || []) {
  if (!g.id || !SLUG_RE.test(g.id)) errors.push(`照片墙照片 id "${g.id}" 不合法`);
  if (galleryIds.has(g.id)) errors.push(`照片墙照片 id 重复：${g.id}`);
  galleryIds.add(g.id);
  if (!g.caption) errors.push(`照片墙照片 "${g.id}" 缺少说明 caption`);
  if (!g.date || !/\d{4}/.test(g.date)) errors.push(`照片墙照片 "${g.id}" 的日期需包含四位年份`);
  if (!isSafePhotoSrc(g.src)) errors.push(`照片墙照片 "${g.id}" 的地址 "${g.src}" 不合法`);
  if (g.branch && !branchIds.has(g.branch)) errors.push(`照片墙照片 "${g.id}" 引用了未知分支 "${g.branch}"`);
  if (g.eventId && !eventIds.has(g.eventId)) warnings.push(`照片墙照片 "${g.id}" 关联的节点 "${g.eventId}" 不存在`);
}

const years = (data.events || []).map((e) => Number(e.year)).filter(Number.isFinite);
console.log(
  `统计：${branchIds.size} 条分支 · ${eventIds.size} 枚节点（已确认 ${eventIds.size - sampleCount} / 征集示例 ${sampleCount}）· 照片墙 ${galleryIds.size} 张 · 年份跨度 ${years.length ? `${Math.min(...years)}—${Math.max(...years)}` : "-"}`,
);

if (warnings.length) {
  console.log("\n警告：");
  warnings.forEach((w) => console.log(`  - ${w}`));
}
if (errors.length) {
  console.error("\n错误：");
  errors.forEach((e) => console.error(`  - ${e}`));
  process.exit(1);
}
console.log("\n校验通过。");
