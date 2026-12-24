// editor.js —— 安全码登录 + 线上可视化抽屉编辑器（节点 / 分支轨道 / PR 审核 / GitHub 存档日志）+ 前端 WebP 压缩。

import { closeDialog, openDialog } from "./dialog.js";

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    credentials: "same-origin",
    headers: {
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers || {}),
    },
    ...opts,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

// 与服务端 functions/_shared/http.ts、validate.ts 的上限保持一致
const MAX_PENDING_PHOTOS = 6;
const MAX_EVENT_PHOTOS = 12;
const TARGET_PHOTO_BYTES = 320 * 1024;
const MAX_PHOTO_BYTES = 520 * 1024;

function dataUrlBytes(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Math.floor((b64.length * 3) / 4);
}

/**
 * 浏览器端 Canvas 自动缩放并转码 WebP（长边 ≤ 1920px，目标 ≤ 320KB）。
 * 浏览器不支持 WebP 编码时降级 JPEG，同样逐步降低质量与尺寸直到满足上限。
 */
async function compressImageToWebp(file) {
  const bitmap = await createImageBitmap(file);
  let maxSide = 1920;
  let dataUrl = "";
  let mime = "image/webp";

  try {
    for (let round = 0; round < 4; round += 1) {
      let { width, height } = bitmap;
      if (width > maxSide || height > maxSide) {
        const scale = maxSide / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);

      let quality = 0.84;
      dataUrl = canvas.toDataURL(mime, quality);
      if (mime === "image/webp" && !dataUrl.startsWith("data:image/webp")) {
        mime = "image/jpeg";
        dataUrl = canvas.toDataURL(mime, quality);
      }
      while (dataUrlBytes(dataUrl) > TARGET_PHOTO_BYTES && quality > 0.5) {
        quality -= 0.1;
        dataUrl = canvas.toDataURL(mime, quality);
      }
      if (dataUrlBytes(dataUrl) <= MAX_PHOTO_BYTES) break;
      maxSide = Math.round(maxSide * 0.75);
    }
  } finally {
    bitmap.close?.();
  }

  if (dataUrlBytes(dataUrl) > MAX_PHOTO_BYTES) {
    throw new Error(`「${file.name}」压缩后仍超过 520KB，请先裁剪后再上传`);
  }
  return {
    dataUrl,
    finalKb: Math.round(dataUrlBytes(dataUrl) / 1024),
    origKb: Math.round(file.size / 1024),
    format: mime === "image/webp" ? "WebP" : "JPEG",
  };
}

/** 从日期里取出 “2024” 或 “2024-06” 作为自动 ID 的前缀 */
function datePrefixForId(dateStr) {
  const m = String(dateStr || "").match(/(\d{4})(?:[.\-/年](\d{1,2}))?/);
  if (!m) return "";
  return m[2] ? `${m[1]}-${m[2].padStart(2, "0")}` : m[1];
}

