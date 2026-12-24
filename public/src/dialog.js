// dialog.js —— 弹窗 / 抽屉 / 灯箱共用的焦点与滚动管理。
// 打开时：记住触发元素、锁定页面滚动、把焦点移进弹层并在 Tab 时循环；关闭时把焦点还给触发元素。
// 弹层仍用 [hidden] 控制显隐，驱动它们的 data-* 钩子不变。

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

const stack = [];

function focusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter(
    (el) => !el.closest("[hidden]") && el.getClientRects().length > 0,
  );
}

function onKeydown(e) {
  const top = stack[stack.length - 1];
  if (!top || e.key !== "Tab") return;
  const items = focusables(top.el);
  if (!items.length) {
    e.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!top.el.contains(active)) {
    e.preventDefault();
    first.focus();
  } else if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

function syncScrollLock() {
  document.documentElement.classList.toggle("has-overlay", stack.length > 0);
}

/**
 * @param {HTMLElement} el 弹层根节点（带 hidden 属性的 backdrop）
 * @param {{ initialFocus?: HTMLElement | null }} [opts]
 */
export function openDialog(el, { initialFocus = null } = {}) {
  if (!el) return;
  const existing = stack.findIndex((s) => s.el === el);
  if (existing !== -1) stack.splice(existing, 1);
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  stack.push({ el, opener: existing !== -1 ? null : opener });
  el.hidden = false;
  if (stack.length === 1) document.addEventListener("keydown", onKeydown, true);
  syncScrollLock();
  const target = initialFocus || focusables(el)[0];
  requestAnimationFrame(() => target?.focus({ preventScroll: true }));
}

export function closeDialog(el) {
  if (!el) return;
  const idx = stack.findIndex((s) => s.el === el);
  el.hidden = true;
  if (idx === -1) return;
  const [{ opener }] = stack.splice(idx, 1);
  if (!stack.length) document.removeEventListener("keydown", onKeydown, true);
  syncScrollLock();
  if (opener && opener.isConnected && !opener.closest("[hidden]")) {
    opener.focus({ preventScroll: true });
  }
}

export function isDialogOpen() {
  return stack.length > 0;
}

/** 尊重系统“减少动态效果”设置的滚动方式 */
export function scrollBehavior() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}
