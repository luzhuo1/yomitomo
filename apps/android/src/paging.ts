// 「下一屏」翻页 + 手写笔快捷键翻页。
//
// 翻页单位是一屏高度（减去少量重叠，避免断句时丢行），上下滚动式呈现，
// 而不是整页跳转：PDF 在页内先滚屏、滚到底再进下一页；EPUB/文章在
// 章内先滚屏、滚到底再进下一章。
//
// 手写笔快捷键（小米平板 6 Pro 灵感触控笔侧键）：安卓 WebView 能否收到
// 笔侧键取决于系统/固件把侧键映射成什么事件。尽力覆盖三条通道：
//  1. PointerEvent：pen 的 button===2（安卓 BUTTON_STYLUS_PRIMARY 在
//     Chromium 里通常映射为右键）。短按翻下一屏，长按（≥550ms）翻上一屏。
//     button===5（橡皮键）保留给墨迹橡皮，不占。
//  2. keydown：PageDown/PageUp、空格、方向键（外接键盘/系统把笔键映射
//     成按键时走这条）。
//  3. contextmenu：笔侧键触发的右键菜单拦截掉，避免弹出菜单打断阅读。
// 若真机上侧键被系统手势吞掉（如小米的笔快捷方式全局手势），WebView
// 收不到任何事件，需在系统设置里把笔按键改为应用内/无全局动作后验证。

const PEN_KEY = 'pen-page-turn';

export function penPageTurnEnabled(): boolean {
  return localStorage.getItem(PEN_KEY) !== 'off';
}

export function setPenPageTurnEnabled(on: boolean): void {
  localStorage.setItem(PEN_KEY, on ? 'on' : 'off');
}

/** 一屏步长：视口高减重叠（约两行），保证断句处有上下文。 */
export function screenStep(scroller: HTMLElement): number {
  const overlap = Math.max(56, Math.round(scroller.clientHeight * 0.08));
  return Math.max(120, scroller.clientHeight - overlap);
}

export function atScrollEnd(scroller: HTMLElement, dir: 1 | -1): boolean {
  const max = scroller.scrollHeight - scroller.clientHeight;
  return dir > 0 ? scroller.scrollTop >= max - 4 : scroller.scrollTop <= 4;
}

/** 在当前滚动容器内翻一屏；已到顶/底返回 false，交给调用方跨页/跨章。 */
export function scrollScreen(scroller: HTMLElement, dir: 1 | -1): boolean {
  if (atScrollEnd(scroller, dir)) return false;
  scroller.scrollBy({ top: dir * screenStep(scroller), behavior: 'smooth' });
  return true;
}

export type ScreenTurnPlan =
  | { kind: 'scroll' }
  | { kind: 'cross'; carry: number };

/**
 * 规划一次整屏翻页（用户要求：下一屏可跨页，不要在页边界停住）。
 * 当前页剩余可滚距离不足一屏时，不先滚到底等下一次点按，而是直接跨页：
 * carry 是跨页后应在新页继续滚动的距离（新页顶部往下 carry，或新页底部
 * 往上 carry），保证一次点按总位移正好一屏、内容连续不跳行。
 */
export function planScreenTurn(scroller: HTMLElement, dir: 1 | -1): ScreenTurnPlan {
  const step = screenStep(scroller);
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const remaining = dir > 0 ? max - scroller.scrollTop : scroller.scrollTop;
  if (remaining >= step) return { kind: 'scroll' };
  return { kind: 'cross', carry: Math.max(0, step - Math.max(0, remaining)) };
}

export interface PagingHandlers {
  next: () => void;
  prev: () => void;
  /** 返回 false 时不处理（例如批注面板打开、正在选字）。 */
  enabled?: () => boolean;
}

const LONG_PRESS_MS = 550;

/**
 * 给阅读器挂键盘 + 笔侧键翻页。返回卸载函数，离开阅读器时调用。
 * 监听挂在 window 上（笔悬停/按键不一定落在滚动容器内）。
 */
export function attachPagingKeys(handlers: PagingHandlers): () => void {
  const active = () => handlers.enabled?.() !== false;
  const inField = () => {
    const t = document.activeElement;
    return t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement
      || t instanceof HTMLSelectElement || (t as HTMLElement | null)?.isContentEditable === true;
  };

  const onKeydown = (e: KeyboardEvent) => {
    if (!active() || inField() || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'PageDown' || e.key === 'ArrowDown' || (e.key === ' ' && !e.shiftKey)) {
      e.preventDefault();
      handlers.next();
    } else if (e.key === 'PageUp' || e.key === 'ArrowUp' || (e.key === ' ' && e.shiftKey)) {
      e.preventDefault();
      handlers.prev();
    }
  };

  // 笔侧键：短按下一屏，长按上一屏。按下时不立即翻，等松开判定长短，
  // 避免长按先误翻下一屏。
  let pressTimer = 0;
  let longPressed = false;
  let pressPointerId: number | null = null;
  const clearPress = () => {
    window.clearTimeout(pressTimer);
    pressTimer = 0;
    pressPointerId = null;
  };
  const onPointerDown = (e: PointerEvent) => {
    if (!penPageTurnEnabled() || !active()) return;
    if (e.pointerType !== 'pen' || e.button !== 2) return;
    e.preventDefault();
    longPressed = false;
    pressPointerId = e.pointerId;
    pressTimer = window.setTimeout(() => {
      longPressed = true;
      handlers.prev();
    }, LONG_PRESS_MS);
  };
  const onPointerUp = (e: PointerEvent) => {
    if (pressPointerId === null || e.pointerId !== pressPointerId) return;
    const wasLong = longPressed;
    clearPress();
    if (!wasLong && penPageTurnEnabled() && active()) handlers.next();
  };
  const onPointerCancel = (e: PointerEvent) => {
    if (e.pointerId === pressPointerId) clearPress();
  };
  const onContextMenu = (e: Event) => {
    // 笔侧键的右键菜单会打断阅读；只在翻页开启时拦截。
    if (penPageTurnEnabled() && active()) e.preventDefault();
  };

  window.addEventListener('keydown', onKeydown);
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);
  window.addEventListener('contextmenu', onContextMenu);
  return () => {
    clearPress();
    window.removeEventListener('keydown', onKeydown);
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerCancel, true);
    window.removeEventListener('contextmenu', onContextMenu);
  };
}
