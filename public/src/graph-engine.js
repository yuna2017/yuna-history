// graph-engine.js —— 可扩展 N 轨分支时间线拓扑与 SVG 渲染引擎。
// 支持任意数量分支、任意年份跨度、分叉（含支线再分支）、跨轨联动、中途或终点合流。

const SVG_NS = "http://www.w3.org/2000/svg";

const FALLBACK_PALETTE = [
  "#0a6fb1", // YUNA 品牌蓝
  "#0e7c7b", // 深海青蓝
  "#a66314", // 暖铜琥珀
  "#4854a6", // 深海靛蓝
  "#247a52", // 松林深绿
  "#7b4678", // 沉稳梅紫
  "#a8423b", // 砖红陶土
  "#3d6a80", // 岩板青灰
];

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGBA_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/i;

function safeCssColor(value) {
  const v = String(value || "").trim();
  return HEX_COLOR_RE.test(v) || RGBA_RE.test(v) ? v : "";
}

export function hexToRgb(hex) {
  const clean = String(hex || "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `${r}, ${g}, ${b}`;
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `${r}, ${g}, ${b}`;
  }
  return "10, 111, 177";
}

export function normalizeBranches(rawBranches = []) {
  const list = Array.isArray(rawBranches) ? rawBranches : [];
  // 主干（isTrunk: true）默认排在第 0 轨（横版最上方 / 竖版最左侧），其余支线依次向右/向下展开；若显式写了 order 则尊重 order
  const sorted = [...list]
    .map((b, i) => ({ b, i }))
    .sort((x, y) => {
      const xo = Number.isFinite(x.b.order) ? x.b.order : x.b.isTrunk ? -1000 : x.i;
      const yo = Number.isFinite(y.b.order) ? y.b.order : y.b.isTrunk ? -1000 : y.i;
      return xo - yo;
    })
    .map(({ b }) => b);

  return sorted.map((b, idx) => {
    // 数据可能来自直接在仓库里手改的 JSON：颜色只接受十六进制，其余一律回退，
    // 因为这些值会拼进 style 属性
    const color = HEX_COLOR_RE.test(String(b.color || "").trim())
      ? String(b.color).trim()
      : FALLBACK_PALETTE[idx % FALLBACK_PALETTE.length];
    const rgb = hexToRgb(color);
    return {
      ...b,
      lane: idx,
      color,
      rgb,
      soft: safeCssColor(b.softBg) || `rgba(${rgb}, .10)`,
      border: safeCssColor(b.borderColor) || `rgba(${rgb}, .28)`,
      code: b.code || b.id,
      shortName: b.shortName || b.name || b.id,
      name: b.name || b.shortName || b.id,
      isTrunk: Boolean(b.isTrunk),
    };
  });
}

export function branchStyleVars(branch) {
  if (!branch) return "";
  return `--branch-color:${branch.color};--branch-rgb:${branch.rgb};--branch-soft:${branch.soft};--branch-border:${branch.border};`;
}

export function computeRailMetrics(branchCount, viewportWidth = window.innerWidth) {
  const n = Math.max(1, branchCount);
  let pad = 28;
  let gap = n <= 3 ? 46 : n <= 5 ? 36 : 28;

  if (viewportWidth <= 720) {
    pad = 12;
    gap = n <= 3 ? 18 : n <= 5 ? 14 : 11;
  } else if (viewportWidth <= 1024) {
    pad = 22;
    gap = n <= 3 ? 38 : n <= 5 ? 30 : 24;
  }

  const width = Math.max(viewportWidth <= 720 ? 52 : 112, pad * 2 + Math.max(0, n - 1) * gap);
  const xs = [];
  if (n === 1) {
    xs.push(width / 2);
  } else {
    const totalSpan = (n - 1) * gap;
    const startX = (width - totalSpan) / 2;
    for (let i = 0; i < n; i++) {
      xs.push(startX + i * gap);
    }
  }
  return { width, xs, gap, pad };
}

function el(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  if (parent) parent.appendChild(node);
  return node;
}

export function parseEventFractionYear(ev) {
  const raw = String(ev.sortKey || ev.date || ev.year || "");
  const match = raw.match(/(\d{4})(?:[.\-/](\d{1,2}))?(?:[.\-/](\d{1,2}))?/);
  if (!match) return Number(ev.year) || 2020;
  const year = Number(match[1]);
  const month = match[2] ? Math.min(12, Math.max(1, Number(match[2]))) : 6;
  const day = match[3] ? Math.min(31, Math.max(1, Number(match[3]))) : 15;
  return year + (month - 1) / 12 + (day - 1) / 365;
}

