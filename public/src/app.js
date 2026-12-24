// app.js —— YUNA 可扩展分支时间线主控制器（支持在线 /api/timeline 实时读取 + 安全码在线编辑）。

import {
  normalizeBranches,
  branchStyleVars,
  computeRailMetrics,
  renderHeroMiniGraph,
  renderOverviewGraph,
  renderVerticalGraph,
} from "./graph-engine.js";
import { createEditorController } from "./editor.js";
import { closeDialog, openDialog, scrollBehavior } from "./dialog.js";

const STATIC_BUNDLE_URL = "./data/timeline.bundle.json";

const state = {
  rawData: null,
  branches: [],
  branchMap: new Map(),
  eras: [],
  eraMap: new Map(),
  events: [],
  departments: [],
  minYear: 2017,
  maxYear: new Date().getFullYear(),

  activeBranch: "all",
  activeDept: "all",
  search: "",
  sortDir: "asc",
  showSamples: true,
  expandedIds: new Set(),
  expandAll: false,
  activeEventId: null,
  isCustomSource: false,

  editMode: false,
  isAdmin: false,

  // 审核预览：时间线临时显示“合并后”的样子，不影响存档
  previewing: false,
  previewFocusId: null,
  previewGalleryIds: new Set(),

  // 当前显示的数据来源：public（主线）或 draft（管理员编辑时的草稿）
  source: "public",
  galleryLimit: 24,
};

const dom = {
  scrollProgress: document.querySelector("[data-scroll-progress]"),
  brandShort: document.querySelector("[data-brand-short]"),
  heroBadge: document.querySelector("[data-hero-badge]"),
  heroCoord: document.querySelector("[data-hero-coord]"),
  heroLine1: document.querySelector("[data-hero-line1]"),
  heroAccent: document.querySelector("[data-hero-accent]"),
  heroTail: document.querySelector("[data-hero-tail]"),
  heroSubtitle: document.querySelector("[data-hero-subtitle]"),
  heroSpan: document.querySelector("[data-hero-span]"),
  topologySummary: document.querySelector("[data-topology-summary]"),
  heroMiniSvg: document.querySelector("[data-hero-mini-svg]"),
  heroBranches: document.querySelector("[data-hero-branches]"),
  heroStats: document.querySelector("[data-hero-stats]"),

  uptimeDays: document.querySelector("[data-uptime-days]"),
  uptimeHours: document.querySelector("[data-uptime-hours]"),
  uptimeMins: document.querySelector("[data-uptime-mins]"),
  uptimeSecs: document.querySelector("[data-uptime-secs]"),

  overviewLegend: document.querySelector("[data-overview-legend]"),
  overviewWrap: document.querySelector("[data-overview-wrap]"),
  overviewSvg: document.querySelector("[data-overview-svg]"),
  overviewTooltip: document.querySelector("[data-overview-tooltip]"),

  resultCount: document.querySelector("[data-result-count]"),
  branchTabs: document.querySelector("[data-branch-tabs]"),
  deptChips: document.querySelector("[data-dept-chips]"),
  searchInput: document.querySelector("[data-search-input]"),
  sortToggle: document.querySelector("[data-sort-toggle]"),
  sortLabel: document.querySelector("[data-sort-label]"),
  expandAllBtn: document.querySelector("[data-expand-all]"),
  expandLabel: document.querySelector("[data-expand-label]"),
  sampleToggleWrap: document.querySelector("[data-sample-toggle-wrap]"),
  showSamplesInput: document.querySelector("[data-show-samples]"),

  graphShell: document.querySelector("[data-graph-shell]"),
  laneHeaderRails: document.querySelector("[data-lane-header-rails]"),
  graphStage: document.querySelector("[data-graph-stage]"),
  graphSvg: document.querySelector("[data-graph-svg]"),
  graphRows: document.querySelector("[data-graph-rows]"),
  emptyState: document.querySelector("[data-empty-state]"),
  resetFiltersBtn: document.querySelector("[data-reset-filters]"),

  branchesEyebrow: document.querySelector("[data-branches-eyebrow]"),
  branchesTitle: document.querySelector("[data-branches-title]"),
  officeCards: document.querySelector("[data-office-cards]"),


  footerOrg: document.querySelector("[data-footer-org]"),
  footerSub: document.querySelector("[data-footer-sub]"),
  footerLinks: document.querySelector("[data-footer-links]"),

  lightbox: document.querySelector("[data-lightbox]"),
  lightboxClose: document.querySelector("[data-lightbox-close]"),
  lightboxImg: document.querySelector("[data-lightbox-img]"),
  lightboxCaption: document.querySelector("[data-lightbox-caption]"),
  lightboxEvent: document.querySelector("[data-lightbox-event]"),

  gallerySection: document.querySelector("[data-gallery-section]"),
  galleryYears: document.querySelector("[data-gallery-years]"),
  galleryCount: document.querySelector("[data-gallery-count]"),
  galleryEmpty: document.querySelector("[data-gallery-empty]"),
  galleryUpload: document.querySelector("[data-gallery-upload]"),
  galleryMoreWrap: document.querySelector("[data-gallery-more-wrap]"),
  galleryMore: document.querySelector("[data-gallery-more]"),
  navGallery: document.querySelector("[data-nav-gallery]"),
  toast: document.querySelector("[data-toast]"),
  filterFab: document.querySelector("[data-filter-fab]"),
  filterFabState: document.querySelector("[data-filter-fab-state]"),
  toolbar: document.querySelector(".toolbar-sticky"),
  previewBanner: document.querySelector("[data-preview-banner]"),
  previewLabel: document.querySelector("[data-preview-label]"),
  previewBack: document.querySelector("[data-preview-back]"),
  previewExit: document.querySelector("[data-preview-exit]"),
};

let toastTimer = null;
let uptimeTimer = null;
let resizeObserver = null;
let scrollSpyObserver = null;
let currentVisibleEvents = [];
let editor = null;

function showToast(msg) {
  if (!dom.toast) return;
  dom.toast.textContent = msg;
  dom.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.hidden = true;
  }, 2800);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** 链接只放行站内路径、页内锚点与 http(s)；其余（javascript: 等）替换为 # */
function safeHref(href) {
  const h = String(href || "").trim();
  if ((h.startsWith("/") && !h.startsWith("//")) || h.startsWith("#")) return h;
  try {
    const u = new URL(h);
    return u.protocol === "https:" || u.protocol === "http:" ? h : "#";
  } catch {
    return "#";
  }
}

function validateDataset(data) {
  if (!data || typeof data !== "object") throw new Error("JSON 根节点必须是对象");
  if (!Array.isArray(data.branches) || !data.branches.length) throw new Error("缺少 branches 数组");
  if (!Array.isArray(data.events) || !data.events.length) throw new Error("缺少 events 数组");
}

