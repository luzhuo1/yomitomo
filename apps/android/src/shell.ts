// 原版外壳复刻（结构与操作流程，不只是配色）。桌面原版顶层是左侧栏
// 导航：字标 → 阅读库 / 阅读记忆 / 助手 / 统计 → 底部设置；阅读器在
// 内容区全屏展开、侧栏隐藏，顶栏「← 阅读库」+ 居中书名 + 底部进度条，
// 顶栏下方居中悬浮胶囊工具栏；划线走选字后浮动菜单（复制/划线/
// 记录想法/问一下）。安卓版按同一结构复刻，触控适配只放大点按目标。
// 源：apps/desktop shell/app-shell-chrome.tsx、app-sidebar.tsx、
// packages/reader-ui reader-toolbar.tsx / reader-selection-menu.tsx。

export const el = (tag: string, cls?: string, text?: string) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

export type Section = 'library' | 'memory' | 'agents' | 'stats' | 'settings';

export interface NavHandlers {
  library: () => void;
  memory: () => void;
  agents: () => void;
  stats: () => void;
  settings: () => void;
}

/**
 * 左侧栏导航（原版布局）：字标在顶，四入口纵排，设置在底部。
 * 返回侧栏元素；内容区由调用方以 .content 容器并排放置。
 */
export function sidebar(active: Section, nav: NavHandlers): HTMLElement {
  const side = el('aside', 'sidebar');
  const wordmark = el('button', 'wordmark', 'Yomitomo') as HTMLButtonElement;
  wordmark.onclick = nav.library;
  side.append(wordmark);
  const navEl = el('nav', 'side-nav');
  navEl.setAttribute('aria-label', '主导航');
  const items: [Section, string, () => void][] = [
    ['library', '阅读库', nav.library],
    ['memory', '阅读记忆', nav.memory],
    ['agents', '助手', nav.agents],
    ['stats', '统计', nav.stats],
  ];
  for (const [key, label, go] of items) {
    const b = el('button', `side-link${key === active ? ' is-active' : ''}`, label) as HTMLButtonElement;
    b.onclick = go;
    navEl.append(b);
  }
  side.append(navEl, el('div', 'side-spacer'));
  const settings = el('button',
    `side-link${active === 'settings' ? ' is-active' : ''}`, '⚙ 设置') as HTMLButtonElement;
  settings.onclick = nav.settings;
  side.append(settings);
  return side;
}

/** 带侧栏的页面骨架：返回内容容器，调用方往里填。 */
export function pageWithSidebar(
  app: HTMLElement, active: Section, nav: NavHandlers,
): HTMLElement {
  app.innerHTML = '';
  app.classList.add('has-sidebar');
  const content = el('div', 'content');
  app.append(sidebar(active, nav), content);
  return content;
}

export interface ReaderHeaderOpts {
  title: string;
  meta?: string;
  onBack: () => void;
  /** 0..1 阅读进度，画在顶栏底部（原版 ReaderToolbarProgress）。 */
  progress: () => number;
}

/** 阅读器顶栏：左「← 阅读库」，中书名+元信息居中，底部一条进度。 */
export function readerHeader(opts: ReaderHeaderOpts): { header: HTMLElement; updateProgress: () => void } {
  const header = el('header', 'reader-head');
  const back = el('button', 'reader-back', '← 阅读库') as HTMLButtonElement;
  back.onclick = opts.onBack;
  const copy = el('div', 'reader-head-copy');
  copy.append(el('div', 'reader-head-title', opts.title));
  if (opts.meta) copy.append(el('div', 'reader-head-meta', opts.meta));
  const spacer = el('div', 'reader-head-spacer');
  const bar = el('div', 'reader-progress');
  const fill = el('span', 'reader-progress-fill');
  bar.append(fill);
  header.append(back, copy, spacer, bar);
  const updateProgress = () => {
    const p = Math.min(1, Math.max(0, opts.progress()));
    fill.style.transform = `scaleX(${p})`;
  };
  updateProgress();
  return { header, updateProgress };
}

/** 顶栏下方居中悬浮胶囊工具栏（原版 reader-floating-toolbar）。 */
export function floatingToolbar(): HTMLElement {
  const bar = el('div', 'floating-toolbar');
  bar.setAttribute('aria-label', '阅读工具');
  return bar;
}

export function toolBtn(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', 'tool-btn', label) as HTMLButtonElement;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.onclick = onClick;
  return b;
}

export function toolSep(): HTMLElement {
  return el('span', 'tool-sep');
}

export interface SelectionMenuActions {
  highlight: () => void;
  thought: () => void;
  ask: () => void;
}

/**
 * 选字浮动菜单（原版 reader-selection-menu：复制/划线/记录想法/问一下）。
 * 有选区时在选区上方弹出，选区消失即收起；按钮 pointerdown
 * preventDefault 保住选区。返回卸载函数。
 */
export function attachSelectionMenu(
  root: HTMLElement,
  actions: SelectionMenuActions,
): () => void {
  const menu = el('div', 'selection-menu');
  menu.hidden = true;
  const item = (label: string, fn: () => void) => {
    const b = el('button', 'selection-item', label) as HTMLButtonElement;
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.onclick = () => { menu.hidden = true; fn(); };
    menu.append(b);
  };
  item('复制', () => {
    const text = window.getSelection()?.toString() ?? '';
    if (text) void navigator.clipboard?.writeText(text).catch(() => undefined);
    window.getSelection()?.removeAllRanges();
  });
  item('划线', actions.highlight);
  item('记录想法', actions.thought);
  item('问一下', actions.ask);
  root.append(menu);

  let raf = 0;
  const place = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { menu.hidden = true; return; }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect.width && !rect.height) { menu.hidden = true; return; }
    menu.hidden = false;
    const mw = menu.offsetWidth;
    const left = Math.min(
      Math.max(8, rect.left + rect.width / 2 - mw / 2),
      window.innerWidth - mw - 8,
    );
    const top = rect.top > 64 ? rect.top - 52 : rect.bottom + 10;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };
  const onChange = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(place);
  };
  document.addEventListener('selectionchange', onChange);
  return () => {
    document.removeEventListener('selectionchange', onChange);
    menu.remove();
  };
}
