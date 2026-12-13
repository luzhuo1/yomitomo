import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './style.css';
import { installAndroidDesktopApi } from './platform/android-desktop-api';
import {
  uid, listBooks, getBook, putBook, deleteBook,
  getStrokes, putStroke, deleteStroke,
  getHighlights, getBookHighlights, putHighlight, deleteHighlight,
  type BookRecord, type InkStroke, type Highlight, type InkPoint,
} from './db';
import { parseEpub } from './epub';
import { importArticleUrl } from './article';
import {
  openTextBook, showSettings, showStats, showDistillations, showWeReadBook,
  renderDiscussion, trackReading,
} from './features';
import { startBridge } from './bridge';
import { attachPagingKeys, scrollScreen } from './paging';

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

// ---------------------------------------------------------------- library
async function showLibrary() {
  app.innerHTML = '';
  const header = el('header', 'bar');
  header.append(el('div', 'title grow', 'Yomitomo 书库'));
  const importBtn = el('button', 'btn primary', '导入书籍') as HTMLButtonElement;
  importBtn.onclick = () => fileInput.click();
  const urlBtn = el('button', 'btn', '导入网页') as HTMLButtonElement;
  urlBtn.onclick = () => void importUrlFlow();
  const distillBtn = el('button', 'btn', '蒸馏') as HTMLButtonElement;
  distillBtn.onclick = () => void showDistillations(app, () => void showLibrary());
  const statsBtn = el('button', 'btn', '统计') as HTMLButtonElement;
  statsBtn.onclick = () => void showStats(app, () => void showLibrary());
  const settingsBtn = el('button', 'btn', '设置') as HTMLButtonElement;
  settingsBtn.onclick = () => void showSettings(app, () => void showLibrary());
  header.append(importBtn, urlBtn, distillBtn, statsBtn, settingsBtn);
  app.append(header);

  const list = el('main', 'library');
  app.append(list);
  const books = await listBooks();
  if (!books.length) {
    list.append(el('p', 'empty', '还没有书。点「导入书籍」选 PDF/EPUB，或「导入网页」粘贴文章链接。'));
    return;
  }
  for (const b of books) {
    const card = el('div', 'book-card');
    const info = el('div', 'book-info');
    info.append(el('div', 'book-title', b.title));
    const unit = b.format === 'pdf' ? '页' : b.format === 'epub' ? '章' : '';
    const progress = b.format === 'article' ? '网页文章'
      : b.format === 'weread'
        ? `进度 ${Math.round(b.weread?.readingProgress ?? 0)}% · 划线 ${b.weread?.noteCount ?? 0} 条`
        : `${b.pageCount} ${unit} · 读到第 ${b.lastPage} ${unit}`;
    const formatLabel = b.format === 'weread' ? '微信读书' : b.format.toUpperCase();
    const sizeLabel = b.format === 'weread' ? '' : ` · ${(b.size / 1024 / 1024).toFixed(1)} MB`;
    info.append(el('div', 'book-meta',
      `${formatLabel}${b.author ? ` · ${b.author}` : ''} · ${progress}${sizeLabel}`));
    const open = el('button', 'btn primary', '打开') as HTMLButtonElement;
    open.onclick = () => void openAnyBook(b.id, b.format);
    const del = el('button', 'btn danger', '删除') as HTMLButtonElement;
    del.onclick = async () => {
      if (confirm(`删除《${b.title}》及其全部批注？`)) {
        await deleteBook(b.id);
        void showLibrary();
      }
    };
    card.append(info, open, del);
    list.append(card);
  }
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
  const header = el('header', 'bar reader-bar');
  const back = el('button', 'btn', '← 书库') as HTMLButtonElement;
  back.onclick = () => {
    if (R) { R.tracker.stop(); R.detachPaging?.(); void R.doc.destroy(); }
    R = null;
    if (bookObjectUrl) { URL.revokeObjectURL(bookObjectUrl); bookObjectUrl = null; }
    void showLibrary();
  };
  const title = el('div', 'title grow', R!.book.title);
  const prev = el('button', 'btn', '上一屏') as HTMLButtonElement;
  prev.onclick = () => void screenTurn(-1);
  const pageLabel = el('span', 'page-label');
  pageLabel.id = 'page-label';
  const next = el('button', 'btn', '下一屏') as HTMLButtonElement;
  next.onclick = () => void screenTurn(1);
  const zoomOut = el('button', 'btn', '－') as HTMLButtonElement;
  zoomOut.onclick = () => { R!.zoom = Math.max(0.5, R!.zoom - 0.2); void loadPage(); };
  const zoomIn = el('button', 'btn', '＋') as HTMLButtonElement;
  zoomIn.onclick = () => { R!.zoom = Math.min(3, R!.zoom + 0.2); void loadPage(); };
  header.append(back, title, prev, pageLabel, next, zoomOut, zoomIn);
  app.append(header);

  // ink toolbar
  const tools = el('div', 'ink-bar');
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
  const hlBtn = el('button', 'btn', '划线选中文字') as HTMLButtonElement;
  hlBtn.onclick = () => void saveSelectionHighlight();
  const askBtn = el('button', 'btn', '问 AI') as HTMLButtonElement;
  askBtn.onclick = () => void askSelection();
  const notesBtn = el('button', 'btn', '批注') as HTMLButtonElement;
  notesBtn.onclick = () => void showPdfNotes();
  tools.append(widthSel, eraserBtn, undoBtn, inkToggle, hlBtn, askBtn, notesBtn,
    el('span', 'hint', '点下半屏下一屏 · 点上半屏上一屏 · 手写笔书写/侧键翻屏 · 关手写后可长按选字'));
  app.append(tools);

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

/** 整屏翻页：先在当前页内滚一屏（留重叠行），到页底/页顶再跨页。 */
async function screenTurn(dir: 1 | -1) {
  if (!R) return;
  const scroller = document.getElementById('scroller');
  if (!scroller) return;
  if (scrollScreen(scroller, dir)) {
    R.tracker.pageTurned();
    return;
  }
  await gotoPage(R.page + dir, dir > 0 ? 'top' : 'bottom');
}

async function gotoPage(page: number, land: 'top' | 'bottom' = 'top') {
  if (!R) return;
  const target = Math.min(Math.max(1, page), R.doc.numPages);
  if (target === R.page) return;
  R.page = target;
  R.tracker.pageTurned();
  R.book.lastPage = target;
  R.book.lastScroll = land === 'bottom' ? 1 : 0;
  R.book.updatedAt = Date.now();
  await putBook(R.book);
  await loadPage();
  const scroller = document.getElementById('scroller');
  if (scroller) {
    scroller.scrollTop = land === 'bottom'
      ? scroller.scrollHeight - scroller.clientHeight : 0;
  }
}

async function loadPage() {
  if (!R) return;
  const wrap = document.getElementById('page-wrap')!;
  const label = document.getElementById('page-label');
  if (label) label.textContent = `${R.page} / ${R.doc.numPages}`;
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

async function saveSelectionHighlight() {
  if (!R) return;
  const sel = window.getSelection();
  const wrap = document.getElementById('page-wrap');
  if (!sel || sel.isCollapsed || !wrap) {
    alert('先关掉「手写」，长按选中文字，再点划线。');
    return;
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
  if (!rects.length) return;
  const highlight: Highlight = {
    id: uid(), bookId: R.book.id, page: R.page,
    text: sel.toString(), color: 'rgba(250,204,21,0.45)',
    rects, createdAt: Date.now(),
  };
  await putHighlight(highlight);
  R.highlights.push(highlight);
  sel.removeAllRanges();
  drawHighlights();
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

async function showPdfNotes() {
  if (!R) return;
  const body = openSidePanel('全部批注');
  const highlights = await getBookHighlights(R.book.id);
  if (!highlights.length) {
    body.append(el('p', 'empty', '还没有划线。关「手写」长按选字后点「划线选中文字」。'));
    return;
  }
  for (const h of highlights) {
    const item = el('div', 'note-item');
    item.append(el('div', 'note-quote', h.text));
    if (h.thought) item.append(el('div', 'note-thought', h.thought));
    item.append(el('div', 'book-meta', `第 ${h.page} 页 · ${new Date(h.createdAt).toLocaleString()}`));
    item.onclick = async () => {
      if (h.page !== R!.page) await gotoPage(h.page);
      const panelBody = openSidePanel('批注');
      await renderDiscussion(panelBody, {
        book: R!.book, highlight: h, quote: h.text,
        context: () => pageText(h.page),
      });
      const del = el('button', 'btn danger', '删除这条划线') as HTMLButtonElement;
      del.onclick = async () => {
        if (!confirm('删除这条划线及其讨论？')) return;
        await deleteHighlight(h.id);
        R!.highlights = R!.highlights.filter((x) => x.id !== h.id);
        drawHighlights();
        app.querySelector('.panel')?.remove();
      };
      panelBody.append(del);
    };
    body.append(item);
  }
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