function hydrateData(data, { isCustom = false, preserveFilters = false } = {}) {
  validateDataset(data);

  state.rawData = data;
  state.isCustomSource = isCustom;
  state.branches = normalizeBranches(data.branches);
  state.branchMap = new Map(state.branches.map((b) => [b.id, b]));
  state.eras = Array.isArray(data.eras) ? data.eras : [];
  state.eraMap = new Map(state.eras.map((e) => [e.id, e]));
  state.events = [...data.events].sort((a, b) =>
    String(a.sortKey || a.date).localeCompare(String(b.sortKey || b.date)),
  );

  const deptSet = new Set();
  const years = [];
  for (const ev of state.events) {
    if (Number.isFinite(Number(ev.year))) years.push(Number(ev.year));
    if (Array.isArray(ev.departments)) ev.departments.forEach((d) => deptSet.add(d));
  }
  state.departments = [...deptSet];
  state.minYear = years.length ? Math.min(...years) : 2017;
  state.maxYear = years.length ? Math.max(...years) : new Date().getFullYear();

  if (!preserveFilters || (state.activeBranch !== "all" && !state.branchMap.has(state.activeBranch))) {
    state.activeBranch = "all";
  }
  if (!preserveFilters) {
    state.activeDept = "all";
    state.search = "";
    state.expandedIds.clear();
    state.expandAll = false;
    state.activeEventId = state.events[0]?.id || null;
    if (dom.searchInput) dom.searchInput.value = "";
  }


  const colors = state.branches.map((b) => b.color);
  if (colors.length >= 2) {
    document.documentElement.style.setProperty(
      "--progress-grad",
      `linear-gradient(90deg, ${colors.join(", ")})`,
    );
    const stops = colors
      .map((c, i) => `${c} ${Math.round(((i + 1) / (colors.length + 1)) * 100)}%`)
      .join(", ");
    document.documentElement.style.setProperty(
      "--horizon-grad",
      `linear-gradient(90deg, transparent, ${stops}, transparent)`,
    );
  }

  renderStaticSections();
  renderFilterControls();
  renderAllGraphs();
  renderGallery();
  startUptimeClock(data.meta?.foundedUtc8);
}

// ---------- 照片墙 ----------

/** 照片墙的全部照片：单独上传的照片 + 各节点里的照片，按时间倒序 */
function collectWallPhotos() {
  const items = (state.rawData?.gallery || []).map((g) => ({
    key: `g:${g.id}`,
    galleryId: g.id,
    src: g.src,
    caption: g.caption,
    credit: g.credit || "",
    date: g.date,
    year: Number(g.year) || Number(String(g.date).slice(0, 4)),
    sortKey: g.sortKey || g.date,
    branch: g.branch || "",
    eventId: g.eventId && state.events.some((e) => e.id === g.eventId) ? g.eventId : "",
  }));
  for (const ev of state.events) {
    (ev.photos || []).forEach((p, i) => {
      items.push({
        key: `e:${ev.id}:${i}`,
        galleryId: "",
        src: p.src,
        caption: p.caption || ev.title,
        credit: p.credit || "",
        date: ev.date,
        year: Number(ev.year),
        sortKey: `${ev.sortKey || ev.date}-${String(i).padStart(2, "0")}`,
        branch: ev.branch,
        eventId: ev.id,
      });
    });
  }
  return items.sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0));
}

function renderWallTile(p) {
  const b = state.branchMap.get(p.branch);
  const ev = p.eventId ? state.events.find((e) => e.id === p.eventId) : null;
  const target = p.galleryId && state.previewGalleryIds.has(p.galleryId);
  const cap = `${p.caption}${p.credit ? ` · 供图：${p.credit}` : ""}`;
  const editBtns =
    state.editMode && state.isAdmin && p.galleryId && !state.previewing
      ? `<span class="wall-tile-actions">
           <button type="button" class="event-toggle-btn" data-gallery-edit="${escapeHtml(p.galleryId)}">编辑</button>
           <button type="button" class="event-toggle-btn is-danger" data-gallery-delete="${escapeHtml(p.galleryId)}">删除</button>
         </span>`
      : "";
  return `
    <figure class="wall-tile${target ? " is-preview-target" : ""}" style="${branchStyleVars(b)}">
      <button
        type="button"
        class="wall-tile-img"
        data-wall-open
        data-lightbox-src="${escapeHtml(p.src)}"
        data-lightbox-cap="${escapeHtml(cap)}"
        data-wall-event="${escapeHtml(p.eventId)}"
      >
        <img src="${escapeHtml(p.src)}" alt="${escapeHtml(p.caption)}" loading="lazy" decoding="async" />
      </button>
      <figcaption>
        <span class="wall-tile-caption">${escapeHtml(p.caption)}</span>
        <span class="wall-tile-meta">
          ${target ? `<span class="preview-badge">待审核</span>` : ""}
          <time class="num-tabular">${escapeHtml(p.date)}</time>
          ${b ? `<span class="branch-dot" aria-hidden="true"></span>${escapeHtml(b.shortName)}` : ""}
          ${ev ? `<span class="wall-tile-event">· ${escapeHtml(ev.title)}</span>` : ""}
        </span>
        ${editBtns}
      </figcaption>
    </figure>`;
}

function renderGallery() {
  if (!dom.gallerySection) return;
  const photos = collectWallPhotos();
  const loggedIn = state.editMode;
  const show = photos.length > 0 || loggedIn;
  dom.gallerySection.hidden = !show;
  if (dom.navGallery) dom.navGallery.hidden = !show;
  if (dom.galleryUpload) dom.galleryUpload.hidden = !loggedIn || state.previewing;
  if (!show) return;

  if (dom.galleryCount) dom.galleryCount.textContent = photos.length ? `共 ${photos.length} 张` : "";
  if (dom.galleryEmpty) dom.galleryEmpty.hidden = photos.length > 0;

  // 预览时把待审核的照片全部显示出来
  const limit = state.previewGalleryIds.size ? photos.length : state.galleryLimit;
  const shown = photos.slice(0, limit);
  const byYear = new Map();
  for (const p of shown) {
    if (!byYear.has(p.year)) byYear.set(p.year, []);
    byYear.get(p.year).push(p);
  }
  dom.galleryYears.innerHTML = [...byYear.entries()]
    .map(
      ([year, list]) => `
      <section class="wall-year" aria-label="${year} 年">
        <h3 class="wall-year-title num-tabular">${year}</h3>
        <div class="wall-grid">${list.map(renderWallTile).join("")}</div>
      </section>`,
    )
    .join("");
  if (dom.galleryMoreWrap) dom.galleryMoreWrap.hidden = shown.length >= photos.length;
}

