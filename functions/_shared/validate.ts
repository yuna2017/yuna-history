import type {
  BranchDef,
  EraDef,
  EventItem,
  EventKind,
  GalleryItem,
  MetaDocument,
  PendingPhotoUpload,
  TimelineBundle,
  TimelineMeta,
} from "./types";
import { HttpError, MAX_IMAGE_BYTES } from "./http";

const VALID_KINDS = new Set<EventKind>(["root", "branch-start", "milestone", "sync", "merge"]);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
/** 单个事件最多保存的照片数（含已存档与本次新增） */
export const MAX_EVENT_PHOTOS = 12;

export function sanitizeSlug(input: string, fieldName = "id"): string {
  const slug = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!SLUG_RE.test(slug)) {
    throw new HttpError(400, `${fieldName} 格式非法（需为 2~64 位小写字母、数字、- 或 _）。`);
  }
  return slug;
}

function cleanString(v: unknown, maxLen = 500): string {
  return String(v ?? "").trim().slice(0, maxLen);
}

function cleanStringList(v: unknown, maxItems = 24, maxLen = 120): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const s = cleanString(item, maxLen);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** 站内绝对路径（排除 // 开头的协议相对地址） */
function isSiteRelative(h: string): boolean {
  return h.startsWith("/") && !h.startsWith("//") && !h.startsWith("/\\");
}

