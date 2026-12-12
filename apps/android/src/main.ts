import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './style.css';
import { installAndroidDesktopApi } from './platform/android-desktop-api';
import {
  uid, listBooks, getBook, putBook, deleteBook,
  getStrokes, putStroke, deleteStroke,
  getHighlights, putHighlight,
  type BookRecord, type InkStroke, type Highlight, type InkPoint,
} from './db';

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
  header.append(el('div', 'title', 'Yomitomo 书库'));
  const importBtn = el('button', 'btn primary', '导入 PDF') as HTMLButtonElement;
  importBtn.onclick = () => fileInput.click();
  header.append(importBtn);
  app.append(header);

  const list = el('main', 'library');
  app.append(list);
  const books = await listBooks();
  if (!books.length) {
    list.append(el('p', 'empty', '还没有书。点右上角「导入 PDF」，从平板文件里选一本开始读。'));
    return;
  }
  for (const b of books) {
    const card = el('div', 'book-card');
    const info = el('div', 'book-info');
    info.append(el('div', 'book-title', b.title));
    info.append(el('div', 'book-meta', `${b.pageCount} 页 · 读到第 ${b.lastPage} 页 · ${(b.size / 1024 / 1024).toFixed(1)} MB`));
    const open = el('button', 'btn primary', '打开') as HTMLButtonElement;
    open.onclick = () => void openBook(b.id);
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

fileInput.onchange = async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (!file) return;
  let book: BookRecord;
  try {
    book = await desktopApi.article.pdf.importFile(file);
  } catch (err) {
    alert(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  // The book is already in the library at this point; a reader/render
  // failure must not be reported as an import failure.
  try {
    await openBook(book.id);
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
}

let R: ReaderState | null = null;

let bookObjectUrl: string | null = null;

async function openBook(id: string) {
  const book = await getBook(id);
  if (!book) return;
  if (R) { void R.doc.destroy(); R = null; }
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
  };
  renderReaderShell();
  await loadPage();
}

function renderReaderShell() {
  app.innerHTML = '';
  const header = el('header', 'bar reader-bar');
  const back = el('button', 'btn', '← 书库') as HTMLButtonElement;
  back.onclick = () => {
    if (R) void R.doc.destroy();
    R = null;
    if (bookObjectUrl) { URL.revokeObjectURL(bookObjectUrl); bookObjectUrl = null; }
    void showLibrary();
  };
  const title = el('div', 'title grow', R!.book.title);
  const prev = el('button', 'btn', '上一页') as HTMLButtonElement;
  prev.onclick = () => void gotoPage(R!.page - 1);
  const pageLabel = el('span', 'page-label');
  pageLabel.id = 'page-label';
  const next = el('button', 'btn', '下一页') as HTMLButtonElement;
  next.onclick = () => void gotoPage(R!.page + 1);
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
  tools.append(widthSel, eraserBtn, undoBtn, inkToggle, hlBtn,
    el('span', 'hint', '手写笔书写 · 手指翻页/滚动 · 关手写后可长按选字'));
  app.append(tools);

  const scroller = el('main', 'scroller');
  scroller.id = 'scroller';
  const wrap = el('div', 'page-wrap');
  wrap.id = 'page-wrap';
  scroller.append(wrap);
  app.append(scroller);

  // Finger drag scrolls the page; horizontal swipe turns pages at fit-width.
  // The ink canvas covers the whole page with touch-action:none (so the pen
  // never scrolls while writing), which also disables native touch scrolling
  // — hence scrolling is driven manually here for touch pointers. The pen is
  // ignored here and only writes. When ink is off, the ink layer lets touches
  // through and the browser scrolls natively, so manual drag stays out.
  interface TouchDrag {
    id: number; startX: number; startY: number;
    startLeft: number; startTop: number;
    lastY: number; lastTime: number; vy: number;
  }
  let drag: TouchDrag | null = null;
  let inertiaRaf = 0;
  const stopInertia = () => { if (inertiaRaf) cancelAnimationFrame(inertiaRaf); inertiaRaf = 0; };
  scroller.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || !R!.inkEnabled) return;
    stopInertia();
    drag = {
      id: e.pointerId, startX: e.clientX, startY: e.clientY,
      startLeft: scroller.scrollLeft, startTop: scroller.scrollTop,
      lastY: e.clientY, lastTime: e.timeStamp, vy: 0,
    };
    try { scroller.setPointerCapture(e.pointerId); } catch { /* not critical */ }
  });
  scroller.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'touch' || !drag || e.pointerId !== drag.id) return;
    scroller.scrollLeft = drag.startLeft - (e.clientX - drag.startX);
    scroller.scrollTop = drag.startTop - (e.clientY - drag.startY);
    const dt = e.timeStamp - drag.lastTime;
    if (dt > 0) drag.vy = (e.clientY - drag.lastY) / dt; // px per ms
    drag.lastY = e.clientY;
    drag.lastTime = e.timeStamp;
  });
  const endDrag = (e: PointerEvent, cancelled: boolean) => {
    if (e.pointerType !== 'touch' || !drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const vy = drag.vy;
    drag = null;
    if (cancelled) return;
    if (Math.abs(dx) > 90 && Math.abs(dx) > Math.abs(dy) * 1.5 && R!.zoom <= 1.01) {
      void gotoPage(R!.page + (dx < 0 ? 1 : -1));
      return;
    }
    // Momentum: keep scrolling briefly after a flick.
    let velocity = -vy * 16; // px per frame at 60fps
    if (Math.abs(velocity) < 2) return;
    const step = () => {
      scroller.scrollTop += velocity;
      velocity *= 0.94;
      inertiaRaf = Math.abs(velocity) >= 0.5 ? requestAnimationFrame(step) : 0;
    };
    inertiaRaf = requestAnimationFrame(step);
  };
  scroller.addEventListener('pointerup', (e) => endDrag(e, false));
  scroller.addEventListener('pointercancel', (e) => endDrag(e, true));
}

async function gotoPage(page: number) {
  if (!R) return;
  const target = Math.min(Math.max(1, page), R.doc.numPages);
  if (target === R.page) return;
  R.page = target;
  R.book.lastPage = target;
  R.book.updatedAt = Date.now();
  await putBook(R.book);
  await loadPage();
  document.getElementById('scroller')?.scrollTo(0, 0);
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
void showLibrary();
