// Shell views beyond the PDF reader: EPUB/article text reader, notes &
// discussion panel, settings (AI provider / WeRead / embedding entries),
// reading stats, distillations, backup export/import, keyword search.
// Everything here is local-first; AI calls happen only on explicit taps.

import {
  uid, listBooks, getBook, putBook,
  getBookHighlights, getAllHighlights, putHighlight, deleteHighlight,
  getComments, putComment,
  listDistillations, putDistillation, deleteDistillation,
  addReadingStat, listStats, exportBackup, importBackup,
  type BookRecord, type Highlight, type Distillation, type BackupFile,
} from './db';
import { parseEpub, markQuotes, type EpubBook } from './epub';
import {
  loadProvider, saveProvider, providerConfigured, testProvider, listModels,
  askAboutPassage, chat, type ChatMessage,
} from './ai';
import {
  loadWeReadKey, saveWeReadKey, testWeReadKey, syncWeRead,
  loadSyncState, loadWeReadStats, wereadOpenUrl,
} from './weread';
import { attachPagingKeys, scrollScreen, planScreenTurn, penPageTurnEnabled, setPenPageTurnEnabled } from './paging';
import {
  loadBridge, saveBridge, bridgeConfigured, testBridge, startBridge,
  askTutu, pendingFor, onBridgeState,
} from './bridge';
import {
  pageWithSidebar, readerHeader, floatingToolbar, toolBtn, toolSep,
  attachSelectionMenu, type NavHandlers,
} from './shell';

export const el = (tag: string, cls?: string, text?: string) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const btn = (label: string, cls = 'btn') => el('button', cls, label) as HTMLButtonElement;

/** Accumulate reading seconds while a reader is open; flush every 15s. */
export function trackReading(bookId: string): { pageTurned(): void; stop(): void } {
  let pending = 0;
  let pages = 0;
  const timer = window.setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    pending += 15;
    void addReadingStat(bookId, 15, pages);
    pages = 0;
  }, 15000);
  return {
    pageTurned() { pages += 1; },
    stop() {
      window.clearInterval(timer);
      if (pages) void addReadingStat(bookId, 0, pages);
      void pending;
    },
  };
}

async function shareOrDownload(filename: string, blob: Blob): Promise<void> {
  const file = new File([blob], filename, { type: blob.type });
  const nav = navigator as Navigator & { canShare?: (d: { files: File[] }) => boolean };
  if (nav.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file], title: filename });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ------------------------------------------------------------- discussion
export interface DiscussionOpts {
  book: BookRecord;
  highlight: Highlight | null;
  quote: string;
  context?: () => Promise<string>;
}

export async function renderDiscussion(container: HTMLElement, opts: DiscussionOpts): Promise<void> {
  container.innerHTML = '';
  const { book, highlight } = opts;
  if (opts.quote) {
    const q = el('blockquote', 'quote-box', opts.quote);
    container.append(q);
  }
  if (highlight) {
    const thoughtLabel = el('div', 'field-label', '我的想法（原样保存）');
    const thought = document.createElement('textarea');
    thought.className = 'text-input';
    thought.rows = 3;
    thought.value = highlight.thought ?? '';
    thought.placeholder = '写下你的判断…';
    const saveThought = btn('保存想法');
    saveThought.onclick = async () => {
      highlight.thought = thought.value;
      await putHighlight(highlight);
      saveThought.textContent = '已保存';
      setTimeout(() => { saveThought.textContent = '保存想法'; }, 1500);
    };
    container.append(thoughtLabel, thought, saveThought);
  }

  const thread = el('div', 'thread');
  container.append(el('div', 'field-label', '讨论'), thread);
  const highlightId = highlight?.id ?? '';
  const draw = async () => {
    thread.innerHTML = '';
    const comments = (await getComments(book.id)).filter((c) => c.highlightId === highlightId);
    const pending = pendingFor(book.id, highlightId);
    if (!comments.length && !pending.length) {
      thread.append(el('p', 'empty', '还没有讨论。写一句，或点 @助手 / @土土 提问。'));
    }
    for (const c of comments) {
      const item = el('div', `comment ${c.role}`);
      const who = c.role !== 'assistant' ? '我'
        : c.author === 'tutu' ? '@土土' : `@${loadProvider().assistantName}`;
      item.append(el('div', 'comment-role', who));
      item.append(el('div', 'comment-text', c.text));
      thread.append(item);
    }
    for (const p of pending) {
      const item = el('div', 'comment pending');
      item.append(el('div', 'comment-role', '@土土'));
      item.append(el('div', 'comment-text',
        p.status === 'queued' ? '问题已排队，连上 GitHub 后自动发出…' : '已召唤土土，等待回复…'));
      thread.append(item);
    }
    thread.scrollTop = thread.scrollHeight;
  };
  await draw();
  const onBridgeEvent = () => { if (thread.isConnected) void draw(); };
  window.addEventListener('yomitomo-bridge-reply', onBridgeEvent);
  window.addEventListener('yomitomo-bridge-pending', onBridgeEvent);

  const input = document.createElement('textarea');
  input.className = 'text-input';
  input.rows = 3;
  input.placeholder = '写评论，或向助手提问…';
  const row = el('div', 'btn-row');
  const send = btn('发送评论');
  send.onclick = async () => {
    const text = input.value.trim();
    if (!text) return;
    await putComment({ id: uid(), bookId: book.id, highlightId, role: 'user', text, createdAt: Date.now() });
    input.value = '';
    await draw();
  };
  const ask = btn(`@${loadProvider().assistantName} 提问`, 'btn primary');
  ask.onclick = async () => {
    const question = input.value.trim() || '请解释这段话，并指出它在论证中的作用。';
    if (!providerConfigured()) { alert('先在书库「设置」里填 AI 服务的 API key、地址和模型'); return; }
    ask.disabled = true;
    ask.textContent = '助手思考中…';
    try {
      await putComment({ id: uid(), bookId: book.id, highlightId, role: 'user', text: question, createdAt: Date.now() });
      input.value = '';
      await draw();
      const history: ChatMessage[] = (await getComments(book.id))
        .filter((c) => c.highlightId === highlightId)
        .slice(-8, -1)
        .map((c) => ({ role: c.role, content: c.text }));
      const reply = await askAboutPassage({
        bookTitle: book.title,
        quote: opts.quote || '（整本书）',
        context: opts.context ? await opts.context() : undefined,
        question,
        history,
      });
      await putComment({ id: uid(), bookId: book.id, highlightId, role: 'assistant', text: reply, createdAt: Date.now() });
      await draw();
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    } finally {
      ask.disabled = false;
      ask.textContent = `@${loadProvider().assistantName} 提问`;
    }
  };
  const askTutuBtn = btn('@土土 提问');
  askTutuBtn.onclick = async () => {
    const question = input.value.trim() || '请解释这段话，并指出它在论证中的作用。';
    if (!bridgeConfigured()) {
      alert('先在书库「设置」的「召唤土土」里填 GitHub 仓库和 Token');
      return;
    }
    askTutuBtn.disabled = true;
    try {
      await putComment({ id: uid(), bookId: book.id, highlightId, role: 'user', text: question, createdAt: Date.now() });
      input.value = '';
      await askTutu({
        bookId: book.id,
        highlightId,
        bookTitle: book.title,
        quote: opts.quote || '（整本书）',
        context: opts.context ? await opts.context() : undefined,
        question,
      });
      await draw();
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    } finally {
      askTutuBtn.disabled = false;
    }
  };
  row.append(send, ask, askTutuBtn);
  container.append(input, row,
    el('p', 'hint', '@助手 走模型 API 即时回复；@土土 经桥接异步回复，离线时问题排队，回复到达会提示。'));
}