function renderStaticSections() {
  const meta = state.rawData.meta || {};

  // 时间线持续维护：跨度默认写成“起始年 — 至今”，meta.span 可覆盖
  const spanText = meta.span || `${state.minYear} — 至今`;
  if (meta.title) {
    document.title = `${meta.title} · ${meta.organization || "燕山大学大学生网络信息协会"}`;
  }
  if (dom.brandShort && meta.shortName) dom.brandShort.textContent = meta.shortName;
  if (dom.heroBadge && meta.badge) dom.heroBadge.textContent = meta.badge;
  if (dom.heroCoord && meta.coord) dom.heroCoord.textContent = meta.coord;
  if (dom.heroLine1 && meta.heroTitleLine1) dom.heroLine1.textContent = meta.heroTitleLine1;
  if (dom.heroAccent && meta.heroTitleAccent) dom.heroAccent.textContent = meta.heroTitleAccent;
  if (dom.heroTail && meta.heroTitleTail !== undefined) dom.heroTail.textContent = meta.heroTitleTail;
  if (dom.heroSubtitle && meta.subtitle) dom.heroSubtitle.textContent = meta.subtitle;
  if (dom.heroSpan) dom.heroSpan.textContent = spanText;

  const trunkCount = state.branches.filter((b) => b.isTrunk).length;
  const sideCount = state.branches.length - trunkCount;
  if (dom.topologySummary) {
    dom.topologySummary.textContent =
      trunkCount > 0 && sideCount > 0
        ? `TOPOLOGY · ${trunkCount} TRUNK + ${sideCount} BRANCHES`
        : `TOPOLOGY · ${state.branches.length} TRACKS`;
  }

  if (dom.heroBranches) {
    dom.heroBranches.innerHTML = state.branches
      .map(
        (b) => `
      <button
        type="button"
        class="branch-mini-card"
        style="${branchStyleVars(b)}"
        data-hero-branch="${escapeHtml(b.id)}"
        aria-pressed="false"
      >
        <span class="branch-dot" aria-hidden="true"></span>
        <span>
          <span class="branch-mini-title">
            <strong>${escapeHtml(b.name)}</strong>
            <span class="branch-code">${escapeHtml(b.code)}</span>
            ${b.isTrunk ? `<span class="branch-badge" style="${branchStyleVars(b)}">主线</span>` : ""}
          </span>
          <span class="branch-mini-loc">${escapeHtml(b.location || b.role || "")}</span>
        </span>
        <span class="branch-mini-since">${escapeHtml(b.since || "")}</span>
      </button>
    `,
      )
      .join("");
  }

  const stats = Array.isArray(meta.stats) ? meta.stats : [];
  if (dom.heroStats) {
    dom.heroStats.innerHTML = stats
      .map((s) => {
        let val = s.value;
        if (val === "auto:years") {
          val = String(yearsSinceFounding(meta.foundedUtc8));
        } else if (val === "auto:branches") {
          val = trunkCount > 0 && sideCount > 0 ? `${trunkCount} + ${sideCount}` : String(state.branches.length);
        } else if (val === "auto:events") {
          val = String(state.events.length);
        }
        return `
        <div class="kpi-tile">
          <strong>${escapeHtml(val)}<small>${escapeHtml(s.unit || "")}</small></strong>
          <span>${escapeHtml(s.label || "")}</span>
        </div>
      `;
      })
      .join("");
  }

  if (dom.branchesEyebrow && meta.branchesSectionEyebrow) {
    dom.branchesEyebrow.textContent = meta.branchesSectionEyebrow;
  }
  if (dom.branchesTitle && meta.branchesSectionTitle) {
    dom.branchesTitle.textContent = meta.branchesSectionTitle;
  }

  const showcaseBranches = state.branches.filter((b) => b.featured);
  const cardsToRender = showcaseBranches.length
    ? showcaseBranches
    : state.branches.filter((b) => !b.isTrunk).length
      ? state.branches.filter((b) => !b.isTrunk)
      : state.branches;

  if (dom.officeCards) {
    dom.officeCards.innerHTML = cardsToRender
      .map((b) => {
        const count = state.events.filter(
          (e) =>
            e.branch === b.id ||
            (Array.isArray(e.linksTo) && e.linksTo.includes(b.id)) ||
            (Array.isArray(e.mergeFrom) && e.mergeFrom.includes(b.id)),
        ).length;
        return `
        <article class="office-card" style="${branchStyleVars(b)}">
          <div class="office-card-head">
            <div>
              <span class="branch-badge" style="${branchStyleVars(b)}">
                <span class="branch-dot" aria-hidden="true"></span>
                ${escapeHtml(b.code)}
              </span>
              <h3 style="margin-top:8px">${escapeHtml(b.name)}</h3>
            </div>
            <button type="button" class="event-toggle-btn" data-jump-branch="${escapeHtml(b.id)}">
              聚焦此支线
            </button>
          </div>
          <p>${escapeHtml(b.description || "")}</p>
          <dl class="office-kv">
            ${b.location ? `<div class="office-kv-row"><dt>据点位置</dt><dd>${escapeHtml(b.location)}</dd></div>` : ""}
            ${b.coord ? `<div class="office-kv-row"><dt>校园坐标</dt><dd>${escapeHtml(b.coord)}</dd></div>` : ""}
            ${b.since ? `<div class="office-kv-row"><dt>启用时间</dt><dd>${escapeHtml(b.since)}</dd></div>` : ""}
            <div class="office-kv-row"><dt>关联节点</dt><dd>${count} 条</dd></div>
          </dl>
        </article>
      `;
      })
      .join("");
  }

  if (dom.footerOrg) {
    dom.footerOrg.textContent = `${meta.organization || "YUNA"}${meta.shortName ? `（${meta.shortName}）` : ""}`;
  }
  if (dom.footerSub) {
    dom.footerSub.textContent = `${spanText} · ${meta.title || "分支时间线"}`;
  }
  if (dom.footerLinks && Array.isArray(meta.siteLinks)) {
    dom.footerLinks.innerHTML = meta.siteLinks
      .map(
        (l) =>
          `<a href="${escapeHtml(safeHref(l.href))}" target="_blank" rel="noopener">${escapeHtml(l.label)}</a>`,
      )
      .join("");
  }

  syncSampleToggle();
}

const FILTER_ATTRS = ["data-branch-filter", "data-legend-branch", "data-dept-filter"];

/** 记下当前聚焦的筛选按钮，重绘后把焦点还回去（键盘用户不会被甩回页面顶部） */
function captureFilterFocus() {
  const active = document.activeElement;
  if (!active) return null;
  for (const attr of FILTER_ATTRS) {
    if (active.hasAttribute?.(attr)) return { attr, value: active.getAttribute(attr) };
  }
  return null;
}

function restoreFilterFocus(saved) {
  if (!saved) return;
  const target = [...document.querySelectorAll(`[${saved.attr}]`)].find(
    (el) => el.getAttribute(saved.attr) === saved.value,
  );
  target?.focus({ preventScroll: true });
}

/** “包含征集示例”开关只给编辑者用；访客始终看到全部节点 */
function syncSampleToggle() {
  const hasSamples = state.events.some((e) => e.sample);
  if (dom.sampleToggleWrap) dom.sampleToggleWrap.hidden = !(hasSamples && state.editMode);
  if (!state.editMode && !state.showSamples) {
    state.showSamples = true;
    if (dom.showSamplesInput) dom.showSamplesInput.checked = true;
  }
}

/** 成立至今的整年数（统计指标 auto:years） */
function yearsSinceFounding(foundedIso) {
  const start = new Date(foundedIso || "2017-07-14T00:00:00+08:00");
  if (Number.isNaN(start.getTime())) return 0;
  const now = new Date();
  let years = now.getFullYear() - start.getFullYear();
  if (now.getMonth() < start.getMonth() || (now.getMonth() === start.getMonth() && now.getDate() < start.getDate())) {
    years -= 1;
  }
  return Math.max(0, years);
}

/** 手机端悬浮“筛选”按钮上显示的当前筛选状态 */
function syncFilterFab() {
  if (!dom.filterFabState) return;
  const parts = [];
  if (state.activeBranch !== "all") parts.push(state.branchMap.get(state.activeBranch)?.shortName || state.activeBranch);
  if (state.activeDept !== "all") parts.push(state.activeDept);
  if (state.search.trim()) parts.push(`“${state.search.trim().slice(0, 8)}”`);
  dom.filterFabState.textContent = parts.length ? parts.join(" · ") : "全部";
  dom.filterFab?.classList.toggle("is-filtered", parts.length > 0);
}