/** 外链：站内路径、页内锚点或 http(s) */
export function isSafeHref(href: string): boolean {
  const h = href.trim();
  if (!h) return false;
  if (isSiteRelative(h) || h.startsWith("#")) return true;
  try {
    const u = new URL(h);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** 照片地址：只允许站内路径或 https，避免混合内容与外部追踪 */
export function isSafePhotoSrc(src: string): boolean {
  const h = src.trim();
  if (!h) return false;
  if (isSiteRelative(h)) return true;
  try {
    return new URL(h).protocol === "https:";
  } catch {
    return false;
  }
}

export function normalizeEventInput(raw: Partial<EventItem>, forcedId?: string): EventItem {
  const id = sanitizeSlug(forcedId || String(raw.id || ""), "事件 id");
  const date = cleanString(raw.date, 40);
  const title = cleanString(raw.title, 160);
  const branch = sanitizeSlug(String(raw.branch || ""), "所属分支 branch");

  if (!date) throw new HttpError(400, "请填写事件日期（如 2024 或 2024.06.15）。");
  if (!title) throw new HttpError(400, "请填写事件标题。");

  // 年份以日期为准；日期里没有四位年份时才用 raw.year
  const yearMatch = date.match(/(\d{4})/);
  const year = yearMatch
    ? Number(yearMatch[1])
    : Number.isFinite(Number(raw.year)) && Number(raw.year) > 1900
      ? Number(raw.year)
      : new Date().getUTCFullYear();

  const kindRaw = (cleanString(raw.kind, 24) || "milestone") as EventKind;
  if (!VALID_KINDS.has(kindRaw)) {
    throw new HttpError(400, `非法节点类型 kind: ${kindRaw}`);
  }

  const sortKey = reconcileSortKey(cleanString(raw.sortKey, 40), date, year);
  const details = Array.isArray(raw.details)
    ? raw.details.map((p) => cleanString(p, 2000)).filter(Boolean).slice(0, 20)
    : [];

  const links = Array.isArray(raw.links)
    ? raw.links
        .map((l) => ({ label: cleanString(l?.label, 60), href: cleanString(l?.href, 300) }))
        .filter((l) => l.label && isSafeHref(l.href))
        .slice(0, 8)
    : [];

  const photos = Array.isArray(raw.photos)
    ? raw.photos
        .map((p) => ({
          src: cleanString(p?.src, 300),
          caption: cleanString(p?.caption, 140),
          credit: cleanString(p?.credit, 60),
        }))
        .filter((p) => p.src && isSafePhotoSrc(p.src))
        .slice(0, MAX_EVENT_PHOTOS)
    : [];

  const ev: EventItem = {
    id,
    date,
    sortKey,
    year,
    term: cleanString(raw.term, 40),
    branch,
    kind: kindRaw,
    era: cleanString(raw.era, 48),
    ref: cleanString(raw.ref, 48),
    title,
    summary: cleanString(raw.summary, 400),
    details,
    departments: cleanStringList(raw.departments, 12, 32),
    tags: cleanStringList(raw.tags, 16, 32),
    location: cleanString(raw.location, 120),
    links,
    photos,
    source: cleanString(raw.source, 60) || "协会档案",
    sample: Boolean(raw.sample),
  };

  if (raw.fromBranch) {
    ev.fromBranch = sanitizeSlug(String(raw.fromBranch), "fromBranch");
  }
  const linksTo = cleanStringList(raw.linksTo, 12, 64).filter((x) => x !== branch);
  if (linksTo.length) ev.linksTo = linksTo;

  const mergeFrom = cleanStringList(raw.mergeFrom, 12, 64).filter((x) => x !== branch);
  if (mergeFrom.length) ev.mergeFrom = mergeFrom;

  if (raw.quote && cleanString(raw.quote.text, 500)) {
    ev.quote = {
      text: cleanString(raw.quote.text, 500),
      author: cleanString(raw.quote.author, 80),
    };
  }

  return ev;
}

/**
 * 排序键必须与日期一致。编辑时改了日期却沿用旧排序键，节点会停在原来的位置；
 * 这种情况下按新日期重新推导，只保留旧排序键末尾的同日序号（如 -02）。
 */
export function reconcileSortKey(given: string, dateStr: string, fallbackYear: number): string {
  const derived = deriveSortKey(dateStr, fallbackYear);
  if (!given) return derived;
  const m = dateStr.match(/(\d{4})(?:[.\-/](\d{1,2}))?(?:[.\-/](\d{1,2}))?/);
  if (!m) return given;
  // 日期写到哪一级就校验到哪一级：只写年份时允许排序键自定义月日
  const parts = [m[1], m[2]?.padStart(2, "0"), m[3]?.padStart(2, "0")].filter(Boolean);
  const prefix = parts.join("-");
  if (given === prefix || given.startsWith(`${prefix}-`)) return given;
  const seq = given.match(/^\d{4}-\d{2}-\d{2}-(\d{1,3})$/);
  return seq ? `${derived.slice(0, 10)}-${seq[1].padStart(2, "0")}` : derived;
}

function deriveSortKey(dateStr: string, fallbackYear: number): string {
  const m = dateStr.match(/(\d{4})(?:[.\-/](\d{1,2}))?(?:[.\-/](\d{1,2}))?/);
  const y = m ? m[1] : String(fallbackYear);
  const mo = m && m[2] ? m[2].padStart(2, "0") : "06";
  const d = m && m[3] ? m[3].padStart(2, "0") : "01";
  return `${y}-${mo}-${d}-01`;
}

export function normalizeBranchesInput(rawList: unknown): BranchDef[] {
  if (!Array.isArray(rawList) || !rawList.length) {
    throw new HttpError(400, "branches 必须是非空数组，至少保留一条主线。");
  }
  if (rawList.length > 16) {
    throw new HttpError(400, "单张时间线最多支持 16 条并行轨道。");
  }

  const seen = new Set<string>();
  const out: BranchDef[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Partial<BranchDef>;
    const id = sanitizeSlug(String(raw.id || ""), "分支 id");
    if (seen.has(id)) {
      throw new HttpError(400, `分支 id 重复：${id}`);
    }
    seen.add(id);

    const name = cleanString(raw.name, 48);
    if (!name) throw new HttpError(400, `分支 "${id}" 缺少名称 name。`);

    const color = cleanString(raw.color, 16);
    if (color && !HEX_COLOR_RE.test(color)) {
      throw new HttpError(400, `分支 "${id}" 的颜色 "${color}" 需为十六进制色值（如 #0a6fb1）。`);
    }

    const b: BranchDef = {
      id,
      code: cleanString(raw.code, 32) || id,
      name,
      shortName: cleanString(raw.shortName, 24) || name,
      role: cleanString(raw.role, 48),
      isTrunk: Boolean(raw.isTrunk),
      featured: Boolean(raw.featured),
      color: color || undefined,
      location: cleanString(raw.location, 120),
      coord: cleanString(raw.coord, 64),
      since: cleanString(raw.since, 32),
      description: cleanString(raw.description, 400),
    };
    if (raw.parentBranch) {
      b.parentBranch = sanitizeSlug(String(raw.parentBranch), "parentBranch");
    }
    if (Number.isFinite(Number(raw.order))) {
      b.order = Number(raw.order);
    }
    out.push(b);
  }

  for (const b of out) {
    if (b.parentBranch && !seen.has(b.parentBranch)) {
      throw new HttpError(400, `分支 "${b.id}" 的父分支 "${b.parentBranch}" 不存在。`);
    }
    if (b.parentBranch === b.id) {
      throw new HttpError(400, `分支 "${b.id}" 不能以自身作为父分支。`);
    }
  }

  return out;
}

const META_STRING_FIELDS: Array<keyof TimelineMeta> = [
  "organization",
  "shortName",
  "englishName",
  "badge",
  "title",
  "heroTitleLine1",
  "heroTitleAccent",
  "heroTitleTail",
  "subtitle",
  "foundedUtc8",
  "span",
  "coord",
  "branchesSectionEyebrow",
  "branchesSectionTitle",
];

/** 元信息只保留已知字段，链接走同一套白名单 */
function normalizeTimelineMeta(raw: unknown): TimelineMeta {
  if (!raw || typeof raw !== "object") return {};
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of META_STRING_FIELDS) {
    if (src[key] !== undefined) out[key] = cleanString(src[key], 400);
  }
  if (Array.isArray(src.stats)) {
    out.stats = src.stats
      .filter((s) => s && typeof s === "object")
      .map((s) => ({
        value: cleanString((s as Record<string, unknown>).value, 24),
        unit: cleanString((s as Record<string, unknown>).unit, 12),
        label: cleanString((s as Record<string, unknown>).label, 40),
      }))
      .filter((s) => s.value && s.label)
      .slice(0, 8);
  }
  if (Array.isArray(src.siteLinks)) {
    out.siteLinks = src.siteLinks
      .filter((l) => l && typeof l === "object")
      .map((l) => ({
        label: cleanString((l as Record<string, unknown>).label, 60),
        href: cleanString((l as Record<string, unknown>).href, 300),
      }))
      .filter((l) => l.label && isSafeHref(l.href))
      .slice(0, 12);
  }
  return out as TimelineMeta;
}

export function normalizeMetaInput(raw: Partial<MetaDocument>): MetaDocument {
  const eras: EraDef[] = Array.isArray(raw.eras)
    ? raw.eras
        .map((e) => ({
          id: sanitizeSlug(String(e?.id || ""), "era id"),
          code: cleanString(e?.code, 24),
          title: cleanString(e?.title, 80),
          span: cleanString(e?.span, 32),
          summary: cleanString(e?.summary, 240),
        }))
        .filter((e) => e.title)
    : [];

  return {
    version: Number(raw.version) || 2,
    meta: normalizeTimelineMeta(raw.meta),
    eras,
  };
}

export function validateBundleIntegrity(bundle: TimelineBundle): void {
  const branchIds = new Set(bundle.branches.map((b) => b.id));
  if (!branchIds.size) {
    throw new HttpError(400, "至少需要保留一条时间线分支。");
  }

  const eventIds = new Set<string>();
  for (const ev of bundle.events) {
    if (eventIds.has(ev.id)) {
      throw new HttpError(400, `事件 id 重复：${ev.id}`);
    }
    eventIds.add(ev.id);

    if (!branchIds.has(ev.branch)) {
      throw new HttpError(400, `事件 "${ev.id}" 引用了不存在的分支 "${ev.branch}"。`);
    }
    if (ev.fromBranch && !branchIds.has(ev.fromBranch)) {
      throw new HttpError(400, `事件 "${ev.id}" 的 fromBranch "${ev.fromBranch}" 不存在。`);
    }
    for (const tid of ev.linksTo || []) {
      if (!branchIds.has(tid)) {
        throw new HttpError(400, `事件 "${ev.id}" 的 linksTo "${tid}" 不存在。`);
      }
    }
    for (const sid of ev.mergeFrom || []) {
      if (!branchIds.has(sid)) {
        throw new HttpError(400, `事件 "${ev.id}" 的 mergeFrom "${sid}" 不存在。`);
      }
    }
  }
  const galleryIds = new Set<string>();
  for (const g of bundle.gallery || []) {
    if (galleryIds.has(g.id)) {
      throw new HttpError(400, `照片墙照片 id 重复：${g.id}`);
    }
    galleryIds.add(g.id);
    if (g.branch && !branchIds.has(g.branch)) {
      throw new HttpError(400, `照片墙照片 "${g.caption || g.id}" 引用了不存在的分支 "${g.branch}"。`);
    }
  }
}

export interface DecodedPhotoBlob {
  ext: string;
  mime: string;
  base64: string;
  byteLength: number;
  caption: string;
  credit: string;
}

function startsWithBytes(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  return sig.every((b, i) => bytes[offset + i] === b);
}

/** 按文件头确认图片真实格式，防止把任意文件伪装成图片写进仓库 */
function sniffImageMime(base64: string): string | null {
  let head: Uint8Array;
  try {
    const bin = atob(base64.slice(0, 24));
    head = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (startsWithBytes(head, [0x52, 0x49, 0x46, 0x46]) && startsWithBytes(head, [0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  if (startsWithBytes(head, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWithBytes(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  return null;
}

export function validatePendingPhoto(upload: PendingPhotoUpload): DecodedPhotoBlob {
  const dataUrl = String(upload?.dataUrl || "").trim();
  const match = dataUrl.match(/^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    throw new HttpError(400, "图片格式不支持，仅允许 WebP / JPEG / PNG。");
  }
  const mime = match[1];
  const base64 = match[2];
  if (sniffImageMime(base64) !== mime) {
    throw new HttpError(400, "图片内容与声明的格式不一致。");
  }
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const byteLength = Math.floor((base64.length * 3) / 4) - padding;
  if (byteLength > MAX_IMAGE_BYTES) {
    throw new HttpError(400, "单张照片压缩后仍超过 520KB 上限，请适当缩小尺寸。");
  }
  const ext = mime === "image/webp" ? "webp" : mime === "image/png" ? "png" : "jpg";
  return {
    ext,
    mime,
    base64,
    byteLength,
    caption: cleanString(upload.caption, 140),
    credit: cleanString(upload.credit, 60),
  };
}

/** 键排序后的 JSON，用于比较两个事件内容是否相同（不受字段顺序影响） */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** 按 sortKey 排序，相同时按 id 排序；与 scripts/build-bundle.mjs 保持完全一致，保证 CI 重建结果不抖动 */
export function compareEvents(a: EventItem, b: EventItem): number {
  const ka = String(a.sortKey || a.date);
  const kb = String(b.sortKey || b.date);
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortEventsChronologically(events: EventItem[]): EventItem[] {
  return [...events].sort(compareEvents);
}

/** 照片墙照片：日期与排序键规则与节点一致 */
export function normalizeGalleryInput(raw: Partial<GalleryItem>, id: string, src: string): GalleryItem {
  const date = cleanString(raw.date, 40);
  if (!date) throw new HttpError(400, "请填写照片的拍摄时间（如 2019 或 2019.06）。");
  const yearMatch = date.match(/(\d{4})/);
  if (!yearMatch) throw new HttpError(400, "拍摄时间需包含四位年份，如 2019 或 2019.06。");
  const year = Number(yearMatch[1]);
  const caption = cleanString(raw.caption, 140);
  if (!caption) throw new HttpError(400, "请为每张照片填写说明。");

  const item: GalleryItem = {
    id: sanitizeSlug(id, "照片 id"),
    src,
    caption,
    credit: cleanString(raw.credit, 60),
    date,
    year,
    sortKey: deriveSortKey(date, year),
  };
  if (raw.branch) item.branch = sanitizeSlug(String(raw.branch), "所属分支");
  if (raw.eventId) item.eventId = sanitizeSlug(String(raw.eventId), "关联节点");
  return item;
}

/** 与 scripts/build-bundle.mjs 的 compareGallery 保持一致 */
export function compareGallery(a: GalleryItem, b: GalleryItem): number {
  if (a.sortKey !== b.sortKey) return a.sortKey < b.sortKey ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 固定字段顺序与排序，保证站点写出的 bundle 与 CI 从 data/ 重建的结果逐字节相同。
 */
export function canonicalBundle(b: TimelineBundle): TimelineBundle {
  return {
    version: b.version,
    meta: b.meta,
    branches: b.branches,
    eras: b.eras,
    events: sortEventsChronologically(b.events || []),
    gallery: [...(b.gallery || [])].sort(compareGallery),
  };
}
