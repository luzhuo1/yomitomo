import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './style.css';
import { installAndroidDesktopApi } from './platform/android-desktop-api';
import {
  uid, listBooks, getBook, putBook, deleteBook,
  getStrokes, putStroke, deleteStroke,
  getHighlights, getBookHighlights, getAllHighlights, putHighlight, deleteHighlight,
  listDistillations,
  type BookRecord, type InkStroke, type Highlight, type InkPoint,
} from './db';
import { parseEpub } from './epub';
import { importArticleUrl } from './article';
import {
  openTextBook, showSettings, showStats, showMemory, showAgents, showWeReadBook,
  renderDiscussion, trackReading,
} from './features';
import {
  pageWithSidebar, readerHeader, floatingToolbar, toolBtn, toolSep,
  attachSelectionMenu, type NavHandlers,
} from './shell';
import { startBridge } from './bridge';
import { attachPagingKeys, scrollScreen, planScreenTurn } from './paging';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// Install the Android DesktopApi adapter under the same global the original
// desktop renderer expects (window.yomitomoDesktop). Tonight's shell UI
// consumes the same adapter, so swapping in the original renderer later
// does not change the platform layer.
const desktopApi = installAndroidDesktopApi() as unknown as {
  article: { pdf: { importFile: (f: File) => Promise<BookRecord> } };
};

const app = document.getElementById('app')!;
const fileInput = document.getElementById('file-input') as HTMLInputElement;

const el = (tag: string, cls?: string, text?: string) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const nav: NavHandlers = {
  library: () => void showLibrary(),
  memory: () => void showMemory(app, nav),
  agents: () => void showAgents(app, nav),
  stats: () => void showStats(app, nav),
  settings: () => void showSettings(app, nav),
};