function setupFilterFab() {
  if (!dom.filterFab || !dom.toolbar || !dom.graphShell || !("IntersectionObserver" in window)) return;
  let toolbarVisible = true;
  let listVisible = false;
  const update = () => {
    dom.filterFab.hidden = toolbarVisible || !listVisible;
  };
  new IntersectionObserver(([e]) => {
    toolbarVisible = e.isIntersecting;
    update();
  }).observe(dom.toolbar);
  new IntersectionObserver(([e]) => {
    listVisible = e.isIntersecting;
    update();
  }).observe(dom.graphShell);
  dom.filterFab.addEventListener("click", () => {
    const y = dom.toolbar.getBoundingClientRect().top + window.scrollY - stickyOffset();
    window.scrollTo({ top: Math.max(0, y), behavior: scrollBehavior() });
  });
}

function renderFilterControls() {
  syncFilterFab();
  const savedFocus = captureFilterFocus();
  renderFilterControlsInner();
  restoreFilterFocus(savedFocus);
}

function renderFilterControlsInner() {
  if (dom.branchTabs) {
    const allBtn = `
      <button
        type="button"
        class="branch-tab${state.activeBranch === "all" ? " is-active" : ""}"
        data-branch-filter="all"
        aria-pressed="${state.activeBranch === "all"}"
      >
        全部脉络（${state.branches.length}）
      </button>
    `;
    const branchBtns = state.branches
      .map(
        (b) => `
      <button
        type="button"
        class="branch-tab${state.activeBranch === b.id ? " is-active" : ""}"
        style="${branchStyleVars(b)}"
        data-branch-filter="${escapeHtml(b.id)}"
        aria-pressed="${state.activeBranch === b.id}"
      >
        <span class="branch-dot" aria-hidden="true"></span>
        ${escapeHtml(b.shortName)}
      </button>
    `,
      )
      .join("");
    dom.branchTabs.innerHTML = allBtn + branchBtns;
  }

  if (dom.overviewLegend) {
    const pills = [
      `<button type="button" class="legend-pill${state.activeBranch === "all" ? " is-active" : ""}" data-legend-branch="all" aria-pressed="${state.activeBranch === "all"}">全部显示</button>`,
      ...state.branches.map(
        (b) => `
        <button
          type="button"
          class="legend-pill${state.activeBranch === b.id ? " is-active" : ""}"
          style="${branchStyleVars(b)}"
          data-legend-branch="${escapeHtml(b.id)}"
          aria-pressed="${state.activeBranch === b.id}"
        >
          <span class="legend-line" aria-hidden="true"></span>
          ${escapeHtml(b.name)}
        </button>
      `,
      ),
    ].join("");

    dom.overviewLegend.innerHTML = `<div class="overview-legend-items">${pills}</div>`;
  }

  if (dom.deptChips) {
    if (!state.departments.length) {
      dom.deptChips.innerHTML = "";
    } else {
      const chips = [
        `<button type="button" class="dept-chip${state.activeDept === "all" ? " is-active" : ""}" data-dept-filter="all" aria-pressed="${state.activeDept === "all"}">全部方向</button>`,
        ...state.departments.map(
          (d) => `
          <button
            type="button"
            class="dept-chip${state.activeDept === d ? " is-active" : ""}"
            data-dept-filter="${escapeHtml(d)}"
            aria-pressed="${state.activeDept === d}"
          >
            ${escapeHtml(d)}
          </button>
        `,
        ),
      ].join("");
      dom.deptChips.innerHTML = chips;
    }
  }

  dom.heroBranches?.querySelectorAll("[data-hero-branch]").forEach((btn) => {
    const id = btn.getAttribute("data-hero-branch");
    const isSel = state.activeBranch === id;
    btn.classList.toggle("is-selected", isSel);
    btn.setAttribute("aria-pressed", String(isSel));
  });

  if (dom.sortLabel) {
    dom.sortLabel.textContent =
      state.sortDir === "asc"
        ? `${state.minYear} → ${state.maxYear}`
        : `${state.maxYear} → ${state.minYear}`;
  }
  if (dom.sortToggle) dom.sortToggle.setAttribute("aria-pressed", String(state.sortDir === "desc"));
  if (dom.expandLabel) dom.expandLabel.textContent = state.expandAll ? "全部收起" : "全部展开";
  if (dom.expandAllBtn) dom.expandAllBtn.setAttribute("aria-pressed", String(state.expandAll));
}

