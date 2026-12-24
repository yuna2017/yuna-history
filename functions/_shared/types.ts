export type UserRole = "admin" | "contributor";

export interface AccessCodeEntry {
  code: string;
  role: UserRole;
  name: string;
  label?: string;
  allowCustomName?: boolean;
}

export interface SessionUser {
  name: string;
  role: UserRole;
  label: string;
  exp: number;
  /** 登录所用安全码的 HMAC 指纹；安全码被删除或更换后会话立即失效 */
  kid: string;
}

/** 返回给前端的会话信息（不含指纹） */
export type PublicSessionUser = Omit<SessionUser, "kid">;

export interface Env {
  SITE_NAME?: string;
  GITHUB_REPO?: string;
  GITHUB_BRANCH?: string;
  /** 草稿分支名，默认 draft */
  GITHUB_DRAFT_BRANCH?: string;
  GITHUB_TOKEN?: string;
  GITHUB_COMMIT_AUTHOR_NAME?: string;
  GITHUB_COMMIT_AUTHOR_EMAIL?: string;
  TIMELINE_CACHE_TTL?: string;
  ACCESS_CODES?: string;
  SESSION_SECRET?: string;
  /**
   * 后台签发的投稿码与登录失败计数。
   * 未绑定时：无法签发投稿码（只有配置里的管理员码可登录），限流退化为单实例内存计数
   */
  AUTH_KV?: KVNamespace;
  /** 仅本地开发服务器设置：GitHub 接口由本地模拟仓库提供 */
  DEV_MOCK_GITHUB?: string;
  ASSETS?: { fetch(request: Request | string): Promise<Response> };
}

export interface BranchDef {
  id: string;
  code: string;
  name: string;
  shortName: string;
  role?: string;
  isTrunk?: boolean;
  featured?: boolean;
  parentBranch?: string;
  order?: number;
  color?: string;
  softBg?: string;
  borderColor?: string;
  location?: string;
  coord?: string;
  since?: string;
  description?: string;
}

export interface EraDef {
  id: string;
  code?: string;
  title: string;
  span?: string;
  summary?: string;
}

export interface EventPhoto {
  src: string;
  caption?: string;
  credit?: string;
}

export interface PendingPhotoUpload {
  filename?: string;
  dataUrl: string;
  caption?: string;
  credit?: string;
}

export interface EventLink {
  label: string;
  href: string;
}

export interface EventQuote {
  text: string;
  author?: string;
}

export type EventKind = "root" | "branch-start" | "milestone" | "sync" | "merge";

export interface EventItem {
  id: string;
  date: string;
  sortKey?: string;
  year: number;
  term?: string;
  branch: string;
  kind?: EventKind;
  fromBranch?: string;
  linksTo?: string[];
  mergeFrom?: string[];
  era?: string;
  ref?: string;
  title: string;
  summary?: string;
  details?: string[];
  departments?: string[];
  tags?: string[];
  location?: string;
  quote?: EventQuote;
  photos?: EventPhoto[];
  links?: EventLink[];
  source?: string;
  sample?: boolean;
}

export interface TimelineMeta {
  organization?: string;
  shortName?: string;
  englishName?: string;
  badge?: string;
  title?: string;
  heroTitleLine1?: string;
  heroTitleAccent?: string;
  heroTitleTail?: string;
  subtitle?: string;
  foundedUtc8?: string;
  span?: string;
  coord?: string;
  branchesSectionEyebrow?: string;
  branchesSectionTitle?: string;
  stats?: Array<{ value: string; unit?: string; label: string }>;
  siteLinks?: EventLink[];
}

export interface MetaDocument {
  version: number;
  meta: TimelineMeta;
  eras: EraDef[];
}

/** 照片墙里单独上传的照片（节点里的照片不在这里，展示时从 events 汇总） */
export interface GalleryItem {
  id: string;
  src: string;
  caption: string;
  credit?: string;
  date: string;
  year: number;
  sortKey: string;
  /** 可选：归属的分支 */
  branch?: string;
  /** 可选：关联的节点（节点被删除后保留字段，前端不再显示跳转） */
  eventId?: string;
}

export interface TimelineBundle {
  version: number;
  meta: TimelineMeta;
  branches: BranchDef[];
  eras: EraDef[];
  events: EventItem[];
  gallery?: GalleryItem[];
}