function openPanel(app: HTMLElement, title: string): { panel: HTMLElement; body: HTMLElement } {
  app.querySelector('.panel')?.remove();
  const panel = el('aside', 'panel');
  const head = el('div', 'panel-head');
  head.append(el('div', 'title grow', title));
  const close = btn('关闭');
  close.onclick = () => panel.remove();
  head.append(close);
  const body = el('div', 'panel-body');
  panel.append(head, body);
  app.append(panel);
  return { panel, body };
}

// ------------------------------------------------------------ text reader
export async function openTextBook(app: HTMLElement, bookId: string, onBack: () => void): Promise<void> {
  const found = await getBook(bookId);
  if (!found) return;
  const book: BookRecord = found;
  let epub: EpubBook | null = null;
  let chapters: { title: string }[] = [{ title: book.title }];
  if (book.format === 'epub') {
    epub = await parseEpub(book.data);
    chapters = epub.chapters;
  }
  let chapter = Math.min(Math.max(0, book.lastPage - 1), chapters.length - 1);
  let fontSize = Number(localStorage.getItem('reader-font') || 19);
  const tracker = trackReading(book.id);
  let detachPaging: (() => void) | null = null;

  app.innerHTML = '';
  app.classList.remove('has-sidebar');
  // 原版阅读器：顶栏 ← 阅读库 + 居中书名 + 底部进度；悬浮胶囊工具栏
  // 目录 | 批注 | 上一屏 章节 下一屏 | 字号。划线走选字浮动菜单。
  let detachSelection: (() => void) | null = null;
  const closeReader = () => {
    tracker.stop(); detachPaging?.(); detachSelection?.();
    epub?.dispose(); onBack();
  };
  const { header, updateProgress } = readerHeader({
    title: book.title,
    meta: book.author || undefined,
    onBack: closeReader,
    progress: () => (chapter + 1) / Math.max(1, chapters.length),
  });
  app.append(header);
  const tocBtn = toolBtn('☰ 目录', '目录', () => undefined);
  const notesBtn = toolBtn('✎ 批注', '批注卡轨', () => {
    document.getElementById('annotation-rail')?.classList.toggle('is-open');
    void refreshRail();
  });
  const prevBtn = toolBtn('↑', '上一屏', () => void screenTurn(-1));
  const chapterLabel = el('span', 'tool-value');
  const nextBtn = toolBtn('↓', '下一屏', () => void screenTurn(1));
  const fontOut = toolBtn('A－', '减小字号', () => undefined);
  const fontIn = toolBtn('A＋', '增大字号', () => undefined);
  const bar = floatingToolbar();
  bar.append(tocBtn, toolSep(), notesBtn, toolSep(), prevBtn, chapterLabel, nextBtn,
    toolSep(), fontOut, fontIn);
  app.append(bar);
  const rail = el('aside', 'annotation-rail');
  rail.id = 'annotation-rail';
  app.append(rail);
  async function refreshRail() {
    rail.innerHTML = '';
    rail.append(el('div', 'rail-title', '批注'));
    const highlights = await getBookHighlights(book.id);
    if (!highlights.length) {
      rail.append(el('p', 'empty', '还没有划线。长按选字后在浮动菜单点「划线」。'));
      return;
    }
    highlights.forEach((h, i) => {
      const card = el('div', 'rail-card');
      card.append(
        el('div', 'rail-card-head',
          `${i + 1} · ${book.format === 'epub' ? `第 ${h.page + 1} 章` : '正文'}`),
        el('div', 'note-quote', h.thought || h.text),
      );
      if (h.thought) card.append(el('div', 'rail-card-quote', h.text));
      card.append(el('div', 'rail-card-foot', '进入讨论区 →'));
      card.onclick = async () => {
        if (h.page !== chapter) await gotoChapter(h.page);
        await showHighlightPanel(h);
      };
      rail.append(card);
    });
  }
  void refreshRail();

  const scroller = el('main', 'text-scroller');
  const content = el('article', 'text-reader');
  scroller.append(content);
  app.append(scroller);

  const saveProgress = () => {
    book.lastPage = chapter + 1;
    book.pageCount = chapters.length;
    const max = scroller.scrollHeight - scroller.clientHeight;
    book.lastScroll = max > 0 ? scroller.scrollTop / max : 0;
    book.updatedAt = Date.now();
    void putBook(book);
  };
  let scrollTimer = 0;
  scroller.addEventListener('scroll', () => {
    window.clearTimeout(scrollTimer);
    scrollTimer = window.setTimeout(saveProgress, 600);
  });

  async function renderChapter(restoreScroll = false) {
    chapterLabel.textContent = `${chapter + 1} / ${chapters.length} · ${chapters[chapter].title}`;
    updateProgress();
    content.style.fontSize = `${fontSize}px`;
    content.innerHTML = epub
      ? await epub.chapterHtml(chapter)
      : `<h1>${book.title}</h1>${book.contentHtml ?? ''}`;
    const highlights = (await getBookHighlights(book.id)).filter((h) => h.page === chapter);
    markQuotes(content, highlights.map((h) => ({
      id: h.id, quote: h.anchor?.quote ?? h.text, color: h.color,
    })));
    content.querySelectorAll('mark[data-highlight-id]').forEach((mark) => {
      (mark as HTMLElement).onclick = () => {
        const h = highlights.find((x) => x.id === (mark as HTMLElement).dataset.highlightId);
        if (h) void showHighlightPanel(h);
      };
    });
    content.querySelectorAll('a[href^="#chapter-"]').forEach((a) => {
      (a as HTMLAnchorElement).onclick = (e) => {
        e.preventDefault();
        const idx = Number((a.getAttribute('href') ?? '').replace('#chapter-', ''));
        if (Number.isFinite(idx)) void gotoChapter(idx);
      };
    });
    scroller.scrollTop = restoreScroll
      ? (book.lastScroll ?? 0) * Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      : 0;
    saveProgress();
  }

  async function gotoChapter(idx: number) {
    const target = Math.min(Math.max(0, idx), chapters.length - 1);
    if (target === chapter) return;
    chapter = target;
    tracker.pageTurned();
    await renderChapter();
  }
  // 整屏翻页，下一屏可跨章：本章剩余不足一屏时一次点按直接跨章并在
  // 新章继续滚完这一屏（carry），不在章边界停住；上一屏同理。
  let turning = false;
  async function screenTurn(dir: 1 | -1) {
    if (turning) return;
    const plan = planScreenTurn(scroller, dir);
    if (plan.kind === 'scroll') {
      scrollScreen(scroller, dir);
      tracker.pageTurned();
      return;
    }
    const target = chapter + dir;
    if (target < 0 || target >= chapters.length) {
      scrollScreen(scroller, dir);
      return;
    }
    turning = true;
    try {
      chapter = target;
      tracker.pageTurned();
      await renderChapter();
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const start = dir < 0 ? max : 0;
      const end = dir < 0 ? Math.max(0, max - plan.carry) : Math.min(max, plan.carry);
      scroller.scrollTop = start;
      if (end !== start) scroller.scrollTo({ top: end, behavior: 'smooth' });
      // 按实际落点保存进度（章 + 章内滚动比例）。
      book.lastPage = chapter + 1;
      book.lastScroll = max > 0 ? end / max : 0;
      book.updatedAt = Date.now();
      void putBook(book);
    } finally {
      turning = false;
    }
  }
  prevBtn.onclick = () => void screenTurn(-1);
  nextBtn.onclick = () => void screenTurn(1);
  detachPaging = attachPagingKeys({
    next: () => void screenTurn(1),
    prev: () => void screenTurn(-1),
    enabled: () => !app.querySelector('.panel')
      && (window.getSelection()?.isCollapsed ?? true),
  });
  // 点按翻屏，滑动不翻页：只认短促、无位移的触摸点按；长按选字
  // （时长超限或有选区）不触发。原生滑动滚动由 CSS touch-action 关闭。
  let tapStart: { id: number; x: number; y: number; t: number } | null = null;
  scroller.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    tapStart = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp };
  });
  scroller.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch' || !tapStart || e.pointerId !== tapStart.id) return;
    const moved = Math.abs(e.clientX - tapStart.x) > 12 || Math.abs(e.clientY - tapStart.y) > 12;
    const held = e.timeStamp - tapStart.t >= 400;
    tapStart = null;
    if (moved || held || app.querySelector('.panel')) return;
    if (!(window.getSelection()?.isCollapsed ?? true)) return;
    const rect = scroller.getBoundingClientRect();
    void screenTurn(e.clientY - rect.top < rect.height / 2 ? -1 : 1);
  });
  fontOut.onclick = () => { fontSize = Math.max(14, fontSize - 1); localStorage.setItem('reader-font', String(fontSize)); content.style.fontSize = `${fontSize}px`; };
  fontIn.onclick = () => { fontSize = Math.min(30, fontSize + 1); localStorage.setItem('reader-font', String(fontSize)); content.style.fontSize = `${fontSize}px`; };

  tocBtn.onclick = () => {
    const { body } = openPanel(app, '目录');
    chapters.forEach((c, i) => {
      const item = btn(`${i + 1}. ${c.title}`, 'toc-item');
      if (i === chapter) item.classList.add('active');
      item.onclick = () => { app.querySelector('.panel')?.remove(); void gotoChapter(i); };
      body.append(item);
    });
  };

  async function showHighlightPanel(h: Highlight) {
    const { body } = openPanel(app, '批注');
    await renderDiscussion(body, {
      book, highlight: h, quote: h.text,
      context: async () => (epub ? epub.chapterText(h.page) : (content.textContent ?? '')),
    });
    const del = btn('删除这条划线', 'btn danger');
    del.onclick = async () => {
      if (!confirm('删除这条划线及其讨论？')) return;
      await deleteHighlight(h.id);
      app.querySelector('.panel')?.remove();
      await renderChapter(true);
    };
    body.append(del);
  }

  const selectionQuote = (): { quote: string; prefix: string; suffix: string } | null => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;
    const quote = sel.toString().trim();
    if (!quote) return null;
    const full = content.textContent ?? '';
    const at = full.indexOf(quote);
    return {
      quote,
      prefix: at > 0 ? full.slice(Math.max(0, at - 40), at) : '',
      suffix: at >= 0 ? full.slice(at + quote.length, at + quote.length + 40) : '',
    };
  };

  // 选字浮动菜单（原版：复制/划线/记录想法/问一下）。
  const saveHighlight = async (): Promise<Highlight | null> => {
    const anchor = selectionQuote();
    if (!anchor) return null;
    const highlight: Highlight = {
      id: uid(), bookId: book.id, page: chapter, text: anchor.quote,
      color: 'rgba(250,204,21,0.55)', rects: [], anchor, createdAt: Date.now(),
    };
    await putHighlight(highlight);
    window.getSelection()?.removeAllRanges();
    await renderChapter(true);
    void refreshRail();
    return highlight;
  };
  detachSelection = attachSelectionMenu(app, {
    highlight: () => void saveHighlight(),
    thought: () => void (async () => {
      const h = await saveHighlight();
      if (h) await showHighlightPanel(h);
    })(),
    ask: () => void (async () => {
      const anchor = selectionQuote();
      const { body } = openPanel(app, '问一下');
      await renderDiscussion(body, {
        book, highlight: null, quote: anchor?.quote ?? '',
        context: async () => (epub ? epub.chapterText(chapter) : (content.textContent ?? '')),
      });
    })(),
  });

  await renderChapter(true);
}