function getFilteredEvents() {
  const q = state.search.trim().toLowerCase();
  const filtered = state.events.filter((ev) => {
    if (!state.showSamples && ev.sample) return false;

    if (state.activeBranch !== "all") {
      const matchesDirect = ev.branch === state.activeBranch;
      const matchesLink = Array.isArray(ev.linksTo) && ev.linksTo.includes(state.activeBranch);
      const matchesMerge = Array.isArray(ev.mergeFrom) && ev.mergeFrom.includes(state.activeBranch);
      if (!matchesDirect && !matchesLink && !matchesMerge) return false;
    }

    if (state.activeDept !== "all") {
      if (!Array.isArray(ev.departments) || !ev.departments.includes(state.activeDept)) return false;
    }

    if (q) {
      const branch = state.branchMap.get(ev.branch);
      const haystack = [
        ev.date,
        ev.year,
        ev.term,
        ev.ref,
        ev.title,
        ev.summary,
        ev.location,
        ...(ev.details || []),
        ...(ev.tags || []),
        ...(ev.departments || []),
        branch?.name,
        branch?.code,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    return true;
  });

  return state.sortDir === "asc" ? filtered : [...filtered].reverse();
}

function syncRailLayout() {
  const metrics = computeRailMetrics(state.branches.length);
  if (dom.graphShell) {
    dom.graphShell.style.setProperty("--rail-w", `${metrics.width}px`);
  }
  if (dom.laneHeaderRails) {
    // 轨道间距比标签窄：标签上下交错排两行；仍放不下时只显示代码最后一段（east/102 -> 102）
    const stagger = state.branches.length > 1 && metrics.gap < 64;
    const compact = metrics.gap < 40;
    dom.laneHeaderRails.innerHTML = state.branches
      .map((b, idx) => {
        const isDimmed = state.activeBranch !== "all" && state.activeBranch !== b.id;
        const isActive = state.activeBranch === b.id;
        const label = compact ? String(b.code).split("/").pop() : b.code;
        const row = stagger ? (idx % 2 === 0 ? " is-row-a" : " is-row-b") : "";
        return `
        <span
          class="lane-col-label${row}${isDimmed ? " is-dimmed" : ""}${isActive ? " is-active" : ""}"
          style="left:${metrics.xs[idx]}px;${branchStyleVars(b)}"
          title="${escapeHtml(b.name)} (${escapeHtml(b.code)})"
        >
          <span class="lane-col-dot" aria-hidden="true"></span>
          <span class="lane-col-text">${escapeHtml(label)}</span>
        </span>
      `;
      })
      .join("");
  }
}

/**
 * 节点卡片本体。时间线与审核面板共用：
 * interactive=false 时用于只读预览（不出现编辑 / 展开 / 复制链接按钮，详情直接展开）
 */
function renderEventCard(ev, { expanded = false, interactive = true } = {}) {
  const b = state.branchMap.get(ev.branch);
  const isKeyNode = ev.kind === "root" || ev.kind === "branch-start" || ev.kind === "merge";
  const hasDetails =
    (Array.isArray(ev.details) && ev.details.length > 0) ||
    Boolean(ev.quote) ||
    (Array.isArray(ev.photos) && ev.photos.length > 0) ||
    (Array.isArray(ev.links) && ev.links.length > 0);

  const relationTags = [];
  if (Array.isArray(ev.linksTo)) {
    ev.linksTo.forEach((id) => {
      const tb = state.branchMap.get(id);
      if (tb) relationTags.push(`联动 ${tb.shortName}`);
    });
  }
  if (ev.kind === "merge" && Array.isArray(ev.mergeFrom)) {
    const merged = ev.mergeFrom.map((id) => state.branchMap.get(id)?.shortName).filter(Boolean);
    if (merged.length) relationTags.push(`汇入 ${merged.join(" + ")}`);
  }

  const photosHtml =
    Array.isArray(ev.photos) && ev.photos.length
      ? `<div class="event-photos">
          ${ev.photos
            .map(
              (p) => `
            <button
              type="button"
              class="photo-thumb"
              data-lightbox-src="${escapeHtml(p.src)}"
              data-lightbox-cap="${escapeHtml(p.caption || ev.title)}${p.credit ? ` · 供图：${escapeHtml(p.credit)}` : ""}"
            >
              <img src="${escapeHtml(p.src)}" alt="${escapeHtml(p.caption || ev.title)}" loading="lazy" />
              <span>${escapeHtml(p.caption || "点击查看大图")}</span>
            </button>
          `,
            )
            .join("")}
        </div>`
      : "";

  const quoteHtml = ev.quote
    ? `<blockquote class="event-quote" style="${branchStyleVars(b)}">
         <p>“${escapeHtml(ev.quote.text)}”</p>
         ${ev.quote.author ? `<footer>— ${escapeHtml(ev.quote.author)}</footer>` : ""}
       </blockquote>`
    : "";

  const linksHtml =
    Array.isArray(ev.links) && ev.links.length
      ? `<div class="event-links">
          ${ev.links
            .map(
              (l) =>
                `<a class="event-link" href="${escapeHtml(safeHref(l.href))}" target="_blank" rel="noopener">${escapeHtml(l.label)}<span class="arrow" aria-hidden="true"></span></a>`,
            )
            .join("")}
        </div>`
      : `<div></div>`;

  const normalTags = [...(ev.departments || []), ...(ev.tags || [])];
  const editBtnsHtml = interactive && state.editMode && !state.previewing
    ? `
      <button type="button" class="event-toggle-btn" data-edit-event="${escapeHtml(ev.id)}">编辑</button>
      ${state.isAdmin ? `<button type="button" class="event-toggle-btn is-danger" data-delete-event="${escapeHtml(ev.id)}">删除</button>` : ""}
    `
    : "";

  return `
        <div
          class="event-card is-kind-${escapeHtml(ev.kind || "milestone")}${state.previewFocusId === ev.id ? " is-preview-target" : ""}"
          style="${branchStyleVars(b)}"
        >
          <div class="event-meta">
            <time class="event-date num-tabular">${escapeHtml(ev.date)}</time>
            ${ev.term ? `<span class="event-term">${escapeHtml(ev.term)}</span>` : ""}
            <span class="branch-badge" style="${branchStyleVars(b)}">
              <span class="branch-dot" aria-hidden="true"></span>
              ${escapeHtml(b?.name || ev.branch)}
            </span>
            ${ev.ref ? `<code class="ref-pill${isKeyNode ? " is-key" : ""}">${escapeHtml(ev.ref)}</code>` : ""}
            ${ev.sample && (state.editMode || !interactive) ? `<span class="sample-badge">征集示例</span>` : ""}
            ${state.previewFocusId === ev.id && interactive ? `<span class="preview-badge">待审核</span>` : ""}
          </div>

          <div class="event-head-row">
            <h3 class="event-title">${escapeHtml(ev.title)}</h3>
            <div class="event-head-controls">
              ${editBtnsHtml}
              ${
                hasDetails && interactive
                  ? `<button
                      type="button"
                      class="event-toggle-btn"
                      data-toggle-event="${escapeHtml(ev.id)}"
                      aria-expanded="${expanded}"
                    >
                      ${expanded ? "收起详情" : "展开详情"}
                    </button>`
                  : ""
              }
            </div>
          </div>

          <p class="event-summary">${escapeHtml(ev.summary || "")}</p>

          <div class="event-foot-tags">
            <div class="tag-list">
              ${relationTags.map((t) => `<span class="tag is-link-tag">${escapeHtml(t)}</span>`).join("")}
              ${normalTags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join("")}
            </div>
            ${ev.location ? `<span class="event-location">${escapeHtml(ev.location)}</span>` : ""}
          </div>

          ${
            hasDetails
              ? `<div class="event-details" data-details-for="${escapeHtml(ev.id)}"${expanded ? "" : " hidden"}>
                  ${(ev.details || []).map((p) => `<p>${escapeHtml(p)}</p>`).join("")}
                  ${quoteHtml}
                  ${photosHtml}
                  <div class="event-actions">
                    ${linksHtml}
                    ${
                      interactive
                        ? `<button
                      type="button"
                      class="copy-anchor-btn"
                      data-copy-anchor="${escapeHtml(ev.id)}"
                    >
                      复制节点链接
                    </button>`
                        : ""
                    }
                  </div>
                </div>`
              : ""
          }
        </div>
  `;
}

function renderEventCardHtml(ev) {
  const expanded = state.expandAll || state.expandedIds.has(ev.id);
  return `
    <article
      class="event-row${state.activeEventId === ev.id ? " is-active" : ""}"
      id="event-${escapeHtml(ev.id)}"
      data-event-row="${escapeHtml(ev.id)}"
    >
      <div class="event-rail-cell" aria-hidden="true"></div>
      <div class="event-card-wrap">
        ${renderEventCard(ev, { expanded, interactive: true })}
      </div>
    </article>
  `;
}

function renderTimelineRows(visibleEvents) {
  if (!dom.graphRows) return;

  if (dom.resultCount) {
    const total = state.events.length;
    dom.resultCount.textContent =
      visibleEvents.length === total
        ? `共 ${total} 枚节点 · ${state.branches.length} 条脉络`
        : `显示 ${visibleEvents.length} / ${total} 枚节点`;
  }

  if (!visibleEvents.length) {
    dom.graphRows.innerHTML = "";
    if (dom.graphSvg) dom.graphSvg.innerHTML = "";
    if (dom.emptyState) dom.emptyState.hidden = false;
    return;
  }

  if (dom.emptyState) dom.emptyState.hidden = true;

  let html = "";
  let lastEraId = null;

  for (const ev of visibleEvents) {
    if (ev.era && ev.era !== lastEraId && state.eraMap.has(ev.era)) {
      const era = state.eraMap.get(ev.era);
      lastEraId = ev.era;
      html += `
        <div class="era-row">
          <div class="era-rail-spacer" aria-hidden="true"></div>
          <div class="era-banner">
            <div class="era-banner-left">
              <span class="era-code">${escapeHtml(era.code || "")}</span>
              <h3 class="era-title">${escapeHtml(era.title || "")}</h3>
            </div>
            <span class="era-span num-tabular">${escapeHtml(era.span || "")}</span>
          </div>
        </div>
      `;
    }
    html += renderEventCardHtml(ev);
  }

  dom.graphRows.innerHTML = html;
  setupScrollSpy();
}

function redrawVerticalSvg(visibleEvents) {
  if (!dom.graphSvg || !dom.graphStage) return;
  syncRailLayout();
  renderVerticalGraph({
    svg: dom.graphSvg,
    stageEl: dom.graphStage,
    branches: state.branches,
    visibleEvents,
    sortDir: state.sortDir,
    activeBranch: state.activeBranch,
    activeEventId: state.activeEventId,
  });
}

function renderOverview(visibleEvents) {
  const overviewEvents = state.showSamples
    ? state.events
    : state.events.filter((e) => !e.sample);
  const eventsForTop = overviewEvents.length ? overviewEvents : visibleEvents;

  if (dom.heroMiniSvg) {
    renderHeroMiniGraph({
      svg: dom.heroMiniSvg,
      branches: state.branches,
      events: eventsForTop,
      activeBranch: state.activeBranch,
    });
  }

  if (!dom.overviewSvg || !dom.overviewWrap) return;
  renderOverviewGraph({
    svg: dom.overviewSvg,
    tooltipEl: dom.overviewTooltip,
    wrapEl: dom.overviewWrap,
    branches: state.branches,
    eras: state.eras,
    events: eventsForTop,
    activeBranch: state.activeBranch,
    currentEventId: state.activeEventId,
    onSelectEvent: (eventId) => focusEventById(eventId, { expand: true, scroll: true }),
  });
}

function renderAllGraphs() {
  currentVisibleEvents = getFilteredEvents();
  syncRailLayout();
  renderTimelineRows(currentVisibleEvents);
  renderOverview(currentVisibleEvents);

  requestAnimationFrame(() => {
    redrawVerticalSvg(currentVisibleEvents);
  });
}

function focusEventById(eventId, { expand = false, scroll = true } = {}) {
  let exists = currentVisibleEvents.some((e) => e.id === eventId);
  if (!exists) {
    state.activeBranch = "all";
    state.activeDept = "all";
    state.search = "";
    state.showSamples = true;
    if (dom.searchInput) dom.searchInput.value = "";
    if (dom.showSamplesInput) dom.showSamplesInput.checked = true;
    renderFilterControls();
    renderAllGraphs();
    exists = currentVisibleEvents.some((e) => e.id === eventId);
  }
  if (!exists) return;

  state.activeEventId = eventId;
  if (expand) state.expandedIds.add(eventId);

  renderTimelineRows(currentVisibleEvents);
  renderOverview(currentVisibleEvents);

  requestAnimationFrame(() => {
    redrawVerticalSvg(currentVisibleEvents);
    const rowEl = document.getElementById(`event-${eventId}`);
    if (rowEl && scroll) {
      const y = rowEl.getBoundingClientRect().top + window.scrollY - stickyOffset({ includeToolbar: true });
      window.scrollTo({ top: Math.max(0, y), behavior: scrollBehavior() });
      rowEl.classList.remove("is-flash");
      void rowEl.offsetWidth;
      rowEl.classList.add("is-flash");
    }
  });
}

/** 顶栏与（桌面端吸顶的）筛选条实际占用的高度，避免滚动定位被遮挡 */
function stickyOffset({ includeToolbar = false } = {}) {
  const topbar = document.querySelector(".topbar")?.getBoundingClientRect().height || 58;
  let offset = topbar + 12;
  if (dom.previewBanner && !dom.previewBanner.hidden) {
    offset += dom.previewBanner.getBoundingClientRect().height;
  }
  if (includeToolbar) {
    const toolbar = document.querySelector(".toolbar-sticky");
    if (toolbar && getComputedStyle(toolbar).position === "sticky") {
      offset += toolbar.getBoundingClientRect().height + 8;
    }
  }
  return offset;
}

/**
 * 筛选条已吸顶（正在看结果列表中段）时，结果变短会把页面甩到页脚。
 * 记下这一状态，重绘后把视口拉回结果列表顶部、紧贴在筛选条下方。
 */
function isReadingResults() {
  const toolbar = document.querySelector(".toolbar-sticky");
  if (!toolbar || !dom.graphShell || getComputedStyle(toolbar).position !== "sticky") return false;
  return dom.graphShell.getBoundingClientRect().top < toolbar.getBoundingClientRect().bottom - 1;
}

function applyFilterChange(mutate) {
  const wasReading = isReadingResults();
  mutate();
  renderFilterControls();
  renderAllGraphs();
  if (wasReading && dom.graphShell) {
    const y = dom.graphShell.getBoundingClientRect().top + window.scrollY - stickyOffset({ includeToolbar: true });
    window.scrollTo({ top: Math.max(0, y), behavior: "auto" });
  }
}

function setBranchFilter(branchId, { scrollToTimeline = false } = {}) {
  applyFilterChange(() => {
    state.activeBranch = branchId;
  });
  if (scrollToTimeline) {
    const target = document.getElementById("timeline-section");
    if (target) {
      const y = target.getBoundingClientRect().top + window.scrollY - stickyOffset() + 8;
      window.scrollTo({ top: Math.max(0, y), behavior: scrollBehavior() });
    }
  }
}

function setupScrollSpy() {
  if (scrollSpyObserver) scrollSpyObserver.disconnect();
  if (!("IntersectionObserver" in window)) return;

  scrollSpyObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((e) => e.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (!visible.length) return;
      const id = visible[0].target.getAttribute("data-event-row");
      if (!id || id === state.activeEventId) return;
      state.activeEventId = id;

      dom.graphRows?.querySelectorAll(".event-row").forEach((r) => {
        r.classList.toggle("is-active", r.getAttribute("data-event-row") === id);
      });
      dom.overviewSvg?.querySelectorAll(".ov-node").forEach((n) => {
        n.classList.toggle("is-current", n.getAttribute("data-ov-event") === id);
      });
      redrawVerticalSvg(currentVisibleEvents);
    },
    { rootMargin: "-22% 0px -60% 0px", threshold: 0.05 },
  );

  dom.graphRows?.querySelectorAll("[data-event-row]").forEach((row) => {
    scrollSpyObserver.observe(row);
  });
}

function startUptimeClock(foundedIso) {
  clearInterval(uptimeTimer);
  const startMs = Date.parse(foundedIso || "2017-07-14T00:00:00+08:00");
  if (!Number.isFinite(startMs)) return;

  const tick = () => {
    const diffSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
    const days = Math.floor(diffSec / 86400);
    const hours = Math.floor((diffSec % 86400) / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    const secs = diffSec % 60;

    if (dom.uptimeDays) dom.uptimeDays.textContent = days.toLocaleString("en-US");
    if (dom.uptimeHours) dom.uptimeHours.textContent = String(hours).padStart(2, "0");
    if (dom.uptimeMins) dom.uptimeMins.textContent = String(mins).padStart(2, "0");
    if (dom.uptimeSecs) dom.uptimeSecs.textContent = String(secs).padStart(2, "0");
  };

  tick();
  uptimeTimer = setInterval(tick, 1000);
}

function openLightbox(src, caption, { eventId = "" } = {}) {
  if (!dom.lightbox || !dom.lightboxImg) return;
  dom.lightboxImg.src = src;
  dom.lightboxImg.alt = caption || "";
  if (dom.lightboxCaption) dom.lightboxCaption.textContent = caption || "";
  if (dom.lightboxEvent) {
    dom.lightboxEvent.hidden = !eventId;
    dom.lightboxEvent.dataset.eventId = eventId || "";
  }
  openDialog(dom.lightbox, { initialFocus: dom.lightboxClose });
}

function closeLightbox() {
  if (!dom.lightbox) return;
  closeDialog(dom.lightbox);
  if (dom.lightboxImg) dom.lightboxImg.removeAttribute("src");
}

function bindEvents() {
  window.addEventListener(
    "scroll",
    () => {
      if (!dom.scrollProgress) return;
      const doc = document.documentElement;
      const maxScroll = Math.max(1, doc.scrollHeight - window.innerHeight);
      const ratio = Math.min(1, Math.max(0, window.scrollY / maxScroll));
      dom.scrollProgress.style.transform = `scaleX(${ratio})`;
    },
    { passive: true },
  );

  let resizeRaf = 0;
  window.addEventListener("resize", () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      renderOverview(currentVisibleEvents);
      redrawVerticalSvg(currentVisibleEvents);
    });
  });

  if ("ResizeObserver" in window && dom.graphRows) {
    resizeObserver = new ResizeObserver(() => {
      redrawVerticalSvg(currentVisibleEvents);
    });
    resizeObserver.observe(dom.graphRows);
  }

  dom.heroBranches?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-hero-branch]");
    if (!btn) return;
    const id = btn.getAttribute("data-hero-branch");
    const next = state.activeBranch === id ? "all" : id;
    setBranchFilter(next, { scrollToTimeline: true });
  });

  dom.overviewLegend?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-legend-branch]");
    if (!btn) return;
    setBranchFilter(btn.getAttribute("data-legend-branch"));
  });

  dom.branchTabs?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-branch-filter]");
    if (!btn) return;
    setBranchFilter(btn.getAttribute("data-branch-filter"));
  });

  dom.deptChips?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-dept-filter]");
    if (!btn) return;
    applyFilterChange(() => {
      state.activeDept = btn.getAttribute("data-dept-filter");
    });
  });

  dom.searchInput?.addEventListener("input", (e) => {
    applyFilterChange(() => {
      state.search = e.target.value;
    });
  });

  dom.sortToggle?.addEventListener("click", () => {
    applyFilterChange(() => {
      state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
    });
  });

  dom.expandAllBtn?.addEventListener("click", () => {
    applyFilterChange(() => {
      state.expandAll = !state.expandAll;
      if (!state.expandAll) state.expandedIds.clear();
    });
  });

  dom.showSamplesInput?.addEventListener("change", (e) => {
    applyFilterChange(() => {
      state.showSamples = e.target.checked;
    });
  });

  dom.resetFiltersBtn?.addEventListener("click", () => {
    applyFilterChange(() => {
      state.activeBranch = "all";
      state.activeDept = "all";
      state.search = "";
      state.showSamples = true;
      if (dom.searchInput) dom.searchInput.value = "";
      if (dom.showSamplesInput) dom.showSamplesInput.checked = true;
    });
  });

  dom.officeCards?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-jump-branch]");
    if (!btn) return;
    setBranchFilter(btn.getAttribute("data-jump-branch"), { scrollToTimeline: true });
  });

  dom.graphRows?.addEventListener("click", async (e) => {
    const editBtn = e.target.closest("[data-edit-event]");
    if (editBtn) {
      const id = editBtn.getAttribute("data-edit-event");
      const ev = state.events.find((item) => item.id === id);
      if (ev) editor?.openEventEditor(ev);
      return;
    }

    const delBtn = e.target.closest("[data-delete-event]");
    if (delBtn) {
      const id = delBtn.getAttribute("data-delete-event");
      const ev = state.events.find((item) => item.id === id);
      if (ev) editor?.deleteEventById(ev.id, ev.title);
      return;
    }

    const toggleBtn = e.target.closest("[data-toggle-event]");
    if (toggleBtn) {
      const id = toggleBtn.getAttribute("data-toggle-event");
      const detailsEl = dom.graphRows.querySelector(`[data-details-for="${CSS.escape(id)}"]`);
      if (state.expandAll) {
        state.expandAll = false;
        currentVisibleEvents.forEach((ev) => state.expandedIds.add(ev.id));
        state.expandedIds.delete(id);
        renderFilterControls();
      } else if (state.expandedIds.has(id)) {
        state.expandedIds.delete(id);
      } else {
        state.expandedIds.add(id);
      }
      const nowOpen = state.expandedIds.has(id);
      if (detailsEl) detailsEl.hidden = !nowOpen;
      toggleBtn.setAttribute("aria-expanded", String(nowOpen));
      toggleBtn.textContent = nowOpen ? "收起详情" : "展开详情";
      requestAnimationFrame(() => redrawVerticalSvg(currentVisibleEvents));
      return;
    }

    const copyBtn = e.target.closest("[data-copy-anchor]");
    if (copyBtn) {
      const id = copyBtn.getAttribute("data-copy-anchor");
      const url = `${window.location.origin}${window.location.pathname}#event-${id}`;
      try {
        await navigator.clipboard.writeText(url);
        showToast("节点直链已复制到剪贴板");
      } catch {
        window.location.hash = `event-${id}`;
        showToast("已定位至节点锚点");
      }
      return;
    }

    const thumb = e.target.closest("[data-lightbox-src]");
    if (thumb) {
      openLightbox(
        thumb.getAttribute("data-lightbox-src"),
        thumb.getAttribute("data-lightbox-cap"),
      );
    }
  });

  dom.previewExit?.addEventListener("click", () => exitPreview());
  window.addEventListener("resize", syncPreviewBannerHeight);
  dom.previewBack?.addEventListener("click", () => {
    const back = previewOnBack;
    exitPreview();
    back?.();
  });

  // 同一页面内点击 #event-xxx 直链时也定位到对应节点
  window.addEventListener("hashchange", () => {
    const id = decodeURIComponent(window.location.hash.slice("#event-".length));
    if (window.location.hash.startsWith("#event-") && id && state.rawData) {
      focusEventById(id, { expand: true, scroll: true });
    }
  });

  dom.lightboxClose?.addEventListener("click", closeLightbox);
  dom.lightboxEvent?.addEventListener("click", () => {
    const id = dom.lightboxEvent.dataset.eventId;
    closeLightbox();
    if (id) focusEventById(id, { expand: true, scroll: true });
  });

  dom.gallerySection?.addEventListener("click", (e) => {
    const open = e.target.closest("[data-wall-open]");
    if (open) {
      openLightbox(open.getAttribute("data-lightbox-src"), open.getAttribute("data-lightbox-cap"), {
        eventId: open.getAttribute("data-wall-event") || "",
      });
      return;
    }
    if (e.target.closest("[data-gallery-more]")) {
      state.galleryLimit += 24;
      renderGallery();
      return;
    }
    if (e.target.closest("[data-gallery-upload]")) {
      editor?.openGalleryEditor(null);
      return;
    }
    const edit = e.target.closest("[data-gallery-edit]");
    if (edit) {
      const item = (state.rawData?.gallery || []).find((g) => g.id === edit.getAttribute("data-gallery-edit"));
      if (item) editor?.openGalleryEditor(item);
      return;
    }
    const del = e.target.closest("[data-gallery-delete]");
    if (del) {
      const item = (state.rawData?.gallery || []).find((g) => g.id === del.getAttribute("data-gallery-delete"));
      if (item) editor?.deleteGalleryItem(item);
    }
  });
  dom.lightbox?.addEventListener("click", (e) => {
    if (e.target === dom.lightbox) closeLightbox();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (dom.lightbox && !dom.lightbox.hidden) closeLightbox();
      return;
    }

    const tag = document.activeElement?.tagName;
    const isTyping = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement?.isContentEditable;
    if (isTyping) return;

    if (e.key === "/") {
      e.preventDefault();
      dom.searchInput?.focus();
      return;
    }

    if ((e.key === "j" || e.key === "k") && currentVisibleEvents.length) {
      e.preventDefault();
      const idx = currentVisibleEvents.findIndex((ev) => ev.id === state.activeEventId);
      const step = e.key === "j" ? 1 : -1;
      const nextIdx =
        idx === -1 ? 0 : Math.max(0, Math.min(currentVisibleEvents.length - 1, idx + step));
      focusEventById(currentVisibleEvents[nextIdx].id, { expand: false, scroll: true });
    }
  });
}