// ---------------------------------------------------------------- library
// 原版阅读库：顶栏一行（左搜索、右「+」添加菜单），下方「继续阅读」
// 横条 + 书架网格卡（封面+进度线、作者、标题、来源徽章、批注/沉淀
// 计数，点卡片打开，「…」菜单删除），底栏共 N 项。
async function showLibrary() {
  const content = pageWithSidebar(app, 'library', nav);
  const toolbar = el('div', 'library-toolbar');
  const search = document.createElement('input');
  search.className = 'library-search';
  search.type = 'search';
  search.placeholder = '搜索文章与合集…';
  const addWrap = el('div', 'add-wrap');
  const addBtn = el('button', 'btn primary add-btn', '＋') as HTMLButtonElement;
  addBtn.title = '添加';
  const addMenu = el('div', 'add-menu');
  addMenu.hidden = true;
  const addItem = (label: string, fn: () => void) => {
    const b = el('button', 'add-item', label) as HTMLButtonElement;
    b.onclick = () => { addMenu.hidden = true; fn(); };
    addMenu.append(b);
  };
  addItem('添加网页文章', () => void importUrlFlow());
  addItem('电子书文件（EPUB）', () => fileInput.click());
  addItem('PDF 文档', () => fileInput.click());
  addItem('同步微信读书', () => nav.settings());
  addBtn.onclick = () => { addMenu.hidden = !addMenu.hidden; };
  addWrap.append(addBtn, addMenu);
  toolbar.append(search, addWrap);
  content.append(toolbar);

  const list = el('main', 'library');
  content.append(list);
  const [books, highlights, distillations] = await Promise.all([
    listBooks(), getAllHighlights(), listDistillations(),
  ]);
  const hlCount = (id: string) => highlights.filter((h) => h.bookId === id).length;
  const distCount = (id: string) =>
    distillations.filter((d) => d.sourceBookId === id).length;
  const progressOf = (b: (typeof books)[number]) => b.format === 'weread'
    ? (b.weread?.readingProgress ?? 0) / 100
    : b.pageCount > 0 ? Math.min(1, b.lastPage / b.pageCount) : 0;

  const draw = (query: string) => {
    list.innerHTML = '';
    const q = query.trim().toLowerCase();
    const shown = books.filter((b) => !q
      || b.title.toLowerCase().includes(q)
      || (b.author ?? '').toLowerCase().includes(q));
    if (!books.length) {
      list.append(el('p', 'empty',
        '还没有书。点右上角「＋」导入 PDF/EPUB、添加网页文章，或同步微信读书。'));
      return;
    }
    if (!q) {
      const recent = [...books].sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (recent && progressOf(recent) > 0 && progressOf(recent) < 1) {
        const cont = el('button', 'continue-card') as HTMLButtonElement;
        cont.append(
          el('span', 'continue-label', '继续阅读'),
          el('span', 'continue-title', recent.title),
          el('span', 'continue-meta',
            `${recent.format === 'epub' ? `第 ${recent.lastPage} 章` : `第 ${recent.lastPage} 页`} · ${Math.round(progressOf(recent) * 100)}%`),
        );
        cont.onclick = () => void openAnyBook(recent.id, recent.format);
        list.append(cont);
      }
    }
    if (!shown.length) {
      list.append(el('p', 'empty', '没有匹配的书。'));
      return;
    }
    const grid = el('div', 'book-grid');
    for (const b of shown) {
      const card = el('article', 'shelf-item');
      const cover = el('div', 'shelf-cover');
      cover.append(el('span', 'shelf-cover-title', b.title));
      const prog = el('span', 'cover-progress');
      const fill = el('span', 'cover-progress-fill');
      fill.style.width = `${Math.round(progressOf(b) * 100)}%`;
      prog.append(fill);
      cover.append(prog);
      const copy = el('div', 'shelf-copy');
      copy.append(el('div', 'shelf-author', b.author || ' '));
      copy.append(el('div', 'shelf-title', b.title));
      const meta = el('div', 'shelf-meta');
      const sourceLabel = b.format === 'weread' ? '微信读书'
        : b.format === 'article' ? '网页'
          : b.format === 'epub' ? '电子书' : 'PDF';
      meta.append(
        el('span', 'source-badge', sourceLabel),
        el('span', 'shelf-counts',
          `✎ ${hlCount(b.id)} · 沉淀 ${distCount(b.id)}`),
      );
      copy.append(meta);
      const more = el('button', 'shelf-more', '…') as HTMLButtonElement;
      more.title = '更多操作';
      more.onclick = async (e) => {
        e.stopPropagation();
        if (confirm(`删除《${b.title}》及其全部批注？`)) {
          await deleteBook(b.id);
          void showLibrary();
        }
      };
      card.append(cover, copy, more);
      card.onclick = () => void openAnyBook(b.id, b.format);
      grid.append(card);
    }
    list.append(grid, el('div', 'library-footer', `共 ${shown.length} 项`));
  };
  search.oninput = () => draw(search.value);
  draw('');
}

async function openAnyBook(id: string, format: BookRecord['format']) {
  try {
    if (format === 'pdf') await openBook(id);
    else if (format === 'weread') await showWeReadBook(app, id, () => void showLibrary());
    else await openTextBook(app, id, () => void showLibrary());
  } catch (err) {
    alert(`打开失败：${err instanceof Error ? err.message : String(err)}`);
    void showLibrary();
  }
}