// ---------------------------------------------------------------- settings
export async function showSettings(app: HTMLElement, nav: NavHandlers): Promise<void> {
  const content = pageWithSidebar(app, 'settings', nav);
  // 原版设置：左侧分类栏 + 右侧表单页，面包屑「设置 / 分类」。
  const layout = el('div', 'settings-layout');
  const catNav = el('nav', 'settings-cats');
  const main = el('main', 'library settings');
  layout.append(catNav, main);
  content.append(layout);
  const cats = ['通用', '模型与路由', '数据来源', '数据管理', '关于'];
  const catPanes = new Map<string, HTMLElement>();
  const catBtns = new Map<string, HTMLButtonElement>();
  for (const cat of cats) {
    const pane = el('div', 'settings-pane');
    pane.hidden = cat !== '通用';
    pane.append(el('div', 'breadcrumb', `设置 / ${cat}`));
    main.append(pane);
    catPanes.set(cat, pane);
    const b = btn(cat, 'settings-cat');
    if (cat === '通用') b.classList.add('is-active');
    b.onclick = () => {
      for (const [k, p] of catPanes) p.hidden = k !== cat;
      for (const [k, bb] of catBtns) bb.classList.toggle('is-active', k === cat);
    };
    catBtns.set(cat, b);
    catNav.append(b);
  }
  const section = (title: string, cat = '通用') => {
    const s = el('section', 'settings-card');
    s.append(el('h2', 'settings-title', title));
    catPanes.get(cat)!.append(s);
    return s;
  };
  const field = (parent: HTMLElement, label: string, value: string, type = 'text', placeholder = '') => {
    parent.append(el('div', 'field-label', label));
    const input = document.createElement('input');
    input.className = 'text-input';
    input.type = type;
    input.value = value;
    input.placeholder = placeholder;
    parent.append(input);
    return input;
  };

  // 阅读与翻页：整屏点按翻页 + 手写笔快捷键翻屏开关
  const readCard = section('阅读与翻页');
  const penLabel = el('label', 'check-row');
  const penBox = document.createElement('input');
  penBox.type = 'checkbox';
  penBox.checked = penPageTurnEnabled();
  penBox.onchange = () => setPenPageTurnEnabled(penBox.checked);
  penLabel.append(penBox, document.createTextNode('手写笔快捷键翻屏（短按下一屏，长按上一屏）'));
  readCard.append(penLabel,
    el('p', 'hint', '阅读区点下半屏翻下一屏、点上半屏翻上一屏，整屏上下滚动并留重叠行；手指滑动不翻页。笔侧键若被系统全局手势占用，应用收不到，需在平板系统设置里把笔按键的全局动作关掉或改为应用内。'));

  // AI provider
  const p = loadProvider();
  const aiCard = section('AI 助手（OpenAI 兼容接口）', '模型与路由');
  const baseUrl = field(aiCard, '接口地址 baseURL', p.baseUrl, 'url', 'https://api.deepseek.com/v1');
  const apiKey = field(aiCard, 'API key（只存本机）', p.apiKey, 'password');
  const model = field(aiCard, '模型', p.model, 'text', 'deepseek-chat');
  const assistantName = field(aiCard, '助手名字（@它提问）', p.assistantName);
  const aiRow = el('div', 'btn-row');
  const saveBtn = btn('保存', 'btn primary');
  const readForm = () => ({
    baseUrl: baseUrl.value.trim(), apiKey: apiKey.value.trim(),
    model: model.value.trim(), assistantName: assistantName.value.trim() || '助手',
  });
  saveBtn.onclick = () => { saveProvider(readForm()); saveBtn.textContent = '已保存'; setTimeout(() => { saveBtn.textContent = '保存'; }, 1500); };
  const testBtn = btn('测试连接');
  testBtn.onclick = async () => {
    saveProvider(readForm());
    testBtn.disabled = true;
    try { alert(`连接成功，助手回复：${await testProvider()}`); }
    catch (err) { alert(err instanceof Error ? err.message : String(err)); }
    testBtn.disabled = false;
  };
  const modelsBtn = btn('获取模型列表');
  modelsBtn.onclick = async () => {
    saveProvider(readForm());
    try {
      const models = await listModels();
      if (!models.length) { alert('接口没有返回模型'); return; }
      const picked = prompt(`可用模型（输入序号选用）：\n${models.map((m, i) => `${i + 1}. ${m}`).join('\n')}`);
      const idx = Number(picked) - 1;
      if (models[idx]) { model.value = models[idx]; saveProvider(readForm()); }
    } catch (err) { alert(err instanceof Error ? err.message : String(err)); }
  };
  aiRow.append(saveBtn, testBtn, modelsBtn);
  aiCard.append(aiRow, el('p', 'hint', '支持 DeepSeek、OpenAI、通义、Ollama 等 OpenAI 兼容端点。AI 只在你点「问 AI / @助手」时调用，阅读与批注不依赖它。'));

  // 「召唤土土」桥接：GitHub Issues 中转（不占 EMQX 额度），异步提问。
  const b = loadBridge();
  const bridgeCard = section('召唤土土（GitHub 中转）', '模型与路由');
  const ghRepo = field(bridgeCard, 'GitHub 仓库（owner/repo）', b.repo, 'text', 'luzhuo1/yomitomo');
  const ghToken = field(bridgeCard, 'GitHub Token（只存本机，不进备份）', b.token, 'password', 'github_pat_…');
  const bridgeStatus = el('p', 'hint', bridgeConfigured() ? '桥接状态：…' : '未配置。填好后保存，批注讨论里就能 @土土。');
  const readBridgeForm = () => ({
    repo: ghRepo.value.trim() || 'luzhuo1/yomitomo',
    token: ghToken.value.trim(),
  });
  const bridgeRow = el('div', 'btn-row');
  const bridgeSave = btn('保存并检查回复', 'btn primary');
  bridgeSave.onclick = () => {
    saveBridge(readBridgeForm());
    onBridgeState((text) => { bridgeStatus.textContent = `桥接状态：${text}`; });
    startBridge();
  };
  const bridgeTest = btn('测试连接');
  bridgeTest.onclick = async () => {
    saveBridge(readBridgeForm());
    bridgeTest.disabled = true;
    bridgeStatus.textContent = '正在测试…';
    try {
      bridgeStatus.textContent = await testBridge();
      startBridge();
    } catch (err) {
      bridgeStatus.textContent = `测试失败：${err instanceof Error ? err.message : String(err)}`;
    }
    bridgeTest.disabled = false;
  };
  bridgeRow.append(bridgeSave, bridgeTest);
  bridgeCard.append(bridgeRow, bridgeStatus,
    el('p', 'hint', '提问会在该仓库创建一个 Issue（标题 [土土] 书名），土土回复评论后自动写回讨论串并关闭 Issue；只在你点 @土土 时外发原文与问题，离线排队。Token 请用 Fine-grained token：GitHub → Settings → Developer settings → Fine-grained tokens，只选这个仓库，权限只给 Issues 读写。'));
  if (bridgeConfigured()) {
    onBridgeState((text) => { bridgeStatus.textContent = `桥接状态：${text}`; });
  }

  // WeRead sync via official Gateway API with the user's own key.
  const wrCard = section('微信读书同步', '数据来源');
  const wrKey = field(wrCard, '微信读书 API Key（wrk- 开头，只存本机，不进备份）',
    loadWeReadKey(), 'password', 'wrk-…');
  const wrStatus = el('p', 'hint');
  const drawWrStatus = () => {
    const st = loadSyncState();
    const stats = loadWeReadStats();
    const lines: string[] = [];
    if (!loadWeReadKey()) {
      lines.push('获取路径：微信读书 App → 我的 → 右上角设置 → 微信读书 Skill → 获取 API Key。');
    }
    if (st.lastSyncAt) lines.push(`上次同步：${new Date(st.lastSyncAt).toLocaleString()}${st.lastResult ? ` · ${st.lastResult}` : ''}`);
    if (stats) lines.push(`微信读书累计阅读 ${(stats.totalReadTime / 3600).toFixed(1)} 小时${stats.readDays ? ` · ${stats.readDays} 天` : ''}`);
    if (st.lastError) lines.push(`上次出错：${st.lastError}`);
    wrStatus.textContent = lines.join(' ');
  };
  drawWrStatus();
  const wrRow = el('div', 'btn-row');
  const wrSave = btn('验证并保存', 'btn primary');
  wrSave.onclick = async () => {
    const key = wrKey.value.trim();
    if (!key) { alert('先填 API Key'); return; }
    wrSave.disabled = true;
    wrStatus.textContent = '正在验证 API Key…';
    try {
      await testWeReadKey(key);
      saveWeReadKey(key);
      wrStatus.textContent = 'API Key 有效，已保存。点「立即同步」拉取书架、划线、想法和阅读统计。';
    } catch (err) {
      wrStatus.textContent = `验证失败：${err instanceof Error ? err.message : String(err)}`;
    }
    wrSave.disabled = false;
  };
  const wrSync = btn('立即同步');
  wrSync.onclick = async () => {
    if (wrKey.value.trim() && wrKey.value.trim() !== loadWeReadKey()) saveWeReadKey(wrKey.value.trim());
    if (!loadWeReadKey()) { alert('先填 API Key 并验证保存'); return; }
    wrSync.disabled = true;
    try {
      await syncWeRead((text) => { wrStatus.textContent = text; });
    } catch (err) {
      wrStatus.textContent = `同步失败：${err instanceof Error ? err.message : String(err)}`;
    }
    wrSync.disabled = false;
    drawWrStatus();
  };
  const wrForce = btn('强制全量同步');
  wrForce.onclick = async () => {
    if (!loadWeReadKey()) { alert('先填 API Key 并验证保存'); return; }
    wrForce.disabled = true;
    try {
      await syncWeRead((text) => { wrStatus.textContent = text; }, true);
    } catch (err) {
      wrStatus.textContent = `同步失败：${err instanceof Error ? err.message : String(err)}`;
    }
    wrForce.disabled = false;
    drawWrStatus();
  };
  const wrOpen = btn('获取 API Key');
  wrOpen.onclick = () => window.open('https://weread.qq.com/r/weread-skills', '_blank');
  wrRow.append(wrSave, wrSync, wrForce, wrOpen);
  wrCard.append(wrRow, wrStatus,
    el('p', 'hint', '同步把微信读书书架、划线、想法和阅读时长拉到本机书库（增量同步，无变化的书跳过）；只在你点同步时联网，Key 不经过 Yomitomo 服务端。'));

  // Reading memory: keyword search now, embedding later
  const memCard = section('阅读记忆检索', '数据管理');
  memCard.append(el('p', 'hint', '本地 embedding 语义检索待原型验证（300M 模型在平板 WebView 的性能/发热）；现在先用关键词检索划线与沉淀，无 AI 也可用。'));
  const searchInput = field(memCard, '关键词', '', 'search', '搜划线、想法、沉淀…');
  const searchBtn = btn('搜索', 'btn primary');
  const results = el('div', 'search-results');
  searchBtn.onclick = async () => {
    const q = searchInput.value.trim();
    results.innerHTML = '';
    if (!q) return;
    const [highlights, distillations, books] = await Promise.all([
      getAllHighlights(), listDistillations(), listBooks(),
    ]);
    const titleOf = (id: string) => books.find((b) => b.id === id)?.title ?? '已删除的书';
    let found = 0;
    for (const h of highlights) {
      if (h.text.includes(q) || h.thought?.includes(q)) {
        found++;
        const item = el('div', 'note-item');
        item.append(el('div', 'note-quote', h.text));
        if (h.thought) item.append(el('div', 'note-thought', h.thought));
        item.append(el('div', 'book-meta', `《${titleOf(h.bookId)}》`));
        results.append(item);
      }
    }
    for (const d of distillations) {
      if (d.title.includes(q) || d.body.includes(q)) {
        found++;
        const item = el('div', 'note-item');
        item.append(el('div', 'note-quote', d.title), el('div', 'note-thought', d.body.slice(0, 200)));
        item.append(el('div', 'book-meta', '沉淀卡片'));
        results.append(item);
      }
    }
    if (!found) results.append(el('p', 'empty', '没找到。'));
  };
  memCard.append(searchBtn, results);

  // Backup
  const backupCard = section('备份与恢复', '数据管理');
  const includeLabel = el('label', 'check-row');
  const includeFiles = document.createElement('input');
  includeFiles.type = 'checkbox';
  includeLabel.append(includeFiles, document.createTextNode('包含书籍原文件（文件会很大）'));
  const backupRow = el('div', 'btn-row');
  const exportBtn = btn('导出备份 JSON', 'btn primary');
  exportBtn.onclick = async () => {
    exportBtn.disabled = true;
    try {
      const backup = await exportBackup(includeFiles.checked);
      const name = `yomitomo-backup-${new Date().toISOString().slice(0, 10)}.json`;
      await shareOrDownload(name, new Blob([JSON.stringify(backup)], { type: 'application/json' }));
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    }
    exportBtn.disabled = false;
  };
  const importBtn = btn('导入备份');
  const importInput = document.createElement('input');
  importInput.type = 'file';
  importInput.accept = 'application/json,.json';
  importInput.hidden = true;
  importBtn.onclick = () => importInput.click();
  importInput.onchange = async () => {
    const file = importInput.files?.[0];
    importInput.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as BackupFile;
      const r = await importBackup(parsed);
      alert(`导入完成：${r.books} 本书、${r.annotations} 条批注（同 id 覆盖，不删除现有数据）`);
    } catch (err) {
      alert(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  backupRow.append(exportBtn, importBtn, importInput);
  backupCard.append(includeLabel, backupRow,
    el('p', 'hint', '备份含书库、划线、想法、讨论、笔迹、沉淀与统计；不含 API key。与桌面版互通靠备份文件，无实时同步。'));
  const aboutCard = section('关于', '关于');
  aboutCard.append(el('p', 'hint',
    'Yomitomo 安卓平板版，本地优先的 AI 伴读。阅读、划线、想法与沉淀都存在本机；AI 只在你显式提问时调用。'));
}

// ------------------------------------------------------------------- stats
export async function showStats(app: HTMLElement, nav: NavHandlers): Promise<void> {
  const content = pageWithSidebar(app, 'stats', nav);
  const main = el('main', 'library');
  content.append(main);
  main.append(el('h1', 'page-title', '统计'),
    el('p', 'hint', '本地阅读与微信读书的活动记录。'));

  const [stats, books, highlights, distillations] = await Promise.all([
    listStats(), listBooks(), getAllHighlights(), listDistillations(),
  ]);
  const fmt = (sec: number) => sec >= 3600
    ? `${(sec / 3600).toFixed(1)} 小时` : `${Math.round(sec / 60)} 分钟`;
  const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = localDate(new Date());
  const totalSec = stats.reduce((s, x) => s + x.seconds, 0);
  const todaySec = stats.filter((x) => x.date === today).reduce((s, x) => s + x.seconds, 0);
  const totalPages = stats.reduce((s, x) => s + x.pagesTurned, 0);

  const cards = el('div', 'stat-cards');
  for (const [label, value] of [
    ['今日阅读', fmt(todaySec)], ['累计阅读', fmt(totalSec)],
    ['翻页/翻章', `${totalPages}`], ['划线', `${highlights.length}`],
    ['沉淀', `${distillations.length}`], ['书库', `${books.length} 本`],
  ] as const) {
    const card = el('div', 'stat-card');
    card.append(el('div', 'stat-value', value), el('div', 'book-meta', label));
    cards.append(card);
  }
  main.append(cards);
  const wrStats = loadWeReadStats();
  if (wrStats) {
    main.append(el('p', 'hint',
      `微信读书累计阅读 ${fmt(wrStats.totalReadTime)}${wrStats.readDays ? ` · ${wrStats.readDays} 天` : ''}（已计入上方累计与最近 7 天）`));
  }

  main.append(el('h2', 'settings-title', '最近 7 天'));
  const days: { date: string; seconds: number }[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = localDate(new Date(Date.now() - i * 86400000));
    days.push({ date: d, seconds: stats.filter((x) => x.date === d).reduce((s, x) => s + x.seconds, 0) });
  }
  const max = Math.max(60, ...days.map((d) => d.seconds));
  for (const d of days) {
    const row = el('div', 'stat-row');
    row.append(el('span', 'stat-date', d.date.slice(5)));
    const barWrap = el('div', 'stat-bar-wrap');
    const bar = el('div', 'stat-bar');
    bar.style.width = `${(d.seconds / max) * 100}%`;
    barWrap.append(bar);
    row.append(barWrap, el('span', 'book-meta', fmt(d.seconds)));
    main.append(row);
  }

  main.append(el('h2', 'settings-title', '按书'));
  if (!books.length) main.append(el('p', 'empty', '还没有书。'));
  for (const b of books) {
    const sec = stats.filter((x) => x.bookId === b.id).reduce((s, x) => s + x.seconds, 0);
    const hl = highlights.filter((h) => h.bookId === b.id).length;
    const row = el('div', 'book-card');
    const info = el('div', 'book-info');
    info.append(el('div', 'book-title', b.title));
    info.append(el('div', 'book-meta', `阅读 ${fmt(sec)} · 划线 ${hl} 条 · 进度 ${b.lastPage}/${b.pageCount}`));
    row.append(info);
    main.append(row);
  }
}

// ------------------------------------------------------------ distillations
export async function showMemory(app: HTMLElement, nav: NavHandlers): Promise<void> {
  const content = pageWithSidebar(app, 'memory', nav);
  const main = el('main', 'library');
  content.append(main);
  // 原版阅读记忆：页头 + 分段页签 沉淀 / 问书库 / 重新审视。
  main.append(el('h1', 'page-title', '阅读记忆'));
  const tabs = el('div', 'segmented');
  const tabBtns = new Map<string, HTMLButtonElement>();
  const panes = new Map<string, HTMLElement>();
  for (const name of ['沉淀', '问书库', '重新审视']) {
    const b = btn(name, 'segment');
    if (name === '沉淀') b.classList.add('is-active');
    b.onclick = () => {
      for (const [k, p] of panes) p.hidden = k !== name;
      for (const [k, bb] of tabBtns) bb.classList.toggle('is-active', k === name);
    };
    tabBtns.set(name, b);
    tabs.append(b);
    const pane = el('div', 'tab-pane');
    pane.hidden = name !== '沉淀';
    panes.set(name, pane);
  }
  main.append(tabs);
  const distillPane = panes.get('沉淀')!;
  const create = btn('新建沉淀', 'btn primary');
  distillPane.append(create);
  main.append(distillPane, panes.get('问书库')!, panes.get('重新审视')!);
  const listHost = el('div', 'distill-list');
  distillPane.append(listHost);
  void renderAskLibrary(panes.get('问书库')!);
  void renderReview(panes.get('重新审视')!);

  const draw = async () => {
    listHost.innerHTML = '';
    const list = await listDistillations();
    if (!list.length) {
      listHost.append(el('p', 'empty', '还没有沉淀。点「新建沉淀」，把一本书的划线与想法聚合沉淀下来。'));
      return;
    }
    for (const d of list) {
      const card = el('div', 'book-card distill-card');
      const info = el('div', 'book-info');
      info.append(el('div', 'book-title', d.title));
      info.append(el('div', 'book-meta', `源自《${d.sourceTitle}》· ${d.highlightIds.length} 条划线 · ${new Date(d.updatedAt).toLocaleDateString()}`));
      info.append(el('div', 'distill-body', d.body));
      const edit = btn('编辑');
      edit.onclick = () => void editDistillation(d);
      const exp = btn('导出 MD');
      exp.onclick = () => void shareOrDownload(
        `${d.title}.md`,
        new Blob([`# ${d.title}\n\n源自《${d.sourceTitle}》\n\n${d.body}\n`], { type: 'text/markdown' }),
      );
      const del = btn('删除', 'btn danger');
      del.onclick = async () => {
        if (confirm(`删除沉淀「${d.title}」？`)) { await deleteDistillation(d.id); await draw(); }
      };
      card.append(info, edit, exp, del);
      listHost.append(card);
    }
  };

  async function editDistillation(existing: Distillation | null, seed?: Partial<Distillation>) {
    const { body } = openPanel(app, existing ? '编辑沉淀' : '新建沉淀');
    body.append(el('div', 'field-label', '标题'));
    const titleInput = document.createElement('input');
    titleInput.className = 'text-input';
    titleInput.value = existing?.title ?? seed?.title ?? '';
    body.append(titleInput, el('div', 'field-label', '正文（你的沉淀，原样保存）'));
    const bodyInput = document.createElement('textarea');
    bodyInput.className = 'text-input distill-edit';
    bodyInput.rows = 14;
    bodyInput.value = existing?.body ?? seed?.body ?? '';
    body.append(bodyInput);
    const row = el('div', 'btn-row');
    const save = btn('保存', 'btn primary');
    save.onclick = async () => {
      const now = Date.now();
      await putDistillation({
        id: existing?.id ?? uid(),
        title: titleInput.value.trim() || '未命名沉淀',
        body: bodyInput.value,
        sourceBookId: existing?.sourceBookId ?? seed?.sourceBookId ?? '',
        sourceTitle: existing?.sourceTitle ?? seed?.sourceTitle ?? '',
        highlightIds: existing?.highlightIds ?? seed?.highlightIds ?? [],
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      app.querySelector('.panel')?.remove();
      await draw();
    };
    const polish = btn('AI 润色（可选）');
    polish.onclick = async () => {
      if (!providerConfigured()) { alert('先在「设置」里配置 AI'); return; }
      polish.disabled = true;
      try {
        bodyInput.value = await chat([
          { role: 'system', content: '把用户的读书沉淀整理成结构清晰的卡片，保留原意与引文，不添加用户没说过的观点。简体中文。' },
          { role: 'user', content: bodyInput.value },
        ]);
      } catch (err) { alert(err instanceof Error ? err.message : String(err)); }
      polish.disabled = false;
    };
    row.append(save, polish);
    body.append(row);
  }

  create.onclick = async () => {
    const books = await listBooks();
    const withHighlights: { book: (typeof books)[number]; highlights: Highlight[] }[] = [];
    for (const b of books) {
      const hs = await getBookHighlights(b.id);
      if (hs.length) withHighlights.push({ book: b, highlights: hs });
    }
    if (!withHighlights.length) { alert('先在某本书里划几条线，再来沉淀。'); return; }
    const { body } = openPanel(app, '选择来源');
    for (const { book, highlights } of withHighlights) {
      body.append(el('div', 'field-label', `《${book.title}》（${highlights.length} 条划线）`));
      const checks: { h: Highlight; box: HTMLInputElement }[] = [];
      for (const h of highlights) {
        const label = el('label', 'check-row distill-pick');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = true;
        label.append(box, document.createTextNode(h.text.slice(0, 80)));
        body.append(label);
        checks.push({ h, box });
      }
      const go = btn(`用选中的 ${highlights.length} 条生成沉淀`, 'btn primary');
      go.onclick = () => {
        const picked = checks.filter((c) => c.box.checked).map((c) => c.h);
        if (!picked.length) { alert('至少选一条'); return; }
        const seedBody = picked.map((h) =>
          `> ${h.text}${h.thought ? `\n\n我的想法：${h.thought}` : ''}`).join('\n\n---\n\n');
        app.querySelector('.panel')?.remove();
        void editDistillation(null, {
          title: `《${book.title}》沉淀`,
          body: seedBody,
          sourceBookId: book.id,
          sourceTitle: book.title,
          highlightIds: picked.map((h) => h.id),
        });
      };
      body.append(go);
    }
  };

  await draw();
}

// ------------------------------------------------------------- agents
/** 原版助手页：陪你思考的人。安卓版两位：模型助手 + 土土（桥接）。 */
export async function showAgents(app: HTMLElement, nav: NavHandlers): Promise<void> {
  const content = pageWithSidebar(app, 'agents', nav);
  const main = el('main', 'library');
  content.append(main);
  main.append(el('h1', 'page-title', '今天陪你思考的人'),
    el('p', 'hint', '在批注讨论里 @他们提问；阅读与划线不依赖助手。'));
  const p = loadProvider();
  const cards = el('div', 'agent-cards');
  const card = (name: string, desc: string, status: string) => {
    const c = el('div', 'agent-card');
    c.append(el('div', 'agent-avatar', name.slice(0, 1)),
      el('div', 'agent-name', name),
      el('p', 'hint', desc),
      el('div', 'book-meta', status));
    const go = btn('去配置');
    go.onclick = nav.settings;
    c.append(go);
    cards.append(c);
  };
  card(p.assistantName || '助手', '模型 API 即时回复，选中文字点「问一下」或讨论里 @它。',
    providerConfigured() ? `已配置 · ${p.model}` : '未配置模型');
  card('土土', '经 GitHub 中转异步回复，讨论里 @土土，回复自动写回批注。',
    bridgeConfigured() ? '已配置桥接' : '未配置桥接');
  main.append(cards);
}

/** 阅读记忆「问书库」：关键词检索划线/想法/沉淀（语义检索待原型）。 */
async function renderAskLibrary(pane: HTMLElement): Promise<void> {
  pane.append(el('p', 'hint', '搜你保存过的划线、想法和沉淀。'));
  const input = document.createElement('input');
  input.className = 'text-input';
  input.type = 'search';
  input.placeholder = '搜索你的思考…';
  const go = btn('搜索', 'btn primary');
  const results = el('div', 'search-results');
  go.onclick = async () => {
    const q = input.value.trim();
    results.innerHTML = '';
    if (!q) return;
    const [highlights, distillations, books] = await Promise.all([
      getAllHighlights(), listDistillations(), listBooks(),
    ]);
    const titleOf = (id: string) => books.find((b) => b.id === id)?.title ?? '已删除的书';
    let found = 0;
    for (const h of highlights) {
      if (h.text.includes(q) || h.thought?.includes(q)) {
        found++;
        const item = el('div', 'note-item');
        item.append(el('div', 'note-quote', h.text));
        if (h.thought) item.append(el('div', 'note-thought', h.thought));
        item.append(el('div', 'book-meta', `《${titleOf(h.bookId)}》`));
        results.append(item);
      }
    }
    for (const d of distillations) {
      if (d.title.includes(q) || d.body.includes(q)) {
        found++;
        const item = el('div', 'note-item');
        item.append(el('div', 'note-quote', d.title),
          el('div', 'note-thought', d.body.slice(0, 200)));
        item.append(el('div', 'book-meta', '沉淀'));
        results.append(item);
      }
    }
    if (!found) results.append(el('p', 'empty', '没找到。'));
  };
  pane.append(input, go, results);
}

/** 阅读记忆「重新审视」：随机一条旧划线，先写当前判断再看旧想法。 */
async function renderReview(pane: HTMLElement): Promise<void> {
  const draw = async () => {
    pane.innerHTML = '';
    const [highlights, books] = await Promise.all([getAllHighlights(), listBooks()]);
    if (!highlights.length) {
      pane.append(el('p', 'empty', '还没有划线可复审。先去读几页、划几条线。'));
      return;
    }
    const h = highlights[Math.floor(Math.random() * highlights.length)];
    const title = books.find((b) => b.id === h.bookId)?.title ?? '';
    pane.append(el('p', 'hint', '先写下你现在的判断，再看当时的想法。'));
    const card = el('div', 'note-item');
    card.append(el('div', 'note-quote', h.text),
      el('div', 'book-meta', `《${title}》· ${new Date(h.createdAt).toLocaleDateString()}`));
    pane.append(card);
    const input = document.createElement('textarea');
    input.className = 'text-input';
    input.rows = 3;
    input.placeholder = '我现在的判断…';
    const reveal = btn('看当时的想法', 'btn primary');
    const next = btn('换一条');
    next.onclick = () => void draw();
    reveal.onclick = () => {
      reveal.remove();
      pane.append(el('div', 'note-thought',
        h.thought ? `当时的想法：${h.thought}` : '当时没有写想法。'));
    };
    pane.append(input, reveal, next);
  };
  await draw();
}

// ---------------------------------------------------------- weread book
/** Remote WeRead book: no local file, so show intro/progress/annotations
 * and jump to the WeRead app for actual reading. */
export async function showWeReadBook(app: HTMLElement, bookId: string, onBack: () => void): Promise<void> {
  const book = await getBook(bookId);
  if (!book?.weread) { onBack(); return; }
  const meta = book.weread;
  app.innerHTML = '';
  app.classList.remove('has-sidebar');
  const { header } = readerHeader({
    title: book.title,
    meta: book.author || undefined,
    onBack,
    progress: () => (meta.readingProgress ?? 0) / 100,
  });
  app.append(header);
  const actions = el('div', 'library-toolbar');
  const openApp = btn('在微信读书打开', 'btn primary');
  openApp.onclick = () => { window.location.href = wereadOpenUrl(meta.bookId); };
  const openWeb = btn('网页版');
  openWeb.onclick = () => window.open('https://weread.qq.com', '_blank');
  actions.append(openApp, openWeb);
  app.append(actions);

  const main = el('main', 'library');
  app.append(main);
  main.append(el('p', 'book-meta',
    `微信读书${book.author ? ` · ${book.author}` : ''} · 进度 ${Math.round(meta.readingProgress)}%`
    + ` · 划线 ${meta.noteCount} 条 · 想法 ${meta.reviewCount} 条`
    + `${meta.readingTime ? ` · 阅读 ${Math.round(meta.readingTime / 60)} 分钟` : ''}`));
  if (meta.intro) main.append(el('p', 'empty', meta.intro));
  main.append(el('h2', 'settings-title', '划线与想法'));
  const highlights = await getBookHighlights(book.id);
  if (!highlights.length) main.append(el('p', 'empty', '还没有同步到划线。在微信读书里划线后，回来点「立即同步」。'));
  for (const h of highlights) {
    const item = el('div', 'note-item');
    item.append(el('div', 'note-quote', h.text));
    if (h.thought) item.append(el('div', 'note-thought', h.thought));
    item.append(el('div', 'book-meta',
      `${h.chapterTitle ?? ''} · ${new Date(h.createdAt).toLocaleDateString()}`));
    item.onclick = async () => {
      const { body } = openPanel(app, '批注');
      await renderDiscussion(body, { book, highlight: h, quote: h.text });
    };
    main.append(item);
  }
}