// ---------- 审核预览 ----------
let previewSaved = null;
let previewOnBack = null;

/**
 * 把时间线临时切换成“投稿合并后”的样子：只改页面状态，不写任何存档。
 * 预览期间隐藏编辑入口，避免在预览数据上误操作。
 */
function enterPreview({ bundle, focusId, galleryIds = [], label, onBack }) {
  if (!state.previewing) previewSaved = state.rawData;
  state.previewing = true;
  state.previewFocusId = focusId || null;
  state.previewGalleryIds = new Set(galleryIds);
  previewOnBack = onBack || null;
  document.documentElement.classList.add("is-previewing");
  if (dom.previewLabel) dom.previewLabel.textContent = label || "";
  if (dom.previewBanner) dom.previewBanner.hidden = false;
  if (dom.previewBack) dom.previewBack.hidden = !onBack;
  syncPreviewBannerHeight();
  hydrateData(bundle, { isCustom: false });
  if (focusId) {
    requestAnimationFrame(() => focusEventById(focusId, { expand: true, scroll: true }));
  } else if (galleryIds.length) {
    requestAnimationFrame(() => {
      const tile = dom.gallerySection?.querySelector(".wall-tile.is-preview-target") || dom.gallerySection;
      if (!tile) return;
      const y = tile.getBoundingClientRect().top + window.scrollY - stickyOffset() - 16;
      window.scrollTo({ top: Math.max(0, y), behavior: scrollBehavior() });
    });
  }
}