async function importUrlFlow() {
  const url = prompt('粘贴文章链接：');
  if (!url?.trim()) return;
  try {
    const article = await importArticleUrl(url);
    const book: BookRecord = {
      id: uid(), title: article.title, author: article.author, format: 'article',
      size: new Blob([article.contentHtml]).size, pageCount: 1, lastPage: 1,
      sourceUrl: article.sourceUrl, addedAt: Date.now(), updatedAt: Date.now(),
      data: new ArrayBuffer(0), contentHtml: article.contentHtml,
    };
    await putBook(book);
    await openAnyBook(book.id, 'article');
  } catch (err) {
    alert(`导入网页失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

fileInput.onchange = async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (!file) return;
  let book: BookRecord;
  try {
    if (/\.epub$/i.test(file.name)) {
      const data = await file.arrayBuffer();
      const epub = await parseEpub(data); // validate + metadata/chapter count
      book = {
        id: uid(), title: epub.title, author: epub.author, format: 'epub',
        size: file.size, pageCount: epub.chapters.length, lastPage: 1,
        addedAt: Date.now(), updatedAt: Date.now(), data,
      };
      epub.dispose();
      await putBook(book);
    } else {
      book = await desktopApi.article.pdf.importFile(file);
    }
  } catch (err) {
    alert(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  // The book is already in the library at this point; a reader/render
  // failure must not be reported as an import failure.
  try {
    await openAnyBook(book.id, book.format);
  } catch (err) {
    alert(`已导入书库，但打开失败：${err instanceof Error ? err.message : String(err)}`);
    void showLibrary();
  }
};

// ---------------------------------------------------------------- reader
interface ReaderState {
  book: BookRecord;
  doc: pdfjs.PDFDocumentProxy;
  page: number;
  zoom: number; // multiplier on fit-width
  strokes: InkStroke[];
  highlights: Highlight[];
  color: string;
  width: number;
  eraser: boolean;
  inkEnabled: boolean;
  tracker: ReturnType<typeof trackReading>;
  detachPaging?: () => void;
  detachSelection?: () => void;
  updateProgress?: () => void;
  refreshRail?: () => Promise<void>;
}

let R: ReaderState | null = null;

let bookObjectUrl: string | null = null;

async function openBook(id: string) {
  const book = await getBook(id);
  if (!book) return;
  if (R) { R.tracker.stop(); R.detachPaging?.(); void R.doc.destroy(); R = null; }
  if (bookObjectUrl) URL.revokeObjectURL(bookObjectUrl);
  // Blob URL + range requests: pdf.js reads the 50MB file in chunks
  // instead of us slicing a second full copy of the ArrayBuffer.
  bookObjectUrl = URL.createObjectURL(new Blob([book.data], { type: 'application/pdf' }));
  const doc = await pdfjs.getDocument({
    url: bookObjectUrl,
    standardFontDataUrl: 'standard_fonts/',
    rangeChunkSize: 1024 * 1024,
  }).promise;
  R = {
    book, doc,
    page: Math.min(Math.max(1, book.lastPage), doc.numPages),
    zoom: 1,
    strokes: [], highlights: [],
    color: localStorage.getItem('ink-color') || '#1d4ed8',
    width: Number(localStorage.getItem('ink-width') || 2.5),
    eraser: false,
    inkEnabled: true,
    tracker: trackReading(book.id),
  };
  renderReaderShell();
  await loadPage();
  const scroller = document.getElementById('scroller');
  if (scroller && book.lastScroll) {
    scroller.scrollTop = book.lastScroll
      * Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  }
}

function renderReaderShell() {
  app.innerHTML = '';
  app.classList.remove('has-sidebar');
  const closeReader = () => {
    if (R) {
      R.tracker.stop(); R.detachPaging?.(); R.detachSelection?.();
      void R.doc.destroy();
    }
    R = null;
    if (bookObjectUrl) { URL.revokeObjectURL(bookObjectUrl); bookObjectUrl = null; }
    void showLibrary();
  };
  // 原版阅读器：顶栏 ← 阅读库 + 居中书名/作者 + 底部进度条；
  // 顶栏下方居中悬浮胶囊工具栏：批注导航 | 页码 | 缩放 | 手写。
  const { header, updateProgress } = readerHeader({
    title: R!.book.title,
    meta: R!.book.author || undefined,
    onBack: closeReader,
    progress: () => (R ? R.page / Math.max(1, R.doc.numPages) : 0),
  });
  R!.updateProgress = updateProgress;
  app.append(header);

  const bar = floatingToolbar();
  const notesBtn = toolBtn('✎ 批注', '批注卡轨', () => {
    document.getElementById('annotation-rail')?.classList.toggle('is-open');
    void R?.refreshRail?.();
  });
  const prev = toolBtn('↑', '上一屏', () => void screenTurn(-1));
  const pageLabel = el('span', 'tool-value');
  pageLabel.id = 'page-label';
  const next = toolBtn('↓', '下一屏', () => void screenTurn(1));
  const zoomOut = toolBtn('－', '缩小', () => {
    R!.zoom = Math.max(0.5, R!.zoom - 0.2); void loadPage();
  });
  const zoomIn = toolBtn('＋', '放大', () => {
    R!.zoom = Math.min(3, R!.zoom + 0.2); void loadPage();
  });
  const inkBtn = toolBtn('🖊 手写', '手写工具', () => {
    inkBar.hidden = !inkBar.hidden;
    inkBtn.classList.toggle('is-active', !inkBar.hidden);
  });
  bar.append(notesBtn, toolSep(), prev, pageLabel, next, toolSep(), zoomOut, zoomIn, toolSep(), inkBtn);
  app.append(bar);

  // 手写工具行（安卓增补，原版无）：点浮动栏「手写」展开。
  const inkBar = el('div', 'ink-bar');
  inkBar.hidden = true;
  const tools = inkBar;
  const colors = ['#1d4ed8', '#dc2626', '#111827', '#059669', '#d97706'];
  for (const c of colors) {
    const sw = el('button', 'swatch') as HTMLButtonElement;
    sw.style.background = c;
    sw.title = c;
    if (c === R!.color) sw.classList.add('active');
    sw.onclick = () => {
      R!.color = c; R!.eraser = false;
      localStorage.setItem('ink-color', c);
      tools.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
      sw.classList.add('active');
      eraserBtn.classList.remove('active');
    };
    tools.append(sw);
  }
  const widthSel = document.createElement('select');
  widthSel.className = 'width-sel';
  for (const w of [1.5, 2.5, 4, 6]) {
    const o = document.createElement('option');
    o.value = String(w); o.textContent = `粗细 ${w}`;
    if (w === R!.width) o.selected = true;
    widthSel.append(o);
  }
  widthSel.onchange = () => { R!.width = Number(widthSel.value); localStorage.setItem('ink-width', widthSel.value); };
  const eraserBtn = el('button', 'btn', '橡皮') as HTMLButtonElement;
  eraserBtn.onclick = () => { R!.eraser = !R!.eraser; eraserBtn.classList.toggle('active', R!.eraser); };
  const undoBtn = el('button', 'btn', '撤销') as HTMLButtonElement;
  undoBtn.onclick = async () => {
    const last = R!.strokes[R!.strokes.length - 1];
    if (!last) return;
    R!.strokes.pop();
    await deleteStroke(last.id);
    drawInk();
  };
  const inkToggle = el('button', 'btn active', '手写开') as HTMLButtonElement;
  inkToggle.onclick = () => {
    R!.inkEnabled = !R!.inkEnabled;
    inkToggle.textContent = R!.inkEnabled ? '手写开' : '手写关';
    inkToggle.classList.toggle('active', R!.inkEnabled);
    const ink = document.getElementById('ink-canvas') as HTMLCanvasElement | null;
    if (ink) ink.style.pointerEvents = R!.inkEnabled ? 'auto' : 'none';
  };
  tools.append(widthSel, eraserBtn, undoBtn, inkToggle,
    el('span', 'hint', '关手写后可长按选字，选字后浮动菜单划线/记录想法/问一下'));
  app.append(inkBar);

  // 批注卡轨（原版：卡片排在正文侧，点卡进讨论）。
  const rail = el('aside', 'annotation-rail');
  rail.id = 'annotation-rail';
  app.append(rail);
  R!.refreshRail = async () => {
    if (!R) return;
    rail.innerHTML = '';
    rail.append(el('div', 'rail-title', '批注'));
    const highlights = await getBookHighlights(R.book.id);
    if (!highlights.length) {
      rail.append(el('p', 'empty', '还没有划线。长按选字后在浮动菜单点「划线」。'));
      return;
    }
    highlights.forEach((h, i) => {
      const card = el('div', 'rail-card');
      card.append(
        el('div', 'rail-card-head', `${i + 1} · 第 ${h.page} 页`),
        el('div', 'note-quote', h.thought || h.text),
      );
      if (h.thought) card.append(el('div', 'rail-card-quote', h.text));
      card.append(el('div', 'rail-card-foot', '进入讨论区 →'));
      card.onclick = () => void openHighlightDiscussion(h);
      rail.append(card);
    });
  };
  void R!.refreshRail();

  // 选字浮动菜单（原版流程，替代旧工具栏按钮）。
  R!.detachSelection = attachSelectionMenu(app, {
    highlight: () => void saveSelectionHighlight(),
    thought: () => void thoughtSelection(),
    ask: () => void askSelection(),
  });

  const scroller = el('main', 'scroller');
  scroller.id = 'scroller';
  const wrap = el('div', 'page-wrap');
  wrap.id = 'page-wrap';
  scroller.append(wrap);
  app.append(scroller);
  let scrollSaveTimer = 0;
  scroller.addEventListener('scroll', () => {
    window.clearTimeout(scrollSaveTimer);
    scrollSaveTimer = window.setTimeout(() => {
      if (!R) return;
      const max = scroller.scrollHeight - scroller.clientHeight;
      R.book.lastScroll = max > 0 ? scroller.scrollTop / max : 0;
      R.book.lastPage = R.page;
      R.book.updatedAt = Date.now();
      void putBook(R.book);
    }, 600);
  });

  // 点按翻屏（用户明确要求：点一下翻一屏，不是滑动）：手指点下半屏
  // 下一屏、上半屏上一屏；手指滑动不翻页、不滚屏，避免误触。只有缩放
  // 放大（zoom>1）时手指拖动才平移页面看局部。手写笔只书写（侧键翻屏
  // 走 paging.ts），不参与点按。
  R!.detachPaging = attachPagingKeys({
    next: () => void screenTurn(1),
    prev: () => void screenTurn(-1),
    enabled: () => !!R && !app.querySelector('.panel'),
  });
  interface TouchDrag {
    id: number; startX: number; startY: number; startTime: number;
    startLeft: number; startTop: number; moved: boolean;
  }
  let drag: TouchDrag | null = null;
  scroller.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    drag = {
      id: e.pointerId, startX: e.clientX, startY: e.clientY, startTime: e.timeStamp,
      startLeft: scroller.scrollLeft, startTop: scroller.scrollTop, moved: false,
    };
    try { scroller.setPointerCapture(e.pointerId); } catch { /* not critical */ }
  });
  scroller.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'touch' || !drag || e.pointerId !== drag.id) return;
    if (Math.abs(e.clientX - drag.startX) > 12 || Math.abs(e.clientY - drag.startY) > 12) {
      drag.moved = true;
    }
    // 仅放大时拖动平移；适配宽度时滑动什么都不做（不翻页不滚屏）。
    if (drag.moved && R!.zoom > 1.01) {
      scroller.scrollLeft = drag.startLeft - (e.clientX - drag.startX);
      scroller.scrollTop = drag.startTop - (e.clientY - drag.startY);
    }
  });
  const endDrag = (e: PointerEvent, cancelled: boolean) => {
    if (e.pointerType !== 'touch' || !drag || e.pointerId !== drag.id) return;
    const wasTap = !drag.moved && e.timeStamp - drag.startTime < 400;
    drag = null;
    if (cancelled || !wasTap || app.querySelector('.panel')) return;
    if (!(window.getSelection()?.isCollapsed ?? true)) return;
    const rect = scroller.getBoundingClientRect();
    void screenTurn(e.clientY - rect.top < rect.height / 2 ? -1 : 1);
  };
  scroller.addEventListener('pointerup', (e) => endDrag(e, false));
  scroller.addEventListener('pointercancel', (e) => endDrag(e, true));
}

let turning = false;

/**
 * 整屏翻页，下一屏可跨页：当前页剩余不足一屏时一次点按直接跨到下一页
 * 并在新页继续滚完这一屏（carry），不在页边界停住、不用多点一次；
 * 上一屏同理。跨页后按实际落点保存进度（页码 + 页内滚动比例）。
 */
async function screenTurn(dir: 1 | -1) {
  if (!R || turning) return;
  const scroller = document.getElementById('scroller');
  if (!scroller) return;
  const plan = planScreenTurn(scroller, dir);
  if (plan.kind === 'scroll') {
    scrollScreen(scroller, dir);
    R.tracker.pageTurned();
    return;
  }
  const target = R.page + dir;
  if (target < 1 || target > R.doc.numPages) {
    // 已是首/末页：滚到顶/底即可。
    scrollScreen(scroller, dir);
    return;
  }
  turning = true;
  try {
    await gotoPage(target, dir > 0 ? 'top' : 'bottom', plan.carry);
  } finally {
    turning = false;
  }
}

async function gotoPage(page: number, land: 'top' | 'bottom' = 'top', carry = 0) {
  if (!R) return;
  const target = Math.min(Math.max(1, page), R.doc.numPages);
  if (target === R.page) return;
  R.page = target;
  R.tracker.pageTurned();
  await loadPage();
  const scroller = document.getElementById('scroller');
  if (scroller) {
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    // 从新页顶/底出发平滑滚完 carry，视觉上与页内滚屏连续；
    // carry 超过新页可滚距离（短页）时钳制到底/顶，不跳过内容。
    const start = land === 'bottom' ? max : 0;
    const end = land === 'bottom'
      ? Math.max(0, max - carry) : Math.min(max, carry);
    scroller.scrollTop = start;
    if (end !== start) scroller.scrollTo({ top: end, behavior: 'smooth' });
    R.book.lastPage = target;
    R.book.lastScroll = max > 0 ? end / max : 0;
  } else {
    R.book.lastPage = target;
    R.book.lastScroll = land === 'bottom' ? 1 : 0;
  }
  R.book.updatedAt = Date.now();
  await putBook(R.book);
}

async function loadPage() {
  if (!R) return;
  const wrap = document.getElementById('page-wrap')!;
  const label = document.getElementById('page-label');
  if (label) label.textContent = `${R.page} / ${R.doc.numPages}`;
  R.updateProgress?.();
  R.strokes = await getStrokes(R.book.id, R.page);
  R.highlights = await getHighlights(R.book.id, R.page);

  const page = await R.doc.getPage(R.page);
  const scroller = document.getElementById('scroller')!;
  const availW = Math.min(scroller.clientWidth - 24, 1400);
  const base = page.getViewport({ scale: 1 });
  const cssScale = (availW / base.width) * R.zoom;
  const viewport = page.getViewport({ scale: cssScale });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  wrap.innerHTML = '';
  wrap.style.width = `${viewport.width}px`;
  wrap.style.height = `${viewport.height}px`;

  const canvas = document.createElement('canvas');
  canvas.className = 'pdf-canvas';
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  canvas.style.width = `${viewport.width}px`;
  canvas.style.height = `${viewport.height}px`;
  wrap.append(canvas);
  // pdfjs-dist 4.x render() takes canvasContext (the { canvas } form is
  // pdf.js v5). Passing { canvas } made pdf.js read .canvas off an
  // undefined canvasContext and the page never painted.
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建画布上下文');
  try {
    await page.render({
      canvasContext: ctx,
      viewport: page.getViewport({ scale: cssScale * dpr }),
    }).promise;
  } catch (err) {
    // A single page failing to render should not blank the whole reader:
    // keep ink/highlight layers usable and tell the user.
    const msg = el('div', 'render-error',
      `本页渲染失败：${err instanceof Error ? err.message : String(err)}`);
    wrap.append(msg);
  }

  // text layer (for selection -> highlight)
  const textDiv = el('div', 'text-layer');
  textDiv.style.width = `${viewport.width}px`;
  textDiv.style.height = `${viewport.height}px`;
  textDiv.style.setProperty('--scale-factor', String(cssScale));
  wrap.append(textDiv);
  try {
    const textLayer = new pdfjs.TextLayer({
      textContentSource: page.streamTextContent(),
      container: textDiv,
      viewport,
    });
    await textLayer.render();
  } catch { /* scanned PDF without text: ink still works */ }

  const hlLayer = el('div', 'hl-layer');
  hlLayer.id = 'hl-layer';
  wrap.append(hlLayer);
  drawHighlights();

  const ink = document.createElement('canvas');
  ink.id = 'ink-canvas';
  ink.className = 'ink-canvas';
  ink.width = Math.floor(viewport.width * dpr);
  ink.height = Math.floor(viewport.height * dpr);
  ink.style.width = `${viewport.width}px`;
  ink.style.height = `${viewport.height}px`;
  ink.style.pointerEvents = R.inkEnabled ? 'auto' : 'none';
  wrap.append(ink);
  attachInk(ink, viewport.width, viewport.height, dpr);
  drawInk();
}

function drawHighlights() {
  const layer = document.getElementById('hl-layer');
  if (!layer || !R) return;
  layer.innerHTML = '';
  for (const h of R.highlights) {
    for (const r of h.rects) {
      const d = el('div', 'hl-rect');
      d.style.left = `${r.x * 100}%`;
      d.style.top = `${r.y * 100}%`;
      d.style.width = `${r.w * 100}%`;
      d.style.height = `${r.h * 100}%`;
      d.style.background = h.color;
      layer.append(d);
    }
  }
}

async function saveSelectionHighlight(): Promise<Highlight | null> {
  if (!R) return null;
  const sel = window.getSelection();
  const wrap = document.getElementById('page-wrap');
  if (!sel || sel.isCollapsed || !wrap) {
    alert('先关掉「手写」，长按选中文字，再点划线。');
    return null;
  }
  const wrapRect = wrap.getBoundingClientRect();
  const rects = Array.from(sel.getRangeAt(0).getClientRects())
    .filter((r) => r.width > 2 && r.height > 2)
    .map((r) => ({
      x: (r.left - wrapRect.left) / wrapRect.width,
      y: (r.top - wrapRect.top) / wrapRect.height,
      w: r.width / wrapRect.width,
      h: r.height / wrapRect.height,
    }));
  if (!rects.length) return null;
  const highlight: Highlight = {
    id: uid(), bookId: R.book.id, page: R.page,
    text: sel.toString(), color: 'rgba(250,204,21,0.45)',
    rects, createdAt: Date.now(),
  };
  await putHighlight(highlight);
  R.highlights.push(highlight);
  sel.removeAllRanges();
  drawHighlights();
  void R.refreshRail?.();
  return highlight;
}

/** 原版「记录想法」：先落划线，再打开批注讨论写想法。 */
async function thoughtSelection() {
  const h = await saveSelectionHighlight();
  if (h) await openHighlightDiscussion(h);
}

// ------------------------------------------------------- PDF notes / AI
function openSidePanel(title: string): HTMLElement {
  app.querySelector('.panel')?.remove();
  const panel = el('aside', 'panel');
  const head = el('div', 'panel-head');
  head.append(el('div', 'title grow', title));
  const close = el('button', 'btn', '关闭') as HTMLButtonElement;
  close.onclick = () => panel.remove();
  head.append(close);
  const body = el('div', 'panel-body');
  panel.append(head, body);
  app.append(panel);
  return body;
}

async function pageText(pageNum: number): Promise<string> {
  if (!R) return '';
  try {
    const page = await R.doc.getPage(pageNum);
    const tc = await page.getTextContent();
    return tc.items.map((i) => ('str' in i ? i.str : '')).join(' ');
  } catch { return ''; }
}

async function askSelection() {
  if (!R) return;
  const quote = window.getSelection()?.toString().trim() ?? '';
  const body = openSidePanel('问 AI');
  await renderDiscussion(body, {
    book: R.book, highlight: null, quote,
    context: () => pageText(R!.page),
  });
}

/** 点批注卡进讨论区（原版卡片底部「进入讨论区」）。 */
async function openHighlightDiscussion(h: Highlight) {
  if (!R) return;
  if (h.page !== R.page) await gotoPage(h.page);
  const panelBody = openSidePanel('批注');
  await renderDiscussion(panelBody, {
    book: R.book, highlight: h, quote: h.text,
    context: () => pageText(h.page),
  });
  const del = el('button', 'btn danger', '删除这条划线') as HTMLButtonElement;
  del.onclick = async () => {
    if (!confirm('删除这条划线及其讨论？')) return;
    await deleteHighlight(h.id);
    if (R) {
      R.highlights = R.highlights.filter((x) => x.id !== h.id);
      void R.refreshRail?.();
    }
    drawHighlights();
    app.querySelector('.panel')?.remove();
  };
  panelBody.append(del);
}

// ---------------------------------------------------------------- ink
function strokePath(ctx: CanvasRenderingContext2D, s: InkStroke, w: number, h: number) {
  const pts = s.points;
  if (!pts.length) return;
  ctx.strokeStyle = s.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const base = (s.width / 1000) * w;
  if (pts.length === 1) {
    ctx.fillStyle = s.color;
    ctx.beginPath();
    ctx.arc(pts[0].x * w, pts[0].y * h, Math.max(0.6, base * (0.4 + pts[0].p)) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    ctx.lineWidth = Math.max(0.6, base * (0.35 + 0.9 * ((a.p + b.p) / 2)));
    ctx.beginPath();
    ctx.moveTo(a.x * w, a.y * h);
    ctx.lineTo(b.x * w, b.y * h);
    ctx.stroke();
  }
}

function drawInk(current?: InkStroke) {
  const ink = document.getElementById('ink-canvas') as HTMLCanvasElement | null;
  if (!ink || !R) return;
  const ctx = ink.getContext('2d')!;
  ctx.clearRect(0, 0, ink.width, ink.height);
  for (const s of R.strokes) strokePath(ctx, s, ink.width, ink.height);
  if (current) strokePath(ctx, current, ink.width, ink.height);
}

function attachInk(ink: HTMLCanvasElement, cssW: number, cssH: number, dpr: number) {
  let current: InkStroke | null = null;
  let erasing = false;

  const toPoint = (e: PointerEvent): InkPoint => {
    const r = ink.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
      // Some pens report pressure 0 while touching; fall back to 0.5.
      p: e.pressure > 0 ? e.pressure : 0.5,
      tiltX: e.tiltX, tiltY: e.tiltY,
    };
  };

  const eraseAt = async (pt: InkPoint) => {
    if (!R) return;
    const threshold = 0.02;
    const hit = R.strokes.filter((s) =>
      s.points.some((q) => Math.abs(q.x - pt.x) < threshold && Math.abs(q.y - pt.y * (cssW / cssH) * (cssH / cssW)) < threshold * (cssW / cssH)));
    for (const s of hit) {
      R.strokes = R.strokes.filter((x) => x.id !== s.id);
      await deleteStroke(s.id);
    }
    if (hit.length) drawInk();
  };

  ink.addEventListener('pointerdown', (e) => {
    // Palm rejection: only the pen writes. Touch scrolls / turns pages.
    if (e.pointerType !== 'pen' || !R) return;
    if (e.button !== 0 && e.button !== 5) return; // 侧键(button 2)翻屏，不落墨
    e.preventDefault();
    ink.setPointerCapture(e.pointerId);
    // Pen barrel/eraser button (button 5) or toolbar eraser.
    erasing = R.eraser || e.button === 5;
    if (erasing) { void eraseAt(toPoint(e)); return; }
    current = {
      id: uid(), bookId: R.book.id, page: R.page,
      color: R.color, width: R.width,
      points: [toPoint(e)], createdAt: Date.now(),
    };
    drawInk(current);
  });

  ink.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'pen' || !R) return;
    if (erasing) { void eraseAt(toPoint(e)); return; }
    if (!current) return;
    e.preventDefault();
    const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
    for (const ev of events) current.points.push(toPoint(ev));
    // Incremental draw for low latency: redraw all is fine at MVP scale,
    // but only paint the new segment.
    const ctx = ink.getContext('2d')!;
    const pts = current.points;
    const tail: InkStroke = { ...current, points: pts.slice(-events.length - 1) };
    strokePath(ctx, tail, ink.width, ink.height);
    void dpr;
  });

  const finish = async (e: PointerEvent) => {
    if (e.pointerType !== 'pen') return;
    erasing = false;
    if (!current || !R) return;
    const done = current;
    current = null;
    R.strokes.push(done);
    await putStroke(done);
    drawInk();
  };
  ink.addEventListener('pointerup', (e) => void finish(e));
  ink.addEventListener('pointercancel', (e) => void finish(e));
  // No touchmove preventDefault here: it blocked finger scrolling too.
  // The pen is kept from scrolling by touch-action:none on .ink-canvas,
  // and finger drags are turned into scrolling by the scroller handlers.
}

window.addEventListener('resize', () => { if (R) void loadPage(); });
startBridge(); // 召唤土土桥接（GitHub Issues 中转）：已配置则发出排队问题并轮询回复，未配置静默跳过
void showLibrary();