/** branch-start 节点的父分支 id（不存在或指向自身时返回 null） */
function forkParentOf(ev, branchMap) {
  if (ev.kind !== "branch-start") return null;
  const parentId = ev.fromBranch || branchMap.get(ev.branch)?.parentBranch;
  return parentId && parentId !== ev.branch && branchMap.has(parentId) ? parentId : null;
}

/** 时期跨度：“2017 — 2021”或开放式“2025 — 至今”（end 为 Infinity，由调用方截到坐标轴末端） */
function parseEraBounds(era) {
  const text = String(era.span || "");
  const closed = text.match(/(\d{4})\D+(\d{4})/);
  if (closed) return { start: Number(closed[1]), end: Number(closed[2]) + 0.99 };
  const open = text.match(/(\d{4})\s*[—–-]+\s*(至今|今|now|present)?/i);
  if (open) return { start: Number(open[1]), end: Infinity };
  return null;
}

/** 当前时刻的小数年份，持续维护的时间线把坐标轴延伸到“现在” */
function nowFractionYear() {
  const d = new Date();
  return d.getFullYear() + d.getMonth() / 12 + (d.getDate() - 1) / 365;
}

/** 分支是否已被某个 merge 节点并回（并回的分支在合流处结束，其余分支一直延续到现在） */
function mergedBranchIds(events) {
  const out = new Set();
  for (const e of events) {
    if (e.kind === "merge" && Array.isArray(e.mergeFrom)) e.mergeFrom.forEach((id) => out.add(id));
  }
  return out;
}

/**
 * 渲染首屏右侧卡片内的「实时微缩分支拓扑图」（自动适配 N 条分支）
 */
export function renderHeroMiniGraph({ svg, branches, events, activeBranch = "all" }) {
  if (!svg) return;
  svg.innerHTML = "";
  if (!branches.length || !events.length) return;

  const branchMap = new Map(branches.map((b) => [b.id, b]));
  const chronological = [...events].sort((a, b) =>
    String(a.sortKey || a.date).localeCompare(String(b.sortKey || b.date))
  );

  const fracYears = chronological.map(parseEventFractionYear);
  const lastFrac = Math.max(nowFractionYear(), ...fracYears);
  const minYear = Math.floor(Math.min(...fracYears));
  const maxYear = Math.max(minYear + 1, lastFrac);
  const span = Math.max(1, maxYear - minYear);
  const merged = mergedBranchIds(chronological);

  const width = 420;
  const laneGap = branches.length <= 3 ? 28 : 22;
  const padTop = 18;
  const padBottom = 22;
  const height = padTop + Math.max(1, branches.length - 1) * laneGap + padBottom + 10;
  const padX = 24;
  const usableW = width - padX * 2;

  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

  const laneY = (branchId) => {
    const b = branchMap.get(branchId);
    return padTop + (b ? b.lane : 0) * laneGap;
  };
  const rawX = (fy) => padX + ((fy - minYear) / span) * usableW;

  // 与全景图同样的规则：分叉节点不早于父分支上已有的节点
  const xById = new Map();
  const forkFromX = new Map();
  const lastXByBranch = new Map();
  for (const ev of chronological) {
    let x = rawX(parseEventFractionYear(ev));
    const parentId = forkParentOf(ev, branchMap);
    if (parentId && !forkFromX.has(ev.branch)) {
      const parentX = lastXByBranch.get(parentId);
      if (parentX !== undefined) {
        x = Math.max(x, parentX + 18);
        forkFromX.set(ev.branch, Math.max(parentX, x - 28));
      }
    }
    lastXByBranch.set(ev.branch, x);
    xById.set(ev.id, x);
  }
  const toX = (fy) => rawX(fy);
  const evX = (ev) => xById.get(ev.id) ?? rawX(parseEventFractionYear(ev));

  // 底部极细起止刻度
  const axisY = height - 6;
  const startLabel = el("text", {
    x: padX,
    y: axisY,
    fill: "#5f6f82",
    "font-size": 10,
    "font-family": "var(--font-mono)",
    "font-weight": 600,
  }, svg);
  startLabel.textContent = String(minYear);

  const endLabel = el("text", {
    x: width - padX,
    y: axisY,
    "text-anchor": "end",
    fill: "#0a6fb1",
    "font-size": 10,
    "font-family": "var(--font-mono)",
    "font-weight": 700,
  }, svg);
  // 右端是“现在”
  endLabel.textContent = Math.max(...fracYears) > nowFractionYear() ? String(Math.floor(lastFrac)) : "NOW";

  // 每条分支的轨迹 + 流光虚线
  for (const b of branches) {
    const own = chronological.filter((e) => e.branch === b.id);
    if (!own.length) continue;

    const isDimmed = activeBranch !== "all" && activeBranch !== b.id;
    const g = el("g", { opacity: isDimmed ? 0.2 : 1 }, svg);
    const y = laneY(b.id);

    const firstX = evX(own[0]);
    const lastX = evX(own[own.length - 1]);

    const segments = [];
    const forkParentId = forkParentOf(own[0], branchMap);
    if (forkParentId) {
      const py = laneY(forkParentId);
      const sx = forkFromX.get(b.id) ?? Math.max(padX, firstX - 28);
      const mx = (sx + firstX) / 2;
      segments.push(`M ${sx} ${py} C ${mx} ${py}, ${mx} ${y}, ${firstX} ${y}`);
    } else {
      segments.push(`M ${firstX} ${y}`);
    }

    // 未并回的分支一直延续到右端（现在）
    let endX = merged.has(b.id) ? lastX : Math.max(lastX, width - padX);
    const mergeEv = chronological.find(
      (e) => e.kind === "merge" && Array.isArray(e.mergeFrom) && e.mergeFrom.includes(b.id)
    );
    let mergeCurve = "";
    if (mergeEv) {
      const mxTarget = evX(mergeEv);
      const myTarget = laneY(mergeEv.branch);
      const cStart = Math.max(firstX, mxTarget - 32);
      endX = Math.max(endX, cStart);
      const midX = (cStart + mxTarget) / 2;
      mergeCurve = ` C ${midX} ${y}, ${midX} ${myTarget}, ${mxTarget} ${myTarget}`;
    }

    const fullPath = `${segments[0]} L ${endX} ${y}${mergeCurve}`;

    // 底层柔光
    el("path", {
      d: fullPath,
      fill: "none",
      stroke: b.color,
      "stroke-width": 7,
      "stroke-linecap": "round",
      opacity: 0.12,
    }, g);

    // 实线主轨
    el("path", {
      d: fullPath,
      fill: "none",
      stroke: b.color,
      "stroke-width": b.isTrunk ? 2.6 : 2.1,
      "stroke-linecap": "round",
    }, g);

    // 流动微光虚线
    el("path", {
      class: "mini-flow-dash",
      d: fullPath,
      fill: "none",
      stroke: "#ffffff",
      "stroke-width": 1.3,
      "stroke-linecap": "round",
      opacity: 0.65,
    }, g);
  }

  // 关键节点圆点
  for (const ev of chronological) {
    const b = branchMap.get(ev.branch);
    if (!b) continue;
    const x = evX(ev);
    const y = laneY(ev.branch);
    const isKey = ev.kind === "root" || ev.kind === "branch-start" || ev.kind === "merge";
    const isDimmed = activeBranch !== "all" && activeBranch !== ev.branch;

    el("circle", {
      cx: x,
      cy: y,
      r: isKey ? 4.2 : 2.8,
      fill: ev.sample ? "#ffffff" : b.color,
      stroke: ev.sample ? b.color : "#ffffff",
      "stroke-width": isKey ? 1.8 : 1.4,
      opacity: isDimmed ? 0.22 : 1,
    }, svg);
  }
}