function syncPreviewBannerHeight() {
  if (!dom.previewBanner || dom.previewBanner.hidden) return;
  const h = Math.ceil(dom.previewBanner.getBoundingClientRect().height);
  document.documentElement.style.setProperty("--preview-banner-h", `${h}px`);
}

function exitPreview({ restore = true } = {}) {
  if (!state.previewing) return;
  state.previewing = false;
  state.previewFocusId = null;
  state.previewGalleryIds = new Set();
  previewOnBack = null;
  document.documentElement.classList.remove("is-previewing");
  if (dom.previewBanner) dom.previewBanner.hidden = true;
  const saved = previewSaved;
  previewSaved = null;
  if (restore && saved) hydrateData(saved, { isCustom: false });
}

/** 审核面板里的只读卡片预览 */
function renderEventPreviewHtml(ev) {
  return `<div class="review-card-preview">${renderEventCard(ev, { expanded: true, interactive: false })}</div>`;
}

/** 管理员编辑时看草稿，其他情况看主线 */
function wantedSource() {
  return state.editMode && state.isAdmin ? "draft" : "public";
}

/** 数据来源与当前身份不一致时重新加载（登录、退出、切换编辑模式后调用） */
async function syncDataSource() {
  if (!state.rawData || state.previewing) return;
  const want = wantedSource();
  if (state.source === want) return;
  try {
    await loadOnlineData({ preserveFilters: true });
  } catch (err) {
    showToast(`加载失败：${err.message}`);
  }
}