function autoEventId(dateStr) {
  const prefix = datePrefixForId(dateStr) || String(new Date().getFullYear());
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(2)), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${rand}`;
}

export function createEditorController({
  getState,
  onBundleUpdated,
  onAuthChanged,
  showToast,
  renderEventPreview,
  previewSubmission,
  exitPreview,
  openLightbox,
}) {
  const auth = {
    authenticated: false,
    user: null,
    mode: "static",
    codeIssuing: false,
    githubRepo: "",
    editMode: false,
  };

  let editingEventId = null; // null 表示新增
  let editingBaseEvent = null; // 打开编辑器时的节点原样，保存时交给服务端做冲突检查
  let formExistingPhotos = [];
  let formPendingPhotos = [];
  let branchDraft = [];

  const el = {
    authSlot: document.querySelector("[data-auth-slot]"),

    editBar: document.querySelector("[data-edit-bar]"),
    editRoleTag: document.querySelector("[data-edit-role-tag]"),
    editUserName: document.querySelector("[data-edit-user-name]"),
    editArchiveNote: document.querySelector("[data-edit-archive-note]"),
    btnAddEvent: document.querySelector("[data-action-add-event]"),
    btnManageBranches: document.querySelector("[data-action-manage-branches]"),
    btnOpenPrs: document.querySelector("[data-action-open-prs]"),
    prCountBadge: document.querySelector("[data-pr-count]"),
    btnOpenHistory: document.querySelector("[data-action-open-history]"),

    loginModal: document.querySelector("[data-login-modal]"),
    loginForm: document.querySelector("[data-login-form]"),
    loginCode: document.querySelector("[data-login-code]"),
    loginName: document.querySelector("[data-login-name]"),
    loginError: document.querySelector("[data-login-error]"),
    loginSubmit: document.querySelector("[data-login-submit]"),

    eventDrawer: document.querySelector("[data-event-drawer]"),
    eventDrawerEyebrow: document.querySelector("[data-event-drawer-eyebrow]"),
    eventDrawerTitle: document.querySelector("[data-event-drawer-title]"),
    eventForm: document.querySelector("[data-event-form]"),
    efBranch: document.querySelector("[data-ef-branch]"),
    efKind: document.querySelector("[data-ef-kind]"),
    efFromWrap: document.querySelector("[data-ef-from-wrap]"),
    efFrom: document.querySelector("[data-ef-from]"),
    efLinksWrap: document.querySelector("[data-ef-links-wrap]"),
    efLinks: document.querySelector("[data-ef-links]"),
    efMergeWrap: document.querySelector("[data-ef-merge-wrap]"),
    efMerge: document.querySelector("[data-ef-merge]"),
    efEra: document.querySelector("[data-ef-era]"),
    efPhotoInput: document.querySelector("[data-ef-photo-input]"),
    efPhotoStatus: document.querySelector("[data-ef-photo-status]"),
    efPhotoList: document.querySelector("[data-ef-photo-list]"),
    efError: document.querySelector("[data-ef-error]"),
    efSubmit: document.querySelector("[data-ef-submit]"),

    branchDrawer: document.querySelector("[data-branch-drawer]"),
    branchEditorList: document.querySelector("[data-branch-editor-list]"),
    btnAddBranchItem: document.querySelector("[data-add-branch-item]"),
    branchError: document.querySelector("[data-branch-error]"),
    btnSaveBranches: document.querySelector("[data-save-branches]"),

    prDrawer: document.querySelector("[data-pr-drawer]"),
    prList: document.querySelector("[data-pr-list]"),

    historyDrawer: document.querySelector("[data-history-drawer]"),
    historyList: document.querySelector("[data-history-list]"),

    btnAddPhotos: document.querySelector("[data-action-add-photos]"),
    btnOpenDraft: document.querySelector("[data-action-open-draft]"),
    draftCount: document.querySelector("[data-draft-count]"),
    draftDrawer: document.querySelector("[data-draft-drawer]"),
    draftList: document.querySelector("[data-draft-list]"),
    draftError: document.querySelector("[data-draft-error]"),
    draftPublish: document.querySelector("[data-draft-publish]"),
    draftNote: document.querySelector("[data-draft-note]"),
    draftPublishBtn: document.querySelector("[data-draft-publish-btn]"),
    draftDiscard: document.querySelector("[data-draft-discard]"),

    galleryDrawer: document.querySelector("[data-gallery-drawer]"),
    galleryDrawerTitle: document.querySelector("[data-gallery-drawer-title]"),
    galleryForm: document.querySelector("[data-gallery-form]"),
    gfPhotosWrap: document.querySelector("[data-gf-photos-wrap]"),
    gfInput: document.querySelector("[data-gf-input]"),
    gfStatus: document.querySelector("[data-gf-status]"),
    gfList: document.querySelector("[data-gf-list]"),
    gfSingle: document.querySelector("[data-gf-single]"),
    gfCreditWrap: document.querySelector("[data-gf-credit-wrap]"),
    gfBranch: document.querySelector("[data-gf-branch]"),
    gfEvent: document.querySelector("[data-gf-event]"),
    gfError: document.querySelector("[data-gf-error]"),
    gfSubmit: document.querySelector("[data-gf-submit]"),

    btnOpenCodes: document.querySelector("[data-action-open-codes]"),
    codesDrawer: document.querySelector("[data-codes-drawer]"),
    codesUnavailable: document.querySelector("[data-codes-unavailable]"),
    codeForm: document.querySelector("[data-code-form]"),
    codeError: document.querySelector("[data-code-error]"),
    codeSubmit: document.querySelector("[data-code-submit]"),
    issuedCode: document.querySelector("[data-issued-code]"),
    issuedCodeValue: document.querySelector("[data-issued-code-value]"),
    copyIssuedCode: document.querySelector("[data-copy-issued-code]"),
    codesList: document.querySelector("[data-codes-list]"),
  };

  function isAdmin() {
    return auth.authenticated && auth.user?.role === "admin";
  }

  function isEditActive() {
    return auth.authenticated && auth.editMode;
  }

  function renderAuthChrome() {
    if (el.authSlot) {
      if (!auth.authenticated) {
        el.authSlot.innerHTML = `<button type="button" class="nav-auth-btn" data-open-login>登录</button>`;
      } else {
        const roleLabel = isAdmin() ? "管理员" : "投稿者";
        el.authSlot.innerHTML = `
          <span class="nav-user-pill">
            <span>${roleLabel}</span>
            <strong>${escapeHtml(auth.user.name)}</strong>
          </span>
          <button type="button" class="nav-auth-btn${auth.editMode ? " is-active" : ""}" data-toggle-edit-mode>
            ${auth.editMode ? "退出编辑" : "编辑模式"}
          </button>
          <button type="button" class="nav-auth-btn" data-logout>退出</button>
        `;
      }
    }

    if (el.editBar) {
      el.editBar.hidden = !isEditActive();
    }

    if (auth.authenticated && auth.user) {
      if (el.editRoleTag) {
        el.editRoleTag.textContent = isAdmin() ? "管理员 · 直写主线" : "投稿者 · PR 审核流";
        el.editRoleTag.classList.toggle("is-contributor", !isAdmin());
      }
      if (el.editUserName) el.editUserName.textContent = auth.user.name;
      if (el.editArchiveNote) {
        el.editArchiveNote.textContent = isAdmin()
          ? "改动先保存为草稿，点「待发布」里的发布后访客可见"
          : "投稿提交后由管理员审核";
      }
      if (el.btnManageBranches) el.btnManageBranches.hidden = !isAdmin();
      if (el.btnOpenPrs) el.btnOpenPrs.hidden = !isAdmin();
      if (el.btnOpenCodes) el.btnOpenCodes.hidden = !isAdmin();
      if (el.btnOpenDraft) el.btnOpenDraft.hidden = !isAdmin();
    }

    onAuthChanged?.({
      authenticated: auth.authenticated,
      user: auth.user,
      editMode: isEditActive(),
      isAdmin: isAdmin(),
    });
  }

  // ---------- 草稿（待发布的改动） ----------
  let draftChanges = [];

  function setDraftCount(n) {
    if (el.draftCount) el.draftCount.textContent = String(n);
    el.btnOpenDraft?.classList.toggle("has-changes", n > 0);
  }

  async function refreshDraftCount() {
    if (!isAdmin()) return;
    try {
      const res = await apiJson("/api/draft");
      draftChanges = res.changes || [];
      setDraftCount(draftChanges.length);
    } catch {
      // ignore
    }
  }

  /** 管理员的任何写入成功后：显示草稿内容并刷新待发布数量 */
  function afterDraftSave(res, message) {
    if (res?.bundle) onBundleUpdated(res.bundle);
    showToast(message || "已保存到草稿，发布后访客可见");
    refreshDraftCount();
  }

  async function refreshPrCount() {
    if (!isAdmin()) return;
    try {
      const res = await apiJson("/api/prs");
      const count = Array.isArray(res.prs) ? res.prs.length : 0;
      if (el.prCountBadge) {
        el.prCountBadge.textContent = String(count);
        el.prCountBadge.hidden = count === 0;
      }
    } catch {
      // ignore
    }
  }

  async function initAuth() {
    try {
      const res = await apiJson("/api/auth/me");
      auth.authenticated = Boolean(res.authenticated);
      auth.user = res.user || null;
      auth.mode = res.mode || "static";
      auth.githubRepo = res.githubRepo || "";
      auth.codeIssuing = Boolean(res.codeIssuing);
      auth.editMode = auth.authenticated;
    } catch {
      auth.authenticated = false;
      auth.user = null;
      auth.editMode = false;
    }
    renderAuthChrome();
    if (isAdmin()) {
      refreshPrCount();
      refreshDraftCount();
    }
  }

  function openLoginModal() {
    if (!el.loginModal) return;
    if (el.loginError) el.loginError.hidden = true;
    el.loginForm?.reset();
    openDialog(el.loginModal, { initialFocus: el.loginCode });
  }

  // 表单有未保存的改动时，Esc / 点遮罩 / 取消 先确认，避免误触丢掉整段内容
  let eventFormDirty = false;
  let branchDraftDirty = false;
  let issuedCodeCopied = false;
  let galleryFormDirty = false;

  function confirmDiscard() {
    if (el.codesDrawer && !el.codesDrawer.hidden && el.issuedCode && !el.issuedCode.hidden && !issuedCodeCopied) {
      return window.confirm("刚签发的投稿码还没有复制，关闭后将无法再次查看。确定关闭吗？");
    }
    const dirty =
      (el.galleryDrawer && !el.galleryDrawer.hidden && galleryFormDirty) ||
      (el.eventDrawer && !el.eventDrawer.hidden && eventFormDirty) ||
      (el.branchDrawer && !el.branchDrawer.hidden && branchDraftDirty);
    if (!dirty) return true;
    return window.confirm("有尚未保存的改动，确定关闭吗？");
  }

  /** 用户主动关闭（Esc、遮罩、取消/关闭按钮）：有未保存内容时先确认 */
  function requestClose() {
    if (!confirmDiscard()) return;
    closeAllOverlays();
  }

  function closeAllOverlays() {
    galleryFormDirty = false;
    eventFormDirty = false;
    branchDraftDirty = false;
    if (el.issuedCode) el.issuedCode.hidden = true;
    if (el.issuedCodeValue) el.issuedCodeValue.textContent = "";
    [el.draftDrawer, el.galleryDrawer, el.codesDrawer, el.historyDrawer, el.prDrawer, el.branchDrawer, el.eventDrawer, el.loginModal].forEach((o) => {
      if (o && !o.hidden) closeDialog(o);
    });
  }

  // ---------- 事件节点可视化编辑器 ----------
  function syncKindFields() {
    const kind = el.efKind?.value || "milestone";
    if (el.efFromWrap) el.efFromWrap.hidden = kind !== "branch-start";
    if (el.efMergeWrap) el.efMergeWrap.hidden = kind !== "merge";
  }

  function renderPhotoEditList() {
    if (!el.efPhotoList) return;
    const rows = [
      ...formExistingPhotos.map((p, idx) => ({
        kind: "existing",
        idx,
        src: p.src,
        caption: p.caption || "",
        credit: p.credit || "",
        badge: "已存档",
      })),
      ...formPendingPhotos.map((p, idx) => ({
        kind: "pending",
        idx,
        src: p.dataUrl,
        caption: p.caption || "",
        credit: p.credit || "",
        badge: `${p.finalKb}KB ${p.format || "WebP"}`,
      })),
    ];

    el.efPhotoList.innerHTML = rows
      .map(
        (r) => `
      <div class="photo-edit-row" data-photo-kind="${r.kind}" data-photo-idx="${r.idx}">
        <img src="${escapeHtml(r.src)}" alt="" />
        <div class="photo-edit-inputs">
          <input type="text" data-photo-field="caption" value="${escapeHtml(r.caption)}" placeholder="照片说明（如：东区 102 合照）" />
          <input type="text" data-photo-field="credit" value="${escapeHtml(r.credit)}" placeholder="供图署名（${r.badge}）" />
        </div>
        <button type="button" class="event-toggle-btn is-danger" data-remove-photo="${r.kind}:${r.idx}">移除</button>
      </div>
    `,
      )
      .join("");
  }

  function openEventEditor(existingEvent = null) {
    if (!auth.authenticated) {
      openLoginModal();
      return;
    }
    const { branches, eras } = getState();
    editingEventId = existingEvent ? existingEvent.id : null;
    editingBaseEvent = existingEvent ? structuredClone(existingEvent) : null;
    formExistingPhotos = existingEvent ? (existingEvent.photos || []).map((p) => ({ ...p })) : [];
    formPendingPhotos = [];

    if (el.efError) el.efError.hidden = true;
    if (el.eventDrawerEyebrow) {
      el.eventDrawerEyebrow.textContent = editingEventId ? `EDIT · ${editingEventId}` : "NEW EVENT NODE";
    }
    if (el.eventDrawerTitle) {
      el.eventDrawerTitle.textContent = editingEventId ? "编辑时间线节点" : "新增时间线节点";
    }
    if (el.efSubmit) {
      el.efSubmit.textContent = isAdmin() ? "保存并存档到 GitHub" : "提交投稿（创建 GitHub PR）";
    }

    // 动态填充分支、父分支、联动/合流复选框、时期下拉
    const branchOpts = branches
      .map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.name)} (${escapeHtml(b.code)})</option>`)
      .join("");
    if (el.efBranch) el.efBranch.innerHTML = branchOpts;
    if (el.efFrom) el.efFrom.innerHTML = `<option value="">（自动使用分支默认父轨）</option>${branchOpts}`;

    const checkPillsHtml = (nameAttr, selectedList = []) =>
      branches
        .map(
          (b) => `
        <label class="check-pill">
          <input type="checkbox" name="${nameAttr}" value="${escapeHtml(b.id)}"${selectedList.includes(b.id) ? " checked" : ""} />
          <span>${escapeHtml(b.shortName)}</span>
        </label>
      `,
        )
        .join("");

    if (el.efLinks) el.efLinks.innerHTML = checkPillsHtml("linksTo", existingEvent?.linksTo || []);
    if (el.efMerge) el.efMerge.innerHTML = checkPillsHtml("mergeFrom", existingEvent?.mergeFrom || []);

    if (el.efEra) {
      el.efEra.innerHTML =
        `<option value="">（不归属特定时期）</option>` +
        eras.map((er) => `<option value="${escapeHtml(er.id)}">${escapeHtml(er.code || "")} · ${escapeHtml(er.title)}</option>`).join("");
    }

    const f = el.eventForm;
    if (f) {
      f.reset();
      f.elements.date.value = existingEvent?.date || "";
      f.elements.term.value = existingEvent?.term || "";
      f.elements.id.value = existingEvent?.id || "";
      f.elements.id.readOnly = Boolean(editingEventId);
      f.elements.id.placeholder = "留空按日期自动生成";
      f.elements.sortKey.value = existingEvent?.sortKey || "";
      f.elements.title.value = existingEvent?.title || "";
      f.elements.branch.value = existingEvent?.branch || branches[0]?.id || "main";
      f.elements.kind.value = existingEvent?.kind || "milestone";
      f.elements.fromBranch.value = existingEvent?.fromBranch || "";
      f.elements.era.value = existingEvent?.era || "";
      f.elements.ref.value = existingEvent?.ref || "";
      f.elements.summary.value = existingEvent?.summary || "";
      f.elements.details.value = (existingEvent?.details || []).join("\n");
      f.elements.departments.value = (existingEvent?.departments || []).join(", ");
      f.elements.tags.value = (existingEvent?.tags || []).join(", ");
      f.elements.location.value = existingEvent?.location || "";
      f.elements.source.value = existingEvent?.source || (isAdmin() ? "协会档案" : `${auth.user.name} 投稿`);
      f.elements.quoteText.value = existingEvent?.quote?.text || "";
      f.elements.quoteAuthor.value = existingEvent?.quote?.author || "";
      f.elements.links.value = (existingEvent?.links || []).map((l) => `${l.label} | ${l.href}`).join("\n");
      f.elements.sample.checked = Boolean(existingEvent?.sample);
    }

    syncKindFields();
    renderPhotoEditList();
    if (el.efPhotoStatus) el.efPhotoStatus.textContent = `单张自动压至 ≤ 320KB WebP · 单次最多 ${MAX_PENDING_PHOTOS} 张 · 每个节点最多 ${MAX_EVENT_PHOTOS} 张`;
    eventFormDirty = false;
    openDialog(el.eventDrawer, { initialFocus: el.eventForm?.elements.date });
  }

  async function deleteEventById(id, title) {
    if (!isAdmin()) return;
    if (!window.confirm(`确定删除节点「${title}」吗？\n删除先保存在草稿里，发布前可以在「待发布」里撤销。`)) {
      return;
    }
    try {
      const res = await apiJson(`/api/events/${encodeURIComponent(id)}`, { method: "DELETE" });
      afterDraftSave(res, `已删除「${title}」（草稿，发布后生效）`);
    } catch (err) {
      showToast(`删除失败：${err.message}`);
    }
  }

  // ---------- 分支轨道管理器（可扩展任意 N 轨） ----------
  function renderBranchEditorList() {
    if (!el.branchEditorList) return;
    const allIds = branchDraft.map((b) => b.id);
    el.branchEditorList.innerHTML = branchDraft
      .map(
        (b, idx) => `
      <div class="branch-editor-item" style="--branch-color:${escapeHtml(b.color || "#0a6fb1")}" data-branch-idx="${idx}">
        <div class="branch-editor-item-head">
          <strong>轨道 #${idx + 1} · ${escapeHtml(b.name || b.id || "新支线")}</strong>
          <div class="event-head-controls">
            <button type="button" class="event-toggle-btn" data-branch-move="${idx}:-1"${idx === 0 ? " disabled" : ""}>上移</button>
            <button type="button" class="event-toggle-btn" data-branch-move="${idx}:1"${idx === branchDraft.length - 1 ? " disabled" : ""}>下移</button>
            <button type="button" class="event-toggle-btn is-danger" data-branch-remove="${idx}"${branchDraft.length <= 1 ? " disabled" : ""}>移除</button>
          </div>
        </div>
        <div class="field-grid-2">
          <label class="field">
            <span>分支 ID (slug) *</span>
            <input type="text" data-bf="id" value="${escapeHtml(b.id || "")}" placeholder="north-205" />
          </label>
          <label class="field">
            <span>轨道短码 (code)</span>
            <input type="text" data-bf="code" value="${escapeHtml(b.code || "")}" placeholder="north/205" />
          </label>
        </div>
        <div class="field-grid-2">
          <label class="field">
            <span>名称 *</span>
            <input type="text" data-bf="name" value="${escapeHtml(b.name || "")}" placeholder="北区新据点支线" />
          </label>
          <label class="field">
            <span>简称</span>
            <input type="text" data-bf="shortName" value="${escapeHtml(b.shortName || "")}" placeholder="北区 205" />
          </label>
        </div>
        <div class="field-grid-2">
          <label class="field">
            <span>轨道配色</span>
            <div class="color-row">
              <input type="color" data-bf="color" value="${escapeHtml(b.color || "#4854a6")}" />
              <input type="text" data-bf="colorText" value="${escapeHtml(b.color || "#4854a6")}" />
            </div>
          </label>
          <label class="field">
            <span>默认父分支</span>
            <select data-bf="parentBranch">
              <option value="">（无 / 独立主干）</option>
              ${allIds
                .filter((id) => id && id !== b.id)
                .map((id) => `<option value="${escapeHtml(id)}"${b.parentBranch === id ? " selected" : ""}>${escapeHtml(id)}</option>`)
                .join("")}
            </select>
          </label>
        </div>
        <div class="field-grid-2">
          <label class="field">
            <span>据点位置</span>
            <input type="text" data-bf="location" value="${escapeHtml(b.location || "")}" placeholder="校园地点 / 仓库" />
          </label>
          <label class="field">
            <span>启用年份</span>
            <input type="text" data-bf="since" value="${escapeHtml(b.since || "")}" placeholder="2026" />
          </label>
        </div>
        <label class="field">
          <span>脉络简介</span>
          <input type="text" data-bf="description" value="${escapeHtml(b.description || "")}" placeholder="这条分支承载的故事与定位" />
        </label>
        <div class="check-pills">
          <label class="check-pill">
            <input type="checkbox" data-bf="isTrunk"${b.isTrunk ? " checked" : ""} />
            <span>设为主线（自动排第 0 轨）</span>
          </label>
          <label class="check-pill">
            <input type="checkbox" data-bf="featured"${b.featured ? " checked" : ""} />
            <span>在底部“支线档案”展示独立卡片</span>
          </label>
        </div>
      </div>
    `,
      )
      .join("");
  }

  function openBranchManager() {
    if (!isAdmin()) return;
    const { rawData } = getState();
    branchDraft = (rawData?.branches || []).map((b) => ({ ...b }));
    if (el.branchError) el.branchError.hidden = true;
    renderBranchEditorList();
    branchDraftDirty = false;
    openDialog(el.branchDrawer);
  }

  // ---------- 投稿审核（管理员） ----------
  // 面板分两层：列表 → 单个投稿的审核详情（卡片预览、改动对比、位置、预检、操作）
  let reviewDetail = null;

  const KIND_LABELS = {
    milestone: "常规里程碑",
    "branch-start": "从父分支分叉",
    sync: "跨轨道联动",
    merge: "多支线合流",
    root: "起源节点",
  };

  function relTime(iso) {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return "";
    const min = Math.round((Date.now() - t) / 60000);
    if (min < 1) return "刚刚";
    if (min < 60) return `${min} 分钟前`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} 小时前`;
    const d = Math.round(h / 24);
    return d < 30 ? `${d} 天前` : new Date(t).toLocaleDateString("zh-CN");
  }

  function branchName(id) {
    if (!id) return "";
    const b = getState().branchMap?.get(id);
    return b ? b.name : id;
  }

  /** 审核时逐字段对比的内容（展示用文本） */
  function reviewFields(ev) {
    if (!ev) return {};
    return {
      日期: ev.date || "",
      届次: ev.term || "",
      标题: ev.title || "",
      所属分支: branchName(ev.branch),
      节点类型: KIND_LABELS[ev.kind || "milestone"] || ev.kind || "",
      分叉来源: ev.kind === "branch-start" ? branchName(ev.fromBranch) : "",
      跨轨联动: (ev.linksTo || []).map(branchName).join("、"),
      汇入支线: (ev.mergeFrom || []).map(branchName).join("、"),
      时期: getState().eraMap?.get(ev.era)?.title || ev.era || "",
      短标: ev.ref || "",
      摘要: ev.summary || "",
      详细故事: (ev.details || []).join("\n"),
      部门: (ev.departments || []).join("、"),
      标签: (ev.tags || []).join("、"),
      地点: ev.location || "",
      寄语: ev.quote ? `${ev.quote.text}${ev.quote.author ? ` —— ${ev.quote.author}` : ""}` : "",
      链接: (ev.links || []).map((l) => `${l.label} | ${l.href}`).join("\n"),
      照片: (ev.photos || []).map((p) => p.caption || p.src.split("/").pop()).join("\n"),
      来源: ev.source || "",
      征集示例: ev.sample ? "是" : "",
    };
  }

  function diffRowsHtml(before, after) {
    const a = reviewFields(before);
    const b = reviewFields(after);
    const rows = Object.keys(b).filter((k) => (a[k] || "") !== (b[k] || ""));
    if (!rows.length) return `<p class="form-hint">与主线现有版本相比没有内容变化。</p>`;
    return `
      <div class="review-diff">
        ${rows
          .map(
            (k) => `
          <div class="review-diff-row">
            <div class="review-diff-field">${escapeHtml(k)}</div>
            <div class="review-diff-before">${a[k] ? escapeHtml(a[k]) : `<span class="review-empty">（空）</span>`}</div>
            <div class="review-diff-after">${b[k] ? escapeHtml(b[k]) : `<span class="review-empty">（删除）</span>`}</div>
          </div>`,
          )
          .join("")}
      </div>`;
  }

  /** 投稿分支上的新照片尚未进入主线，预览时改走管理员专用的 /api/prs/<n>/media/ */
  function withPreviewPhotos(ev, sub) {
    const fresh = new Set(sub.newPhotos || []);
    return {
      ...ev,
      photos: (ev.photos || []).map((p) => {
        const rel = String(p.src || "").replace(/^\/api\/media\//, "");
        return fresh.has(rel) ? { ...p, src: `/api/prs/${sub.number}/media/${rel}` } : p;
      }),
    };
  }

  function positionHtml(sub) {
    const events = sub.previewBundle?.events || [];
    const idx = events.findIndex((e) => e.id === sub.event.id);
    if (idx === -1) return "";
    const prev = events[idx - 1];
    const next = events[idx + 1];
    const parts = [];
    if (prev) parts.push(`排在「${escapeHtml(prev.date)} ${escapeHtml(prev.title)}」之后`);
    if (next) parts.push(`「${escapeHtml(next.date)} ${escapeHtml(next.title)}」之前`);
    return `<p class="review-position">合并后在时间线上${parts.length ? parts.join("、") : "是唯一的节点"}（第 ${idx + 1} / ${events.length} 个）。</p>`;
  }

  function setPrCount(count) {
    if (!el.prCountBadge) return;
    el.prCountBadge.textContent = String(count);
    el.prCountBadge.hidden = count === 0;
  }

  async function renderReviewList() {
    reviewDetail = null;
    el.prList.innerHTML = `<p class="form-hint">正在加载待审核投稿…</p>`;
    try {
      const res = await apiJson("/api/prs");
      const prs = res.prs || [];
      setPrCount(prs.length);
      if (!prs.length) {
        el.prList.innerHTML = `<p class="form-hint">目前没有待审核的投稿。</p>`;
        return;
      }
      el.prList.innerHTML = prs
        .map((pr) => {
          const isGallery = pr.kind === "gallery";
          const isUpdate = pr.action === "update";
          const badge = isGallery ? "照片墙" : isUpdate ? "修改" : "新增";
          const badgeClass = isGallery ? " is-gallery" : isUpdate ? " is-update" : "";
          const meta = [
            pr.date,
            pr.branch ? branchName(pr.branch) : "",
            isGallery ? `${pr.photoCount} 张照片` : pr.photoCount ? `附 ${pr.photoCount} 张照片` : "",
          ].filter(Boolean);
          return `
        <article class="pr-card">
          <div class="pr-card-head">
            <span class="review-action-badge${badgeClass}">${badge}</span>
            <h4>${escapeHtml(pr.label || pr.title)}</h4>
          </div>
          <div class="pr-meta">
            ${meta.length ? `${escapeHtml(meta.join(" · "))} · ` : ""}
            ${escapeHtml(pr.actor)} 投稿于 ${escapeHtml(relTime(pr.createdAt))}
          </div>
          <div class="pr-actions">
            <button type="button" class="btn primary sm" data-review-open="${pr.number}">审核</button>
          </div>
        </article>`;
        })
        .join("");
    } catch (err) {
      el.prList.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }

  /** 投稿分支上的新照片尚未进入主线，审核时改走 /api/prs/<n>/media/ */
  function previewSrc(src, sub) {
    const rel = String(src || "").replace(/^\/api\/media\//, "");
    return (sub.newPhotos || []).includes(rel) ? `/api/prs/${sub.number}/media/${rel}` : src;
  }

  function galleryReviewHtml(sub) {
    const events = getState().events || [];
    return `<div class="review-gallery">
      ${sub.gallery
        .map((g) => {
          const ev = g.eventId ? events.find((e) => e.id === g.eventId) : null;
          const src = previewSrc(g.src, sub);
          const cap = `${g.caption}${g.credit ? ` · 供图：${g.credit}` : ""}`;
          return `
        <figure class="review-gallery-item">
          <button type="button" class="wall-tile-img" data-lightbox-src="${escapeHtml(src)}" data-lightbox-cap="${escapeHtml(cap)}">
            <img src="${escapeHtml(src)}" alt="${escapeHtml(g.caption)}" loading="lazy" />
          </button>
          <figcaption>
            <strong>${escapeHtml(g.caption)}</strong>
            <span class="pr-meta">${[g.date, g.branch ? branchName(g.branch) : "", g.credit ? `供图 ${g.credit}` : "", ev ? `关联「${ev.title}」` : ""]
              .filter(Boolean)
              .map(escapeHtml)
              .join(" · ")}</span>
          </figcaption>
        </figure>`;
        })
        .join("")}
    </div>`;
  }

  async function renderReviewDetail(number) {
    el.prList.innerHTML = `<p class="form-hint">正在读取投稿 #${number}…</p>`;
    let sub;
    try {
      sub = (await apiJson(`/api/prs/${number}`)).submission;
    } catch (err) {
      el.prList.innerHTML = `
        <button type="button" class="review-back" data-review-back>返回列表</button>
        <p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    reviewDetail = sub;
    const isGallery = sub.kind === "gallery";
    const isUpdate = sub.action === "update";
    const blocked = sub.problems.length > 0;
    const badge = isGallery ? `照片墙 · ${sub.gallery.length} 张` : isUpdate ? "修改节点" : "新增节点";
    const showcase = isGallery
      ? galleryReviewHtml(sub)
      : `${renderEventPreview(withPreviewPhotos(sub.event, sub))}${positionHtml(sub)}`;

    el.prList.innerHTML = `
      <button type="button" class="review-back" data-review-back>返回列表</button>

      <div class="review-head">
        <span class="review-action-badge${isGallery ? " is-gallery" : isUpdate ? " is-update" : ""}">${badge}</span>
        <div class="pr-meta">
          #${sub.number} · ${escapeHtml(sub.actor)} 投稿于 ${escapeHtml(relTime(sub.createdAt))}
          ${sub.url ? ` · <a class="event-link" href="${escapeHtml(sub.url)}" target="_blank" rel="noopener">在 GitHub 查看</a>` : ""}
        </div>
      </div>

      ${sub.problems.map((p) => `<p class="review-alert is-error" role="alert">无法合并：${escapeHtml(p)}</p>`).join("")}
      ${sub.warnings.map((w) => `<p class="review-alert">${escapeHtml(w)}</p>`).join("")}

      <section class="review-section">
        <h4 class="review-section-title">展示效果</h4>
        ${showcase}
      </section>

      ${
        isUpdate && sub.currentEvent
          ? `<section class="review-section">
              <h4 class="review-section-title">改动对比 <span class="review-legend"><span class="is-before">主线现有</span><span class="is-after">投稿内容</span></span></h4>
              ${diffRowsHtml(sub.currentEvent, sub.event)}
            </section>`
          : ""
      }

      <div class="review-reject" data-review-reject hidden>
        <label class="field">
          <span>退回原因（会以留言形式记在 GitHub 上，可不填）</span>
          <textarea rows="3" maxlength="500" data-review-reason placeholder="如：时间有误，请核对后重新提交"></textarea>
        </label>
        <div class="modal-actions">
          <button type="button" class="btn secondary sm" data-review-reject-cancel>取消</button>
          <button type="button" class="btn danger sm" data-review-reject-confirm>确认退回</button>
        </div>
      </div>

      <div class="review-actions" data-review-actions>
        <button type="button" class="btn secondary" data-review-preview${sub.previewBundle ? "" : " disabled"}>${isGallery ? "在照片墙中预览" : "在时间线中预览"}</button>
        <button type="button" class="btn danger" data-review-reject-open>退回</button>
        <button type="button" class="btn primary" data-review-merge${blocked ? " disabled" : ""}>通过（加入草稿）</button>
      </div>
    `;
    el.prList.scrollTop = 0;
    el.prList.closest(".drawer-body")?.scrollTo?.({ top: 0 });
  }

  async function openPrDrawer() {
    if (!isAdmin() || !el.prDrawer || !el.prList) return;
    if (el.prDrawer.hidden) openDialog(el.prDrawer);
    await renderReviewList();
  }

  async function reopenReviewDetail(number) {
    if (!el.prDrawer) return;
    if (el.prDrawer.hidden) openDialog(el.prDrawer);
    await renderReviewDetail(number);
  }

  // ---------- 照片墙：上传 / 编辑 ----------
  let galleryEditing = null; // null = 上传新照片；否则为正在编辑的条目
  let galleryPending = []; // { dataUrl, finalKb, format, caption, credit, filename }

  function fillGallerySelects(item) {
    const { branches, events } = getState();
    if (el.gfBranch) {
      el.gfBranch.innerHTML =
        `<option value="">（不指定）</option>` +
        branches.map((b) => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.name)}</option>`).join("");
      el.gfBranch.value = item?.branch || "";
    }
    if (el.gfEvent) {
      el.gfEvent.innerHTML =
        `<option value="">（不关联）</option>` +
        events
          .map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.date)} · ${escapeHtml(e.title)}</option>`)
          .join("");
      el.gfEvent.value = item?.eventId || "";
    }
  }

  function renderGalleryPending() {
    if (!el.gfList) return;
    el.gfList.innerHTML = galleryPending
      .map(
        (p, i) => `
      <div class="photo-edit-row" data-gp-idx="${i}">
        <img src="${escapeHtml(p.dataUrl)}" alt="" />
        <div class="photo-edit-inputs">
          <input type="text" data-gp-field="caption" value="${escapeHtml(p.caption)}" maxlength="140" placeholder="照片说明 *（如：2019 年东区 102 门口合影）" />
          <input type="text" data-gp-field="credit" value="${escapeHtml(p.credit)}" maxlength="60" placeholder="供图（留空则用默认供图）· ${p.finalKb}KB ${p.format}" />
        </div>
        <button type="button" class="event-toggle-btn is-danger" data-gp-remove="${i}">移除</button>
      </div>`,
      )
      .join("");
    if (el.gfStatus) {
      el.gfStatus.textContent = galleryPending.length
        ? `已选 ${galleryPending.length} 张，最多 ${MAX_PENDING_PHOTOS} 张`
        : `单张自动压至 ≤ 320KB · 最多 ${MAX_PENDING_PHOTOS} 张`;
    }
  }

  function openGalleryEditor(item = null) {
    if (!auth.authenticated) {
      openLoginModal();
      return;
    }
    if (item && !isAdmin()) return;
    galleryEditing = item;
    galleryPending = [];
    galleryFormDirty = false;
    const f = el.galleryForm;
    f?.reset();
    if (el.gfError) el.gfError.hidden = true;
    const editing = Boolean(item);
    if (el.galleryDrawerTitle) el.galleryDrawerTitle.textContent = editing ? "编辑照片" : "上传照片";
    if (el.gfPhotosWrap) el.gfPhotosWrap.hidden = editing;
    if (el.gfSingle) el.gfSingle.hidden = !editing;
    if (el.gfCreditWrap) el.gfCreditWrap.hidden = editing;
    if (f) {
      f.elements.date.value = item?.date || "";
      f.elements.caption.value = item?.caption || "";
      f.elements.credit.value = item?.credit || "";
      f.elements.defaultCredit.value = auth.user?.name || "";
    }
    fillGallerySelects(item);
    renderGalleryPending();
    if (el.gfSubmit) el.gfSubmit.textContent = isAdmin() ? "保存到草稿" : "提交投稿";
    openDialog(el.galleryDrawer, { initialFocus: editing ? f?.elements.caption : null });
  }

  async function deleteGalleryItem(item) {
    if (!isAdmin()) return;
    if (!window.confirm(`确定删除照片「${item.caption}」吗？\n删除先保存在草稿里，发布前可以在「待发布」里撤销。`)) return;
    try {
      const res = await apiJson(`/api/gallery/${encodeURIComponent(item.id)}`, { method: "DELETE" });
      afterDraftSave(res, `已删除照片「${item.caption}」（草稿，发布后生效）`);
    } catch (err) {
      showToast(`删除失败：${err.message}`);
    }
  }

  // ---------- 待发布面板 ----------
  const CHANGE_VERB = { add: "新增", modify: "修改", remove: "删除" };
  const CHANGE_NOUN = { event: "节点", gallery: "照片", branches: "", meta: "" };

  function renderDraftList() {
    if (!el.draftList) return;
    if (el.draftPublish) el.draftPublish.hidden = draftChanges.length === 0;
    if (!draftChanges.length) {
      el.draftList.innerHTML = `<p class="form-hint">草稿里没有待发布的改动。</p>`;
      return;
    }
    el.draftList.innerHTML = draftChanges
      .map(
        (c) => `
      <div class="draft-row">
        <span class="draft-action is-${c.action}">${CHANGE_VERB[c.action]}${CHANGE_NOUN[c.type]}</span>
        <span class="draft-label">${c.date ? `<time class="num-tabular">${escapeHtml(c.date)}</time> ` : ""}${escapeHtml(c.label)}</span>
        <button type="button" class="event-toggle-btn" data-draft-revert="${escapeHtml(c.key)}" data-draft-label="${escapeHtml(c.label)}">撤销</button>
      </div>`,
      )
      .join("");
  }

  async function openDraftDrawer() {
    if (!isAdmin() || !el.draftDrawer) return;
    if (el.draftError) el.draftError.hidden = true;
    if (el.draftNote) el.draftNote.value = "";
    el.draftList.innerHTML = `<p class="form-hint">正在读取草稿…</p>`;
    if (el.draftPublish) el.draftPublish.hidden = true;
    openDialog(el.draftDrawer);
    await refreshDraftCount();
    renderDraftList();
  }

  function showDraftError(msg) {
    if (!el.draftError) return;
    el.draftError.textContent = msg;
    el.draftError.hidden = false;
  }

  // ---------- 投稿码签发与撤销（管理员） ----------
  function formatDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("zh-CN");
  }

  async function refreshCodesList() {
    if (!el.codesList) return;
    if (!auth.codeIssuing) {
      el.codesList.innerHTML = "";
      return;
    }
    el.codesList.innerHTML = `<p class="form-hint">正在加载投稿码…</p>`;
    try {
      const res = await apiJson("/api/access-codes");
      const codes = res.codes || [];
      if (!codes.length) {
        el.codesList.innerHTML = `<p class="form-hint">还没有签发过投稿码。</p>`;
        return;
      }
      el.codesList.innerHTML = `
        <h4 class="codes-list-title">有效的投稿码（${codes.length}）</h4>
        ${codes
          .map(
            (c) => `
          <div class="commit-row code-row">
            <div class="commit-row-head">
              <strong>${escapeHtml(c.label)}</strong>
              <button type="button" class="event-toggle-btn is-danger" data-revoke-code="${escapeHtml(c.id)}" data-code-label="${escapeHtml(c.label)}">撤销</button>
            </div>
            <div class="commit-meta">
              署名 ${escapeHtml(c.name)}${c.allowCustomName ? "（可自填）" : ""} ·
              ${escapeHtml(c.createdBy)} 签发于 ${escapeHtml(formatDate(c.createdAt))} ·
              ${c.expiresAt ? `${escapeHtml(formatDate(c.expiresAt))} 到期` : "长期有效"}
            </div>
          </div>`,
          )
          .join("")}`;
    } catch (err) {
      el.codesList.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }

  async function openCodesDrawer() {
    if (!isAdmin() || !el.codesDrawer) return;
    if (el.codeError) el.codeError.hidden = true;
    if (el.issuedCode) el.issuedCode.hidden = true;
    if (el.codesUnavailable) el.codesUnavailable.hidden = auth.codeIssuing;
    if (el.codeForm) el.codeForm.hidden = !auth.codeIssuing;
    openDialog(el.codesDrawer, { initialFocus: auth.codeIssuing ? el.codeForm?.elements.label : null });
    await refreshCodesList();
  }

  async function openHistoryDrawer() {
    if (!auth.authenticated || !el.historyDrawer || !el.historyList) return;
    openDialog(el.historyDrawer);
    el.historyList.innerHTML = `<p class="form-hint">正在拉取 GitHub 存档记录...</p>`;
    try {
      const res = await apiJson("/api/history");
      const commits = res.commits || [];
      if (!commits.length) {
        el.historyList.innerHTML = `<p class="form-hint">暂无提交记录。</p>`;
        return;
      }
      el.historyList.innerHTML = commits
        .map(
          (c) => `
        <div class="commit-row">
          <div class="commit-row-head">
            <span class="commit-sha">${escapeHtml(c.shortSha || c.sha?.slice(0, 7))}</span>
            ${c.url ? `<a class="event-link" href="${escapeHtml(c.url)}" target="_blank" rel="noopener">查看 Diff</a>` : `<span class="commit-meta">本地模式</span>`}
          </div>
          <div style="font-size:14px;font-weight:600">${escapeHtml(c.message)}</div>
          <div class="commit-meta">${escapeHtml(c.author)} · ${escapeHtml(c.date ? new Date(c.date).toLocaleString("zh-CN") : "")}</div>
        </div>
      `,
        )
        .join("");
    } catch (err) {
      el.historyList.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }

  function bindEditorEvents() {
    // 顶栏认证按钮与内联登录按钮
    document.addEventListener("click", async (e) => {
      if (e.target.closest("[data-open-login]")) {
        openLoginModal();
        return;
      }
      if (e.target.closest("[data-toggle-edit-mode]")) {
        auth.editMode = !auth.editMode;
        renderAuthChrome();
        return;
      }
      if (e.target.closest("[data-logout]")) {
        await apiJson("/api/auth/logout", { method: "POST" }).catch(() => {});
        auth.authenticated = false;
        auth.user = null;
        auth.editMode = false;
        closeAllOverlays();
        renderAuthChrome();
        showToast("已退出登录");
        return;
      }
      const closeM = e.target.closest("[data-close-modal]");
      if (closeM) {
        requestClose();
        return;
      }
      const closeD = e.target.closest("[data-close-drawer]");
      if (closeD) {
        requestClose();
        return;
      }
    });

    // 点击遮罩关闭
    [el.loginModal, el.eventDrawer, el.branchDrawer, el.prDrawer, el.historyDrawer, el.codesDrawer, el.galleryDrawer, el.draftDrawer].forEach((overlay) => {
      overlay?.addEventListener("click", (e) => {
        if (e.target === overlay) requestClose();
      });
    });

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") requestClose();
    });

    // 安全码登录提交
    el.loginForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (el.loginError) el.loginError.hidden = true;
      if (el.loginSubmit) el.loginSubmit.disabled = true;
      try {
        const res = await apiJson("/api/auth/login", {
          method: "POST",
          body: {
            code: el.loginCode?.value || "",
            displayName: el.loginName?.value || "",
          },
        });
        auth.authenticated = true;
        auth.user = res.user;
        auth.editMode = true;
        closeAllOverlays();
        renderAuthChrome();
        if (isAdmin()) {
          refreshPrCount();
          refreshDraftCount();
        }
        showToast(`已登录：${res.user.name}（${res.user.role === "admin" ? "管理员" : "投稿者"}）`);
      } catch (err) {
        if (el.loginError) {
          el.loginError.textContent = err.message;
          el.loginError.hidden = false;
        }
      } finally {
        if (el.loginSubmit) el.loginSubmit.disabled = false;
      }
    });

    // 控制台按钮
    el.btnAddEvent?.addEventListener("click", () => openEventEditor(null));
    el.btnManageBranches?.addEventListener("click", openBranchManager);
    el.btnOpenPrs?.addEventListener("click", openPrDrawer);
    el.btnOpenHistory?.addEventListener("click", openHistoryDrawer);
    el.btnOpenCodes?.addEventListener("click", openCodesDrawer);

    el.codeForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (el.codeError) el.codeError.hidden = true;
      if (el.codeSubmit) el.codeSubmit.disabled = true;
      const f = el.codeForm;
      try {
        const res = await apiJson("/api/access-codes", {
          method: "POST",
          body: {
            label: f.elements.label.value.trim(),
            name: f.elements.name.value.trim(),
            allowCustomName: f.elements.allowCustomName.checked,
            expiresInDays: f.elements.expiresInDays.value ? Number(f.elements.expiresInDays.value) : null,
          },
        });
        f.reset();
        if (el.issuedCodeValue) el.issuedCodeValue.textContent = res.code;
        issuedCodeCopied = false;
        if (el.issuedCode) el.issuedCode.hidden = false;
        el.copyIssuedCode?.focus();
        await refreshCodesList();
      } catch (err) {
        if (el.codeError) {
          el.codeError.textContent = err.message;
          el.codeError.hidden = false;
        }
      } finally {
        if (el.codeSubmit) el.codeSubmit.disabled = false;
      }
    });

    el.copyIssuedCode?.addEventListener("click", async () => {
      const code = el.issuedCodeValue?.textContent || "";
      try {
        await navigator.clipboard.writeText(code);
        issuedCodeCopied = true;
        showToast("投稿码已复制");
      } catch {
        // 无剪贴板权限时选中文本，方便手动复制
        const range = document.createRange();
        range.selectNodeContents(el.issuedCodeValue);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        showToast("请手动复制已选中的投稿码");
      }
    });

    el.codesList?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-revoke-code]");
      if (!btn) return;
      const id = btn.getAttribute("data-revoke-code");
      const label = btn.getAttribute("data-code-label") || "";
      if (!window.confirm(`确定撤销投稿码「${label}」吗？\n用它登录的人会立即退出，且无法再登录。`)) return;
      btn.disabled = true;
      try {
        await apiJson(`/api/access-codes/${encodeURIComponent(id)}`, { method: "DELETE" });
        showToast(`已撤销「${label}」`);
        await refreshCodesList();
      } catch (err) {
        showToast(`撤销失败：${err.message}`);
        btn.disabled = false;
      }
    });

    // 事件表单联动
    el.efKind?.addEventListener("change", syncKindFields);
    el.eventForm?.addEventListener("input", () => {
      eventFormDirty = true;
    });
    el.eventForm?.addEventListener("change", () => {
      eventFormDirty = true;
    });
    el.branchEditorList?.addEventListener("input", () => {
      branchDraftDirty = true;
    });
    el.branchDrawer?.addEventListener("click", (e) => {
      if (e.target.closest("[data-branch-move], [data-branch-remove], [data-add-branch-item]")) branchDraftDirty = true;
    });

    // 节点 ID 留空时在提交时按日期自动生成；这里只更新占位提示，不往输入框里塞值
    el.eventForm?.elements.date?.addEventListener("input", () => {
      if (editingEventId) return;
      const prefix = datePrefixForId(el.eventForm.elements.date.value);
      el.eventForm.elements.id.placeholder = prefix ? `留空自动生成，如 ${prefix}-xxxx` : "2024-campus-event";
    });

    // 照片选择与 WebP 自动压缩
    el.efPhotoInput?.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      const room = Math.min(
        MAX_PENDING_PHOTOS - formPendingPhotos.length,
        MAX_EVENT_PHOTOS - formExistingPhotos.length - formPendingPhotos.length,
      );
      if (room <= 0) {
        showToast(`单次最多新增 ${MAX_PENDING_PHOTOS} 张、单个节点最多 ${MAX_EVENT_PHOTOS} 张照片`);
        e.target.value = "";
        return;
      }
      const accepted = files.slice(0, room);
      if (el.efPhotoStatus) el.efPhotoStatus.textContent = "正在压缩转码 WebP...";
      try {
        for (const f of accepted) {
          const compressed = await compressImageToWebp(f);
          formPendingPhotos.push({
            filename: f.name,
            dataUrl: compressed.dataUrl,
            finalKb: compressed.finalKb,
            format: compressed.format,
            caption: "",
            credit: auth.user?.name || "",
          });
        }
        renderPhotoEditList();
        if (el.efPhotoStatus) {
          const skipped = files.length - accepted.length;
          el.efPhotoStatus.textContent =
            `已添加 ${accepted.length} 张（自动压缩，保存时与节点一起原子写入 GitHub）` +
            (skipped > 0 ? `；超出上限，忽略 ${skipped} 张` : "");
        }
      } catch (err) {
        showToast(`图片处理失败：${err.message}`);
      } finally {
        e.target.value = "";
      }
    });

    // 照片列表文字编辑与移除
    el.efPhotoList?.addEventListener("input", (e) => {
      const row = e.target.closest("[data-photo-kind]");
      const field = e.target.getAttribute("data-photo-field");
      if (!row || !field) return;
      const kind = row.getAttribute("data-photo-kind");
      const idx = Number(row.getAttribute("data-photo-idx"));
      const targetArr = kind === "existing" ? formExistingPhotos : formPendingPhotos;
      if (targetArr[idx]) targetArr[idx][field] = e.target.value;
    });

    el.efPhotoList?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-remove-photo]");
      if (!btn) return;
      const [kind, idxStr] = btn.getAttribute("data-remove-photo").split(":");
      const idx = Number(idxStr);
      if (kind === "existing") formExistingPhotos.splice(idx, 1);
      else formPendingPhotos.splice(idx, 1);
      renderPhotoEditList();
    });

    // 事件表单提交
    el.eventForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (el.efError) el.efError.hidden = true;
      if (el.efSubmit) el.efSubmit.disabled = true;

      try {
        const f = el.eventForm;
        const splitCsv = (s) =>
          String(s || "")
            .split(/[,，]/)
            .map((x) => x.trim())
            .filter(Boolean);

        const links = String(f.elements.links.value || "")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [label, href] = line.split("|").map((s) => s.trim());
            return { label: label || href, href: href || "" };
          })
          .filter((l) => l.href);

        const linksTo = Array.from(f.querySelectorAll('input[name="linksTo"]:checked')).map((i) => i.value);
        const mergeFrom = Array.from(f.querySelectorAll('input[name="mergeFrom"]:checked')).map((i) => i.value);

        const isEdit = Boolean(editingEventId);
        const payloadEvent = {
          id: f.elements.id.value.trim() || (isEdit ? editingEventId : autoEventId(f.elements.date.value)),
          date: f.elements.date.value.trim(),
          sortKey: f.elements.sortKey.value.trim(),
          term: f.elements.term.value.trim(),
          branch: f.elements.branch.value,
          kind: f.elements.kind.value,
          fromBranch: f.elements.kind.value === "branch-start" ? f.elements.fromBranch.value : "",
          linksTo,
          mergeFrom: f.elements.kind.value === "merge" ? mergeFrom : [],
          era: f.elements.era.value,
          ref: f.elements.ref.value.trim(),
          title: f.elements.title.value.trim(),
          summary: f.elements.summary.value.trim(),
          details: String(f.elements.details.value || "")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
          departments: splitCsv(f.elements.departments.value),
          tags: splitCsv(f.elements.tags.value),
          location: f.elements.location.value.trim(),
          source: f.elements.source.value.trim(),
          quote: f.elements.quoteText.value.trim()
            ? {
                text: f.elements.quoteText.value.trim(),
                author: f.elements.quoteAuthor.value.trim(),
              }
            : undefined,
          links,
          photos: formExistingPhotos,
          sample: f.elements.sample.checked,
        };

        const url = isEdit ? `/api/events/${encodeURIComponent(editingEventId)}` : "/api/events";
        const method = isEdit ? "PUT" : "POST";

        const res = await apiJson(url, {
          method,
          body: {
            event: payloadEvent,
            pendingPhotos: formPendingPhotos,
            ...(isEdit && editingBaseEvent ? { baseEvent: editingBaseEvent } : {}),
          },
        });

        closeAllOverlays();
        if (res.mode === "draft") {
          afterDraftSave(res);
        } else if (res.mode === "pr") {
          showToast("投稿已提交，等待管理员审核");
        }
      } catch (err) {
        if (el.efError) {
          el.efError.textContent = err.message;
          el.efError.hidden = false;
        }
      } finally {
        if (el.efSubmit) el.efSubmit.disabled = false;
      }
    });

    // 分支编辑器内部交互
    el.branchEditorList?.addEventListener("input", (e) => {
      const card = e.target.closest("[data-branch-idx]");
      const field = e.target.getAttribute("data-bf");
      if (!card || !field) return;
      const idx = Number(card.getAttribute("data-branch-idx"));
      const item = branchDraft[idx];
      if (!item) return;

      if (field === "isTrunk" || field === "featured") {
        item[field] = e.target.checked;
      } else if (field === "color" || field === "colorText") {
        item.color = e.target.value;
        card.style.setProperty("--branch-color", item.color);
        const sibling = card.querySelector(field === "color" ? '[data-bf="colorText"]' : '[data-bf="color"]');
        if (sibling && /^#[0-9a-f]{6}$/i.test(item.color)) sibling.value = item.color;
      } else {
        item[field] = e.target.value;
      }
    });

    el.branchEditorList?.addEventListener("click", (e) => {
      const moveBtn = e.target.closest("[data-branch-move]");
      if (moveBtn) {
        const [idxStr, deltaStr] = moveBtn.getAttribute("data-branch-move").split(":");
        const idx = Number(idxStr);
        const next = idx + Number(deltaStr);
        if (next >= 0 && next < branchDraft.length) {
          const [moved] = branchDraft.splice(idx, 1);
          branchDraft.splice(next, 0, moved);
          renderBranchEditorList();
        }
        return;
      }
      const remBtn = e.target.closest("[data-branch-remove]");
      if (remBtn) {
        const idx = Number(remBtn.getAttribute("data-branch-remove"));
        branchDraft.splice(idx, 1);
        renderBranchEditorList();
      }
    });

    el.btnAddBranchItem?.addEventListener("click", () => {
      const n = branchDraft.length + 1;
      const trunkId = branchDraft.find((b) => b.isTrunk)?.id || branchDraft[0]?.id || "";
      branchDraft.push({
        id: `branch-${n}`,
        code: `branch/${n}`,
        name: `新支线 ${n}`,
        shortName: `支线 ${n}`,
        role: "扩展支线",
        isTrunk: false,
        featured: true,
        parentBranch: trunkId,
        color: ["#4854a6", "#247a52", "#7b4678", "#a8423b"][n % 4],
        location: "",
        since: String(new Date().getFullYear()),
        description: "",
      });
      renderBranchEditorList();
    });

    el.btnSaveBranches?.addEventListener("click", async () => {
      if (el.branchError) el.branchError.hidden = true;
      el.btnSaveBranches.disabled = true;
      try {
        const res = await apiJson("/api/branches", {
          method: "PUT",
          body: { branches: branchDraft },
        });
        closeAllOverlays();
        afterDraftSave(res, `分支轨道已保存到草稿（共 ${branchDraft.length} 条）`);
      } catch (err) {
        if (el.branchError) {
          el.branchError.textContent = err.message;
          el.branchError.hidden = false;
        }
      } finally {
        el.btnSaveBranches.disabled = false;
      }
    });

    // ---------- 照片墙上传 / 编辑 ----------
    el.btnAddPhotos?.addEventListener("click", () => openGalleryEditor(null));
    el.galleryForm?.addEventListener("input", () => {
      galleryFormDirty = true;
    });

    el.gfInput?.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = "";
      if (!files.length) return;
      const room = MAX_PENDING_PHOTOS - galleryPending.length;
      if (room <= 0) {
        showToast(`单次最多上传 ${MAX_PENDING_PHOTOS} 张照片`);
        return;
      }
      if (el.gfStatus) el.gfStatus.textContent = "正在压缩…";
      try {
        for (const f of files.slice(0, room)) {
          const c = await compressImageToWebp(f);
          galleryPending.push({ filename: f.name, dataUrl: c.dataUrl, finalKb: c.finalKb, format: c.format, caption: "", credit: "" });
        }
        galleryFormDirty = true;
      } catch (err) {
        showToast(`图片处理失败：${err.message}`);
      }
      renderGalleryPending();
      el.gfList?.querySelector('[data-gp-field="caption"]')?.focus();
    });

    el.gfList?.addEventListener("input", (e) => {
      const row = e.target.closest("[data-gp-idx]");
      const field = e.target.getAttribute("data-gp-field");
      const item = row && galleryPending[Number(row.getAttribute("data-gp-idx"))];
      if (item && field) item[field] = e.target.value;
    });

    el.gfList?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-gp-remove]");
      if (!btn) return;
      galleryPending.splice(Number(btn.getAttribute("data-gp-remove")), 1);
      renderGalleryPending();
    });

    el.galleryForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (el.gfError) el.gfError.hidden = true;
      const f = el.galleryForm;
      const shared = {
        date: f.elements.date.value.trim(),
        branch: f.elements.branch.value,
        eventId: f.elements.eventId.value,
      };
      const fail = (msg) => {
        if (el.gfError) {
          el.gfError.textContent = msg;
          el.gfError.hidden = false;
        }
      };
      if (!galleryEditing) {
        if (!galleryPending.length) return fail("请先选择照片。");
        const missing = galleryPending.findIndex((p) => !p.caption.trim());
        if (missing !== -1) return fail(`第 ${missing + 1} 张照片还没有填写说明。`);
      }
      if (el.gfSubmit) el.gfSubmit.disabled = true;
      try {
        let res;
        if (galleryEditing) {
          res = await apiJson(`/api/gallery/${encodeURIComponent(galleryEditing.id)}`, {
            method: "PUT",
            body: { item: { ...shared, caption: f.elements.caption.value.trim(), credit: f.elements.credit.value.trim() } },
          });
        } else {
          res = await apiJson("/api/gallery", {
            method: "POST",
            body: {
              ...shared,
              credit: f.elements.defaultCredit.value.trim(),
              photos: galleryPending.map((p) => ({ dataUrl: p.dataUrl, caption: p.caption.trim(), credit: p.credit.trim() })),
            },
          });
        }
        const count = galleryPending.length;
        const wasEditing = Boolean(galleryEditing);
        closeAllOverlays();
        if (res.mode === "pr") showToast("照片已提交，等待管理员审核");
        else afterDraftSave(res, wasEditing ? "照片信息已保存到草稿" : `${count} 张照片已保存到草稿，发布后访客可见`);
      } catch (err) {
        fail(err.message);
      } finally {
        if (el.gfSubmit) el.gfSubmit.disabled = false;
      }
    });

    // ---------- 待发布面板 ----------
    el.btnOpenDraft?.addEventListener("click", openDraftDrawer);

    el.draftList?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-draft-revert]");
      if (!btn) return;
      const label = btn.getAttribute("data-draft-label");
      if (!window.confirm(`撤销「${label}」的改动，恢复成线上的样子？`)) return;
      btn.disabled = true;
      try {
        const res = await apiJson("/api/draft", { method: "POST", body: { action: "revert", key: btn.getAttribute("data-draft-revert") } });
        if (res.bundle) onBundleUpdated(res.bundle);
        draftChanges = res.changes || [];
        setDraftCount(draftChanges.length);
        renderDraftList();
        showToast(`已撤销「${label}」`);
      } catch (err) {
        showDraftError(err.message);
        btn.disabled = false;
      }
    });

    el.draftDiscard?.addEventListener("click", async () => {
      if (!window.confirm(`放弃草稿里的全部 ${draftChanges.length} 项改动？此操作不能撤销。`)) return;
      el.draftDiscard.disabled = true;
      try {
        const res = await apiJson("/api/draft", { method: "POST", body: { action: "discard" } });
        if (res.bundle) onBundleUpdated(res.bundle);
        draftChanges = [];
        setDraftCount(0);
        renderDraftList();
        showToast("已放弃全部草稿");
      } catch (err) {
        showDraftError(err.message);
      } finally {
        el.draftDiscard.disabled = false;
      }
    });

    el.draftPublishBtn?.addEventListener("click", async () => {
      if (el.draftError) el.draftError.hidden = true;
      el.draftPublishBtn.disabled = true;
      el.draftPublishBtn.textContent = "正在发布…";
      try {
        const res = await apiJson("/api/draft", { method: "POST", body: { action: "publish", note: el.draftNote?.value || "" } });
        if (res.bundle) onBundleUpdated(res.bundle);
        const n = (res.published || []).length;
        draftChanges = [];
        setDraftCount(0);
        closeAllOverlays();
        showToast(`已发布 ${n} 项改动，网站更新后访客即可看到`);
      } catch (err) {
        showDraftError(err.message);
      } finally {
        el.draftPublishBtn.disabled = false;
        el.draftPublishBtn.textContent = "发布";
      }
    });

    // 投稿审核面板
    el.prList?.addEventListener("click", async (e) => {
      const t = e.target;
      const open = t.closest("[data-review-open]");
      if (open) {
        await renderReviewDetail(Number(open.getAttribute("data-review-open")));
        return;
      }
      if (t.closest("[data-review-back]")) {
        await renderReviewList();
        return;
      }
      const thumb = t.closest("[data-lightbox-src]");
      if (thumb) {
        openLightbox?.(thumb.getAttribute("data-lightbox-src"), thumb.getAttribute("data-lightbox-cap"));
        return;
      }
      const sub = reviewDetail;
      if (!sub) return;

      if (t.closest("[data-review-preview]")) {
        if (!sub.previewBundle) return;
        closeAllOverlays();
        if (sub.kind === "gallery") {
          const ids = new Set(sub.gallery.map((g) => g.id));
          previewSubmission?.({
            bundle: {
              ...sub.previewBundle,
              gallery: (sub.previewBundle.gallery || []).map((g) => (ids.has(g.id) ? { ...g, src: previewSrc(g.src, sub) } : g)),
            },
            galleryIds: [...ids],
            label: `投稿 #${sub.number} · 照片墙 ${sub.gallery.length} 张（尚未通过）`,
            onBack: () => reopenReviewDetail(sub.number),
          });
          return;
        }
        const focusId = sub.event.id;
        previewSubmission?.({
          bundle: {
            ...sub.previewBundle,
            events: sub.previewBundle.events.map((ev) => (ev.id === focusId ? withPreviewPhotos(ev, sub) : ev)),
          },
          focusId,
          label: `投稿 #${sub.number} · ${sub.event.title}（尚未通过）`,
          onBack: () => reopenReviewDetail(sub.number),
        });
        return;
      }

      const rejectBox = el.prList.querySelector("[data-review-reject]");
      const actions = el.prList.querySelector("[data-review-actions]");
      if (t.closest("[data-review-reject-open]")) {
        if (rejectBox) rejectBox.hidden = false;
        if (actions) actions.hidden = true;
        rejectBox?.querySelector("textarea")?.focus();
        return;
      }
      if (t.closest("[data-review-reject-cancel]")) {
        if (rejectBox) rejectBox.hidden = true;
        if (actions) actions.hidden = false;
        return;
      }

      const confirmReject = t.closest("[data-review-reject-confirm]");
      const merge = t.closest("[data-review-merge]");
      if (!confirmReject && !merge) return;
      if (merge && sub.warnings.length && !window.confirm(`${sub.warnings.join("\n")}\n\n仍要合并吗？`)) return;

      const btn = confirmReject || merge;
      btn.disabled = true;
      try {
        const res = await apiJson(`/api/prs/${sub.number}`, {
          method: "POST",
          body: merge
            ? { action: "merge" }
            : { action: "close", reason: el.prList.querySelector("[data-review-reason]")?.value.trim() || "" },
        });
        const name = sub.kind === "gallery" ? `照片墙 ${sub.gallery.length} 张` : sub.event.title;
        if (merge) afterDraftSave(res, `已通过「${name}」，已加入草稿，发布后上线`);
        else showToast(`已退回「${name}」`);
        await renderReviewList();
      } catch (err) {
        showToast(`操作失败：${err.message}`);
        btn.disabled = false;
      }
    });
  }

  bindEditorEvents();

  return {
    initAuth,
    isEditActive,
    isAdmin,
    openEventEditor,
    deleteEventById,
    openLoginModal,
    openGalleryEditor,
    deleteGalleryItem,
  };
}