/**
 * 渲染横向多轨分支全景拓扑图（支持时期背景带、胶囊轨标、关键节点微标与交互浮窗）
 */
export function renderOverviewGraph({
  svg,
  tooltipEl,
  wrapEl,
  branches,
  eras = [],
  events,
  activeBranch = "all",
  currentEventId = null,
  onSelectEvent,
}) {
  svg.innerHTML = "";
  if (!branches.length || !events.length) return;

  const branchMap = new Map(branches.map((b) => [b.id, b]));
  const chronological = [...events].sort((a, b) =>
    String(a.sortKey || a.date).localeCompare(String(b.sortKey || b.date))
  );

  const fracYears = chronological.map(parseEventFractionYear);
  const nowFrac = nowFractionYear();
  const minYear = Math.floor(Math.min(...fracYears));
  const maxYear = Math.max(minYear + 1, Math.ceil(Math.max(nowFrac, ...fracYears)));
  const yearSpan = Math.max(1, maxYear - minYear);
  const merged = mergedBranchIds(chronological);

  const width = Math.max(840, wrapEl.clientWidth - 40, yearSpan * 82 + 210);
  const laneGap = branches.length <= 4 ? 58 : 46;
  const topPad = eras.length ? 48 : 34;
  const bottomPad = 48;
  const height = topPad + Math.max(1, branches.length - 1) * laneGap + bottomPad + 28;

  const leftPad = 144;
  const rightPad = 56;
  const usableW = width - leftPad - rightPad;

  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.style.height = `${height}px`;

  const laneY = (branchId) => {
    const b = branchMap.get(branchId);
    const idx = b ? b.lane : 0;
    return topPad + idx * laneGap + 18;
  };

  const yearToX = (fy) => leftPad + ((fy - minYear) / yearSpan) * usableW;
  const axisY = height - 24;

  // 1. 时期背景色带（Era Bands）
  if (eras.length) {
    const eraGroup = el("g", { class: "ov-eras" }, svg);
    eras.forEach((era, idx) => {
      const bounds = parseEraBounds(era);
      if (!bounds) return;
      const x1 = Math.max(leftPad - 12, yearToX(bounds.start));
      const x2 = Math.min(width - rightPad + 16, yearToX(bounds.end));
      if (x2 <= x1) return;

      el("rect", {
        x: x1,
        y: 6,
        width: x2 - x1,
        height: axisY - 12,
        rx: 10,
        fill: idx % 2 === 0 ? "rgba(10, 111, 177, .03)" : "rgba(15, 27, 42, .018)",
        stroke: "rgba(15, 27, 42, .045)",
        "stroke-width": 1,
      }, eraGroup);

      const eraText = el("text", {
        x: x1 + 12,
        y: 23,
        fill: "#5f6f82",
        "font-size": 10,
        "font-weight": 600,
        "font-family": "var(--font-mono)",
        "letter-spacing": "0.08em",
      }, eraGroup);
      eraText.textContent = `${era.code || ""} · ${era.span || ""}`;
    });
  }

  // 2. 年份网格线与底部刻度
  const gridGroup = el("g", { class: "ov-grid" }, svg);
  el("line", {
    x1: leftPad - 12,
    y1: axisY,
    x2: width - rightPad + 16,
    y2: axisY,
    stroke: "rgba(15, 27, 42, .12)",
    "stroke-width": 1,
  }, gridGroup);

  for (let y = minYear; y <= maxYear; y++) {
    const x = yearToX(y);
    el("line", {
      x1: x,
      y1: topPad - 6,
      x2: x,
      y2: axisY,
      stroke: "rgba(15, 27, 42, .06)",
      "stroke-width": 1,
      "stroke-dasharray": "3 5",
    }, gridGroup);

    el("line", {
      x1: x,
      y1: axisY - 3,
      x2: x,
      y2: axisY + 3,
      stroke: "rgba(15, 27, 42, .22)",
      "stroke-width": 1,
    }, gridGroup);

    const lbl = el("text", {
      x,
      y: axisY + 17,
      "text-anchor": "middle",
      fill: y === minYear || y === maxYear ? "#0f1b2a" : "#5f6f82",
      "font-size": 11,
      "font-weight": y === minYear || y === maxYear ? 700 : 500,
      "font-family": "var(--font-mono)",
    }, gridGroup);
    lbl.textContent = String(y);
  }

  // 3. 计算每个事件的水平位置（避免同分支同日期重叠）
  const posMap = new Map();
  const lastXByBranch = new Map();
  const forkFromX = new Map(); // 分支 id -> 分叉起点 x（父分支上最近的节点）
  for (const ev of chronological) {
    let x = yearToX(parseEventFractionYear(ev));
    const prevX = lastXByBranch.get(ev.branch);
    if (prevX !== undefined && x - prevX < 24) {
      x = Math.min(width - rightPad, prevX + 24);
    }
    // 分叉节点与父分支节点同一天（如创会当天启用东区 102）时，
    // 把子分支节点推到父节点右侧，保证分叉曲线从父节点“之后”长出来
    const parentId = forkParentOf(ev, branchMap);
    if (parentId && !forkFromX.has(ev.branch)) {
      const parentX = lastXByBranch.get(parentId);
      if (parentX !== undefined) {
        x = Math.min(width - rightPad, Math.max(x, parentX + 40));
        forkFromX.set(ev.branch, Math.max(parentX, x - 46));
      }
    }
    lastXByBranch.set(ev.branch, x);
    posMap.set(ev.id, { x, y: laneY(ev.branch), ev });
  }

  // 4. 绘制每条分支轨道、柔和光晕、贝塞尔分叉/合流与左侧胶囊标签
  const tracksGroup = el("g", { class: "ov-tracks" }, svg);

  for (const branch of branches) {
    const isDimmed = activeBranch !== "all" && activeBranch !== branch.id;
    const g = el("g", {
      class: `ov-branch-group${isDimmed ? " is-dimmed" : ""}`,
      "data-ov-branch": branch.id,
    }, tracksGroup);

    const y = laneY(branch.id);

    // 左侧胶囊轨道标签
    el("rect", {
      x: 6,
      y: y - 13,
      width: 112,
      height: 26,
      rx: 13,
      fill: branch.soft,
      stroke: branch.border,
      "stroke-width": 1,
    }, g);

    el("circle", {
      cx: 20,
      cy: y,
      r: 4,
      fill: branch.color,
    }, g);

    const labelText = el("text", {
      x: 30,
      y: y + 4,
      fill: branch.color,
      "font-size": 11,
      "font-weight": 700,
      "font-family": "var(--font-mono)",
    }, g);
    labelText.textContent = branch.code;

    const ownEvents = chronological.filter((e) => e.branch === branch.id);
    if (!ownEvents.length) continue;

    const firstEv = ownEvents[0];
    const lastEv = ownEvents[ownEvents.length - 1];
    const firstPos = posMap.get(firstEv.id);
    const lastPos = posMap.get(lastEv.id);

    const drawStyledPath = (d, widthPx) => {
      el("path", {
        d,
        fill: "none",
        stroke: branch.color,
        "stroke-width": widthPx + 6,
        "stroke-linecap": "round",
        opacity: 0.1,
      }, g);
      el("path", {
        d,
        fill: "none",
        stroke: branch.color,
        "stroke-width": widthPx,
        "stroke-linecap": "round",
      }, g);
    };

    const forkParentId = forkParentOf(firstEv, branchMap);
    if (forkParentId) {
      const parentY = laneY(forkParentId);
      const forkStartX = forkFromX.get(branch.id) ?? Math.max(leftPad, firstPos.x - 46);
      const midX = (forkStartX + firstPos.x) / 2;
      drawStyledPath(
        `M ${forkStartX} ${parentY} C ${midX} ${parentY}, ${midX} ${y}, ${firstPos.x} ${y}`,
        2.6
      );
    }

    // 未并回的分支延续到“现在”
    let endX = merged.has(branch.id)
      ? lastPos.x
      : Math.max(lastPos.x, Math.min(width - rightPad, yearToX(Math.max(nowFrac, parseEventFractionYear(lastEv)))));
    const mergeEvents = chronological.filter(
      (e) =>
        e.kind === "merge" &&
        Array.isArray(e.mergeFrom) &&
        e.mergeFrom.includes(branch.id) &&
        posMap.has(e.id)
    );

    for (const mergeEvent of mergeEvents) {
      const mPos = posMap.get(mergeEvent.id);
      if (mPos.x < firstPos.x) continue;
      const curveSpan = Math.min(58, Math.max(26, mPos.x - firstPos.x));
      const curveStartX = Math.max(firstPos.x, mPos.x - curveSpan);
      endX = Math.max(endX, curveStartX);

      const midX = (curveStartX + mPos.x) / 2;
      drawStyledPath(
        `M ${curveStartX} ${y} C ${midX} ${y}, ${midX} ${mPos.y}, ${mPos.x} ${mPos.y}`,
        2.6
      );
    }

    if (endX > firstPos.x) {
      drawStyledPath(`M ${firstPos.x} ${y} L ${endX} ${y}`, branch.isTrunk ? 3.4 : 2.6);
    }
  }

  // 5. 跨轨联动竖线（sync）
  const syncGroup = el("g", { class: "ov-syncs" }, svg);
  for (const ev of chronological) {
    if (!Array.isArray(ev.linksTo) || !ev.linksTo.length) continue;
    const pos = posMap.get(ev.id);
    const b = branchMap.get(ev.branch);
    if (!pos || !b) continue;

    for (const targetId of ev.linksTo) {
      if (!branchMap.has(targetId) || targetId === ev.branch) continue;
      const targetY = laneY(targetId);
      const isDimmed =
        activeBranch !== "all" && activeBranch !== ev.branch && activeBranch !== targetId;
      el("line", {
        x1: pos.x,
        y1: pos.y,
        x2: pos.x,
        y2: targetY,
        stroke: b.color,
        "stroke-width": 1.4,
        "stroke-dasharray": "3 3",
        opacity: isDimmed ? 0.14 : 0.55,
      }, syncGroup);

      el("circle", {
        cx: pos.x,
        cy: targetY,
        r: 3.4,
        fill: "#ffffff",
        stroke: b.color,
        "stroke-width": 1.7,
        opacity: isDimmed ? 0.2 : 0.9,
      }, syncGroup);
    }
  }

  // 6. 事件节点圆点 + 关键节点微标
  const nodesGroup = el("g", { class: "ov-nodes" }, svg);
  for (const ev of chronological) {
    const pos = posMap.get(ev.id);
    const b = branchMap.get(ev.branch);
    if (!pos || !b) continue;

    const isDimmed =
      activeBranch !== "all" &&
      ev.branch !== activeBranch &&
      !(Array.isArray(ev.linksTo) && ev.linksTo.includes(activeBranch)) &&
      !(Array.isArray(ev.mergeFrom) && ev.mergeFrom.includes(activeBranch));

    const isCurrent = ev.id === currentEventId;
    const isSpecial = ev.kind === "root" || ev.kind === "merge";
    const isKey = isSpecial || ev.kind === "branch-start";
    const r = isSpecial ? 7 : ev.kind === "branch-start" ? 6 : 5;

    const nodeG = el("g", {
      class: `ov-node${isCurrent ? " is-current" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-label": `${ev.date} ${ev.title}`,
      "data-ov-event": ev.id,
      opacity: isDimmed ? 0.22 : 1,
    }, nodesGroup);

    el("circle", {
      cx: pos.x,
      cy: pos.y,
      r: 15,
      fill: "transparent",
    }, nodeG);

    el("circle", {
      class: "ov-node-halo",
      cx: pos.x,
      cy: pos.y,
      r: isSpecial ? 15 : 11,
      fill: b.color,
      opacity: isCurrent ? 0.24 : 0,
    }, nodeG);

    if (isSpecial) {
      el("circle", {
        cx: pos.x,
        cy: pos.y,
        r: r + 2.8,
        fill: "#ffffff",
        stroke: b.color,
        "stroke-width": 2,
      }, nodeG);
    }

    el("circle", {
      cx: pos.x,
      cy: pos.y,
      r,
      fill: ev.sample ? "#ffffff" : b.color,
      stroke: ev.sample ? b.color : "#ffffff",
      "stroke-width": ev.sample ? 2.2 : 2,
    }, nodeG);

    // 关键拓扑节点自带微标（创会、支线启用、合流），不悬停即可读出主骨架
    if (isKey) {
      const microLabel =
        ev.kind === "root"
          ? `${ev.year} 创会`
          : ev.kind === "merge"
            ? `${ev.year} 合流`
            : `${b.shortName} 启用`;
      const isTopLane = b.lane === 0;
      const ly = isTopLane ? pos.y - 14 : pos.y + 19;
      const anchor =
        ev.kind === "merge" ? "end" : ev.kind === "root" || !isTopLane ? "start" : "middle";
      const lx =
        ev.kind === "merge" ? pos.x + 2 : ev.kind === "root" ? pos.x - 4 : pos.x + 6;

      const t = el("text", {
        x: lx,
        y: ly,
        "text-anchor": anchor,
        fill: b.color,
        "font-size": 10,
        "font-weight": 700,
        "font-family": "var(--font-mono)",
      }, nodeG);
      t.textContent = microLabel;
    }

    const showTip = () => {
      if (!tooltipEl) return;
      const svgRect = svg.getBoundingClientRect();
      const wrapRect = wrapEl.getBoundingClientRect();
      const scaleX = svgRect.width / width;
      const scaleY = svgRect.height / height;
      const px = pos.x * scaleX + (svgRect.left - wrapRect.left);
      const py = pos.y * scaleY + (svgRect.top - wrapRect.top);
      const clampedX = Math.max(130, Math.min(wrapRect.width - 130, px));

      tooltipEl.innerHTML = "";
      const meta = document.createElement("div");
      meta.className = "overview-tooltip-meta";
      meta.textContent = `${ev.date} · ${b.shortName}${ev.term ? ` · ${ev.term}` : ""}`;
      const title = document.createElement("p");
      title.className = "overview-tooltip-title";
      title.textContent = ev.title;
      tooltipEl.append(meta, title);

      tooltipEl.style.left = `${clampedX}px`;
      tooltipEl.style.top = `${Math.max(52, py)}px`;
      tooltipEl.hidden = false;
    };

    const hideTip = () => {
      if (tooltipEl) tooltipEl.hidden = true;
    };

    nodeG.addEventListener("mouseenter", showTip);
    nodeG.addEventListener("focus", showTip);
    nodeG.addEventListener("mouseleave", hideTip);
    nodeG.addEventListener("blur", hideTip);
    nodeG.addEventListener("click", () => {
      hideTip();
      onSelectEvent?.(ev.id);
    });
    nodeG.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        hideTip();
        onSelectEvent?.(ev.id);
      }
    });
  }
}

/**
 * 渲染竖版 N 轨精确对齐分支时间轴 SVG（实时测量每张卡片 DOM 坐标）
 */
export function renderVerticalGraph({
  svg,
  stageEl,
  branches,
  visibleEvents,
  sortDir = "asc",
  activeBranch = "all",
  activeEventId = null,
}) {
  svg.innerHTML = "";
  if (!branches.length || !visibleEvents.length) return;

  const metrics = computeRailMetrics(branches.length);
  const stageHeight = stageEl.scrollHeight;
  svg.setAttribute("viewBox", `0 0 ${metrics.width} ${stageHeight}`);
  svg.style.width = `${metrics.width}px`;
  svg.style.height = `${stageHeight}px`;

  const branchMap = new Map(branches.map((b) => [b.id, b]));
  const laneX = (branchId) => {
    const b = branchMap.get(branchId);
    const idx = b ? b.lane : 0;
    return metrics.xs[idx] ?? metrics.width / 2;
  };

  // 测量每个可见事件行的锚点 Y（精准对准卡片顶部 meta 行中心）
  const anchors = [];
  for (let i = 0; i < visibleEvents.length; i++) {
    const ev = visibleEvents[i];
    const rowEl = stageEl.querySelector(`[data-event-row="${CSS.escape(ev.id)}"]`);
    if (!rowEl) continue;
    const y = rowEl.offsetTop + 44;
    const x = laneX(ev.branch);
    anchors.push({ index: i, ev, x, y });
  }
  if (!anchors.length) return;

  const guidesGroup = el("g", { class: "vg-guides" }, svg);
  const railsGroup = el("g", { class: "vg-rails" }, svg);
  const curvesGroup = el("g", { class: "vg-curves" }, svg);
  const syncGroup = el("g", { class: "vg-syncs" }, svg);
  const nodesGroup = el("g", { class: "vg-nodes" }, svg);

  // 0. 建筑蓝图感背景参考轨道细线
  for (const b of branches) {
    const x = laneX(b.id);
    el("line", {
      x1: x,
      y1: 0,
      x2: x,
      y2: stageHeight,
      stroke: "rgba(15, 27, 42, .05)",
      "stroke-width": 1,
    }, guidesGroup);
  }

  // 1. 计算每条分支的垂直生存区间
  const branchSpans = new Map();
  for (const b of branches) {
    branchSpans.set(b.id, { minY: Infinity, maxY: -Infinity, hasDirect: false });
  }

  for (const a of anchors) {
    const { ev, y } = a;
    const span = branchSpans.get(ev.branch);
    if (span) {
      span.minY = Math.min(span.minY, y);
      span.maxY = Math.max(span.maxY, y);
      span.hasDirect = true;
    }

    if (Array.isArray(ev.linksTo)) {
      for (const tid of ev.linksTo) {
        const ts = branchSpans.get(tid);
        if (ts) {
          ts.minY = Math.min(ts.minY, y);
          ts.maxY = Math.max(ts.maxY, y);
        }
      }
    }
  }

  // 未并回的分支延续到时间线“最新”一端（正序在底部、倒序在顶部）
  const merged = mergedBranchIds(visibleEvents);
  const latestY = sortDir === "asc" ? Math.max(...anchors.map((a) => a.y)) : Math.min(...anchors.map((a) => a.y));
  for (const b of branches) {
    const span = branchSpans.get(b.id);
    if (!span || !span.hasDirect || merged.has(b.id)) continue;
    if (sortDir === "asc") span.maxY = Math.max(span.maxY, latestY);
    else span.minY = Math.min(span.minY, latestY);
  }

  const curveEvents = [];
  for (const a of anchors) {
    const { ev, y } = a;

    // 分叉曲线：branch-start
    if (ev.kind === "branch-start") {
      const parentId = ev.fromBranch || branchMap.get(ev.branch)?.parentBranch;
      if (parentId && branchMap.has(parentId) && parentId !== ev.branch) {
        const parentSpan = branchSpans.get(parentId);
        const dir = sortDir === "asc" ? -1 : 1;
        const delta = Math.min(58, Math.max(32, stageHeight * 0.04));
        const fromY = Math.max(14, Math.min(stageHeight - 14, y + dir * delta));

        if (parentSpan) {
          parentSpan.minY = Math.min(parentSpan.minY, fromY);
          parentSpan.maxY = Math.max(parentSpan.maxY, fromY);
        }

        curveEvents.push({
          fromX: laneX(parentId),
          fromY,
          toX: laneX(ev.branch),
          toY: y,
          color: branchMap.get(ev.branch).color,
          branchId: ev.branch,
          markOrigin: true,
        });
      }
    }

    // 合流曲线：merge
    if (ev.kind === "merge" && Array.isArray(ev.mergeFrom)) {
      const dir = sortDir === "asc" ? -1 : 1;
      const delta = Math.min(60, Math.max(34, stageHeight * 0.045));
      for (const srcId of ev.mergeFrom) {
        if (!branchMap.has(srcId) || srcId === ev.branch) continue;
        const srcSpan = branchSpans.get(srcId);
        if (!srcSpan || (!srcSpan.hasDirect && activeBranch !== "all" && activeBranch !== srcId)) {
          continue;
        }
        const joinY = Math.max(14, Math.min(stageHeight - 14, y + dir * delta));
        srcSpan.minY = Math.min(srcSpan.minY, joinY);
        srcSpan.maxY = Math.max(srcSpan.maxY, joinY);

        curveEvents.push({
          fromX: laneX(srcId),
          fromY: joinY,
          toX: laneX(ev.branch),
          toY: y,
          color: branchMap.get(srcId).color,
          branchId: srcId,
          markOrigin: false,
        });
      }
    }
  }

  // 2. 绘制所有活跃轨道的竖直主干线（底层柔光 + 彩色实线）
  for (const b of branches) {
    const span = branchSpans.get(b.id);
    if (!span || !Number.isFinite(span.minY) || !Number.isFinite(span.maxY)) continue;
    if (span.maxY <= span.minY) continue;

    const isDimmed = activeBranch !== "all" && activeBranch !== b.id;
    const x = laneX(b.id);

    if (!isDimmed) {
      el("line", {
        x1: x,
        y1: span.minY,
        x2: x,
        y2: span.maxY,
        stroke: b.color,
        "stroke-width": 9,
        "stroke-linecap": "round",
        opacity: 0.1,
      }, railsGroup);
    }

    el("line", {
      x1: x,
      y1: span.minY,
      x2: x,
      y2: span.maxY,
      stroke: b.color,
      "stroke-width": b.isTrunk ? 3.2 : 2.5,
      "stroke-linecap": "round",
      opacity: isDimmed ? 0.2 : 0.94,
    }, railsGroup);
  }

  // 3. 绘制贝塞尔分叉与合流曲线
  for (const c of curveEvents) {
    const isDimmed = activeBranch !== "all" && activeBranch !== c.branchId;
    const midY = (c.fromY + c.toY) / 2;
    const d = `M ${c.fromX} ${c.fromY} C ${c.fromX} ${midY}, ${c.toX} ${midY}, ${c.toX} ${c.toY}`;

    if (!isDimmed) {
      el("path", {
        d,
        fill: "none",
        stroke: c.color,
        "stroke-width": 8,
        "stroke-linecap": "round",
        opacity: 0.1,
      }, curvesGroup);
    }

    el("path", {
      d,
      fill: "none",
      stroke: c.color,
      "stroke-width": 2.6,
      "stroke-linecap": "round",
      opacity: isDimmed ? 0.2 : 0.96,
    }, curvesGroup);

    // 在分叉源点绘制一枚小空心母节点环，明确标示分支出处
    if (c.markOrigin && !isDimmed) {
      el("circle", {
        cx: c.fromX,
        cy: c.fromY,
        r: 3.4,
        fill: "#ffffff",
        stroke: c.color,
        "stroke-width": 2,
      }, nodesGroup);
    }
  }

  // 4. 跨轨联动横线 + 节点连接至卡片的细枝与端点 + 节点圆点
  for (const a of anchors) {
    const { ev, x, y } = a;
    const b = branchMap.get(ev.branch);
    if (!b) continue;

    const isCurrent = ev.id === activeEventId;

    // 节点到右侧卡片边缘的细枝连接器
    el("line", {
      x1: x + 8,
      y1: y,
      x2: metrics.width - 1,
      y2: y,
      stroke: b.color,
      "stroke-width": isCurrent ? 1.8 : 1.1,
      "stroke-dasharray": isCurrent ? "" : "2 3",
      opacity: isCurrent ? 0.72 : 0.34,
    }, syncGroup);

    el("circle", {
      cx: metrics.width - 2.5,
      cy: y,
      r: isCurrent ? 2.6 : 1.9,
      fill: b.color,
      opacity: isCurrent ? 0.9 : 0.5,
    }, syncGroup);

    // 跨轨联动线（linksTo）
    if (Array.isArray(ev.linksTo) && ev.linksTo.length) {
      for (const tid of ev.linksTo) {
        if (!branchMap.has(tid) || tid === ev.branch) continue;
        const tx = laneX(tid);
        const tb = branchMap.get(tid);
        el("line", {
          x1: x,
          y1: y,
          x2: tx,
          y2: y,
          stroke: b.color,
          "stroke-width": 1.7,
          "stroke-dasharray": "3 3",
          opacity: 0.74,
        }, syncGroup);

        el("circle", {
          cx: tx,
          cy: y,
          r: 4.2,
          fill: "#ffffff",
          stroke: tb ? tb.color : b.color,
          "stroke-width": 2,
        }, nodesGroup);
      }
    }

    const isSpecial = ev.kind === "root" || ev.kind === "merge";
    const r = isSpecial ? 7.5 : ev.kind === "branch-start" ? 6.5 : 5.5;

    if (isCurrent || isSpecial) {
      el("circle", {
        class: ev.kind === "merge" ? "vg-merge-pulse" : "",
        cx: x,
        cy: y,
        r: isCurrent ? r + 8 : r + 6,
        fill: b.color,
        opacity: isCurrent ? 0.2 : 0.13,
      }, nodesGroup);
    }

    if (isSpecial) {
      el("circle", {
        cx: x,
        cy: y,
        r: r + 2.8,
        fill: "#ffffff",
        stroke: b.color,
        "stroke-width": 2,
      }, nodesGroup);
    }

    el("circle", {
      cx: x,
      cy: y,
      r,
      fill: ev.sample ? "#ffffff" : b.color,
      stroke: ev.sample ? b.color : "#ffffff",
      "stroke-width": ev.sample ? 2.4 : 2.2,
    }, nodesGroup);
  }
}