async function loadOnlineData({ preserveFilters = false } = {}) {
  const want = wantedSource();
  if (want === "draft") {
    const res = await fetch("/api/timeline?draft=1", { cache: "no-store", credentials: "same-origin" });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload?.bundle) throw new Error(payload.error || `无法加载草稿（HTTP ${res.status}）`);
    state.source = "draft";
    hydrateData(payload.bundle, { isCustom: false, preserveFilters });
    return;
  }
  state.source = "public";
  // 优先走在线 /api/timeline（Cloudflare Pages Function 读取 GitHub 最新存档），失败则降级读静态快照
  try {
    const res = await fetch("/api/timeline", { cache: "no-cache" });
    if (res.ok) {
      const payload = await res.json();
      if (payload?.bundle) {
        hydrateData(payload.bundle, { isCustom: false, preserveFilters });
        return;
      }
    }
  } catch {
    // 静态托管无后端时自动降级
  }

  const fallbackRes = await fetch(STATIC_BUNDLE_URL, { cache: "no-cache" });
  if (!fallbackRes.ok) throw new Error(`无法加载时间线快照（HTTP ${fallbackRes.status}）`);
  hydrateData(await fallbackRes.json(), { isCustom: false, preserveFilters });
}

async function bootstrap() {
  editor = createEditorController({
    getState: () => state,
    onBundleUpdated: (nextBundle) => {
      // 存档真的变了（如审核合并）：先退出预览，再显示新数据
      exitPreview({ restore: false });
      hydrateData(nextBundle, { isCustom: false, preserveFilters: true });
    },
    renderEventPreview: renderEventPreviewHtml,
    previewSubmission: enterPreview,
    exitPreview: () => exitPreview(),
    openLightbox: (src, caption) => openLightbox(src, caption),
    onAuthChanged: ({ editMode, isAdmin }) => {
      const wasHidingSamples = !state.showSamples;
      state.editMode = editMode;
      state.isAdmin = isAdmin;
      if (state.rawData) {
        syncSampleToggle();
        if (wasHidingSamples && state.showSamples) {
          renderAllGraphs();
        } else {
          renderTimelineRows(currentVisibleEvents);
          requestAnimationFrame(() => redrawVerticalSvg(currentVisibleEvents));
        }
        renderGallery();
        syncDataSource();
      }
    },
    showToast,
  });

  bindEvents();
  setupFilterFab();
  await loadAndRender();
}

async function loadAndRender() {
  dom.graphShell?.setAttribute("aria-busy", "true");
  try {
    // 先确定身份，管理员直接加载草稿，避免先显示一遍主线再切换
    if (!state.rawData) await editor.initAuth();
    await loadOnlineData();
    if (window.location.hash.startsWith("#event-")) {
      const targetId = window.location.hash.slice("#event-".length);
      if (targetId) {
        setTimeout(() => focusEventById(targetId, { expand: true, scroll: true }), 120);
      }
    }
  } catch (err) {
    if (dom.graphRows) {
      dom.graphRows.innerHTML = `
        <div class="empty-state" role="alert">
          <p class="empty-title">时间线数据加载失败</p>
          <p class="empty-desc">${escapeHtml(err.message)}</p>
          <button type="button" class="btn secondary" data-retry-load>重新加载</button>
        </div>`;
      dom.graphRows.querySelector("[data-retry-load]")?.addEventListener("click", () => {
        dom.graphRows.innerHTML = `<p class="timeline-loading">正在重新加载时间线…</p>`;
        loadAndRender();
      });
    }
  } finally {
    dom.graphShell?.removeAttribute("aria-busy");
  }
}

bootstrap();
