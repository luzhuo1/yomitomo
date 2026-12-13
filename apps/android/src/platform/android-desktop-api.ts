// Android implementation of the desktop preload API surface
// (apps/desktop/src/preload/desktop-api-fragments.ts + ipc-contract routes).
//
// Architecture: the original renderer talks to `window.yomitomoDesktop`.
// On Android we install this adapter under the same global, so mounting the
// original renderer later only requires bundling it (pnpm workspace aliases
// for @yomitomo/shared|core|reader-ui|ai) — no renderer changes.
//
// Implemented tonight: PDF import/read, library list, reading progress,
// highlight + ink annotation persistence (IndexedDB), settings, app info.
// Everything else throws NotImplementedError naming the feature, so gaps are
// explicit instead of silent. See README-ANDROID.md feature table.
import {
  uid, listBooks, getBook, putBook, deleteBook,
  getStrokes, putStroke, deleteStroke, getHighlights, getAllHighlights, putHighlight, deleteHighlight,
  listDistillations, listStats, exportBackup, importBackup,
  type BookRecord, type BackupFile,
} from '../db';
import { parseEpub } from '../epub';
import { importArticleUrl } from '../article';
import { loadProvider, saveProvider, testProvider, listModels, type ProviderSettings } from '../ai';
import {
  loadWeReadKey, saveWeReadKey, testWeReadKey, syncWeRead,
  loadSyncState, loadWeReadStats, fetchWeReadStats, wereadOpenUrl, wereadLocalId,
} from '../weread';

export class NotImplementedError extends Error {
  constructor(feature: string) {
    super(`安卓版尚未实现：${feature}（见 README-ANDROID.md 功能对照表）`);
    this.name = 'NotImplementedError';
  }
}

type AnyFn = (...args: never[]) => Promise<unknown>;
const notImpl = (feature: string): AnyFn =>
  (async () => { throw new NotImplementedError(feature); }) as AnyFn;
const noopEvent = () => () => undefined;

export interface AndroidDesktopApi {
  platform: 'android';
  startupTiming: { preloadLoadedAt: number };
  [domain: string]: unknown;
}

const skeleton = {
  agent: {
    delete: notImpl('agent.delete'),
    save: notImpl('agent.save'),
  },
  annotations: {
    discussion: {
      closeArticle: notImpl('annotations.discussion.closeArticle'),
      consumeThoughtDraft: notImpl('annotations.discussion.consumeThoughtDraft'),
      findRelated: notImpl('annotations.discussion.findRelated'),
      open: notImpl('annotations.discussion.open'),
      transitionResponse: notImpl('annotations.discussion.transitionResponse'),
    },
    sedimentation: {
      commit: notImpl('annotations.sedimentation.commit'),
      open: notImpl('annotations.sedimentation.open'),
    },
  },
  app: {
    captureRegion: notImpl('app.captureRegion'),
    getInfo: notImpl('app.getInfo'),
    openUrl: notImpl('app.openUrl'),
    readPdfiumWasmUrl: notImpl('app.readPdfiumWasmUrl'),
    saveMarkdownFile: notImpl('app.saveMarkdownFile'),
  },
  appLock: {
    getStatus: notImpl('appLock.getStatus'),
    setEnabled: notImpl('appLock.setEnabled'),
    setLocked: notImpl('appLock.setLocked'),
    setPin: notImpl('appLock.setPin'),
    setShortcut: notImpl('appLock.setShortcut'),
    unlock: notImpl('appLock.unlock'),
    verifyPin: notImpl('appLock.verifyPin'),
  },
  article: {
    cancelUrlImport: notImpl('article.cancelUrlImport'),
    delete: notImpl('article.delete'),
    deleteAnnotation: notImpl('article.deleteAnnotation'),
    deleteComment: notImpl('article.deleteComment'),
    ebook: {
      importFile: notImpl('article.ebook.importFile'),
      readFile: notImpl('article.ebook.readFile'),
    },
    get: notImpl('article.get'),
    getCover: notImpl('article.getCover'),
    getSiteIcon: notImpl('article.getSiteIcon'),
    importUrl: notImpl('article.importUrl'),
    listLibrary: notImpl('article.listLibrary'),
    pdf: {
      getThumbnail: notImpl('article.pdf.getThumbnail'),
      importFile: notImpl('article.pdf.importFile'),
      readFile: notImpl('article.pdf.readFile'),
    },
    readStatsSummaries: notImpl('article.readStatsSummaries'),
    relinkSourceFile: notImpl('article.relinkSourceFile'),
    saveAnnotation: notImpl('article.saveAnnotation'),
    saveAnnotationColor: notImpl('article.saveAnnotationColor'),
    saveAnnotationDistillation: notImpl('article.saveAnnotationDistillation'),
    saveComment: notImpl('article.saveComment'),
    saveReaderChatState: notImpl('article.saveReaderChatState'),
    saveReadingProgress: notImpl('article.saveReadingProgress'),
    text: {
      commitImport: notImpl('article.text.commitImport'),
      prepareImport: notImpl('article.text.prepareImport'),
    },
    translation: {
      deleteCurrent: notImpl('article.translation.deleteCurrent'),
      getCurrent: notImpl('article.translation.getCurrent'),
      translate: notImpl('article.translation.translate'),
    },
    updateMetadata: notImpl('article.updateMetadata'),
  },
  assistant: {
    cancel: notImpl('assistant.cancel'),
    deliver: notImpl('assistant.deliver'),
    hasArticleText: notImpl('assistant.hasArticleText'),
    openModelSettings: notImpl('assistant.openModelSettings'),
    revealPassage: notImpl('assistant.revealPassage'),
    runs: notImpl('assistant.runs'),
    saveArticleText: notImpl('assistant.saveArticleText'),
  },
  data: {
    backupDatabase: notImpl('data.backupDatabase'),
    backupFullData: notImpl('data.backupFullData'),
    getPaths: notImpl('data.getPaths'),
    openPath: notImpl('data.openPath'),
    restoreDatabase: notImpl('data.restoreDatabase'),
    restoreFullData: notImpl('data.restoreFullData'),
  },
  diagnostics: {
    agentTraces: {
      clear: notImpl('diagnostics.agentTraces.clear'),
      getPath: notImpl('diagnostics.agentTraces.getPath'),
      list: notImpl('diagnostics.agentTraces.list'),
    },
    assistantExecutions: {
      getDetail: notImpl('diagnostics.assistantExecutions.getDetail'),
      list: notImpl('diagnostics.assistantExecutions.list'),
      summarize: notImpl('diagnostics.assistantExecutions.summarize'),
    },
    log: {
      clear: notImpl('diagnostics.log.clear'),
      getPath: notImpl('diagnostics.log.getPath'),
      read: notImpl('diagnostics.log.read'),
    },
    recordPerformanceTiming: notImpl('diagnostics.recordPerformanceTiming'),
  },
  library: {
    catalog: {
      list: notImpl('library.catalog.list'),
      recentReading: notImpl('library.catalog.recentReading'),
    },
    collections: {
      addMembers: notImpl('library.collections.addMembers'),
      create: notImpl('library.collections.create'),
      delete: notImpl('library.collections.delete'),
      list: notImpl('library.collections.list'),
      removeMember: notImpl('library.collections.removeMember'),
      rename: notImpl('library.collections.rename'),
    },
    distillations: {
      list: notImpl('library.distillations.list'),
    },
    pins: {
      list: notImpl('library.pins.list'),
      set: notImpl('library.pins.set'),
    },
    quickSearch: notImpl('library.quickSearch'),
  },
  provider: {
    cancelChatGptSignIn: notImpl('provider.cancelChatGptSignIn'),
    delete: notImpl('provider.delete'),
    disconnectChatGpt: notImpl('provider.disconnectChatGpt'),
    getChatGptAuthStatus: notImpl('provider.getChatGptAuthStatus'),
    getThinkingLevels: notImpl('provider.getThinkingLevels'),
    listModels: notImpl('provider.listModels'),
    readApiKey: notImpl('provider.readApiKey'),
    save: notImpl('provider.save'),
    signInChatGpt: notImpl('provider.signInChatGpt'),
    test: notImpl('provider.test'),
  },
  readingMemory: {
    confirmPrivacy: notImpl('readingMemory.confirmPrivacy'),
    index: {
      pause: notImpl('readingMemory.index.pause'),
      rebuild: notImpl('readingMemory.index.rebuild'),
      resume: notImpl('readingMemory.index.resume'),
    },
    library: {
      answer: notImpl('readingMemory.library.answer'),
      cancel: notImpl('readingMemory.library.cancel'),
      context: notImpl('readingMemory.library.context'),
      search: notImpl('readingMemory.library.search'),
    },
    model: {
      cancel: notImpl('readingMemory.model.cancel'),
      download: notImpl('readingMemory.model.download'),
      remove: notImpl('readingMemory.model.remove'),
      status: notImpl('readingMemory.model.status'),
    },
    recordUsage: notImpl('readingMemory.recordUsage'),
    relations: {
      cancel: notImpl('readingMemory.relations.cancel'),
      judge: notImpl('readingMemory.relations.judge'),
      search: notImpl('readingMemory.relations.search'),
    },
    review: {
      cancel: notImpl('readingMemory.review.cancel'),
      compareEvidence: notImpl('readingMemory.review.compareEvidence'),
      history: notImpl('readingMemory.review.history'),
      queue: notImpl('readingMemory.review.queue'),
      reveal: notImpl('readingMemory.review.reveal'),
      searchEvidence: notImpl('readingMemory.review.searchEvidence'),
      start: notImpl('readingMemory.review.start'),
      submit: notImpl('readingMemory.review.submit'),
    },
  },
  store: {
    getStateResult: notImpl('store.getStateResult'),
    saveSettings: notImpl('store.saveSettings'),
    saveUser: notImpl('store.saveUser'),
  },
  updates: {
    check: notImpl('updates.check'),
    download: notImpl('updates.download'),
    getReleaseNote: notImpl('updates.getReleaseNote'),
    getStatus: notImpl('updates.getStatus'),
    install: notImpl('updates.install'),
    simulateAvailable: notImpl('updates.simulateAvailable'),
  },
  weRead: {
    clearWebLogin: notImpl('weRead.clearWebLogin'),
    closeReader: notImpl('weRead.closeReader'),
    getBook: notImpl('weRead.getBook'),
    getReadingStats: notImpl('weRead.getReadingStats'),
    getSettings: notImpl('weRead.getSettings'),
    getState: notImpl('weRead.getState'),
    getWebLogin: notImpl('weRead.getWebLogin'),
    open: notImpl('weRead.open'),
    queryReadingStats: notImpl('weRead.queryReadingStats'),
    readApiKey: notImpl('weRead.readApiKey'),
    saveSettings: notImpl('weRead.saveSettings'),
    setReaderBounds: notImpl('weRead.setReaderBounds'),
    sync: notImpl('weRead.sync'),
    syncBook: notImpl('weRead.syncBook'),
    test: notImpl('weRead.test'),
    turnReaderPage: notImpl('weRead.turnReaderPage'),
  },
};

// ---- implemented subset (overrides) -------------------------------------
async function importPdfFile(file: File): Promise<BookRecord> {
  const { getDocument } = await import('pdfjs-dist');
  // Validate + page count via a Blob URL with range requests, so a large
  // PDF (50MB+) is not fully copied/parsed at import time. Only the
  // header/xref is read here; pages load lazily in the reader.
  const url = URL.createObjectURL(file);
  let pageCount: number;
  try {
    const doc = await getDocument({
      url, standardFontDataUrl: 'standard_fonts/', rangeChunkSize: 1024 * 1024,
    }).promise;
    pageCount = doc.numPages;
    await doc.destroy();
  } finally {
    URL.revokeObjectURL(url);
  }
  const data = await file.arrayBuffer();
  const book: BookRecord = {
    id: uid(), title: file.name.replace(/\.pdf$/i, ''), format: 'pdf',
    size: file.size, pageCount, lastPage: 1,
    addedAt: Date.now(), updatedAt: Date.now(), data,
  };
  await putBook(book);
  return book;
}

export function createAndroidDesktopApi(): AndroidDesktopApi {
  const api = skeleton as unknown as Record<string, Record<string, unknown>>;
  const article = api.article as unknown as Record<string, unknown> & { pdf: Record<string, unknown> };
  article.pdf.importFile = importPdfFile;
  article.pdf.readFile = async (id: string) => {
    const book = await getBook(id);
    if (!book) throw new Error('书籍不存在');
    return book;
  };
  article.listLibrary = async () => listBooks();
  article.get = async (id: string) => getBook(id);
  article.delete = async (id: string) => deleteBook(id);
  article.saveReadingProgress = async (id: string, page: number) => {
    const book = await getBook(id);
    if (book) { book.lastPage = page; book.updatedAt = Date.now(); await putBook(book); }
  };
  // Annotations: ink strokes + highlights share the desktop annotation
  // concept; payloads keep page + normalized geometry anchors.
  article.saveAnnotation = async (a: { kind: 'ink' | 'highlight'; payload: never }) => {
    if (a.kind === 'ink') return putStroke(a.payload);
    return putHighlight(a.payload);
  };
  article.deleteAnnotation = async (a: { kind: 'ink' | 'highlight'; id: string }) => {
    if (a.kind === 'ink') return deleteStroke(a.id);
    return deleteHighlight(a.id);
  };
  (api as Record<string, unknown>).ink = { getStrokes, putStroke, deleteStroke };
  (api as Record<string, unknown>).highlights = { getHighlights, putHighlight, deleteHighlight };

  const store = api.store as Record<string, unknown>;
  store.getStateResult = async () => ({
    ok: true,
    store: JSON.parse(localStorage.getItem('yomitomo-settings') || '{}'),
  });
  store.saveSettings = async (settings: unknown) => {
    localStorage.setItem('yomitomo-settings', JSON.stringify(settings));
  };
  store.onUpdated = noopEvent;

  const app = api.app as Record<string, unknown>;
  app.getInfo = async () => ({ platform: 'android', version: '0.1.0-android' });
  app.openUrl = async (url: string) => { window.open(url, '_blank'); };
  app.showMainWindow = () => undefined;
  app.onMenuCommand = noopEvent;

  // EPUB import + web article import (shell reader renders both).
  const ebook = article.ebook as Record<string, unknown>;
  ebook.importFile = async (file: File): Promise<BookRecord> => {
    const data = await file.arrayBuffer();
    const epub = await parseEpub(data);
    const book: BookRecord = {
      id: uid(), title: epub.title, author: epub.author, format: 'epub',
      size: file.size, pageCount: epub.chapters.length, lastPage: 1,
      addedAt: Date.now(), updatedAt: Date.now(), data,
    };
    epub.dispose();
    await putBook(book);
    return book;
  };
  ebook.readFile = async (id: string) => getBook(id);
  article.importUrl = async (url: string): Promise<BookRecord> => {
    const extracted = await importArticleUrl(url);
    const book: BookRecord = {
      id: uid(), title: extracted.title, author: extracted.author, format: 'article',
      size: new Blob([extracted.contentHtml]).size, pageCount: 1, lastPage: 1,
      sourceUrl: extracted.sourceUrl, addedAt: Date.now(), updatedAt: Date.now(),
      data: new ArrayBuffer(0), contentHtml: extracted.contentHtml,
    };
    await putBook(book);
    return book;
  };
  article.readStatsSummaries = async () => listStats();

  // AI provider settings (OpenAI-compatible). ChatGPT OAuth stays
  // not-implemented; API-key providers work.
  const provider = api.provider as Record<string, unknown>;
  provider.save = async (p: ProviderSettings) => saveProvider(p);
  provider.readApiKey = async () => loadProvider().apiKey;
  provider.test = async () => testProvider();
  provider.listModels = async () => listModels();

  // Backup / restore as JSON (merge import, never deletes).
  const data = api.data as Record<string, unknown>;
  data.backupFullData = async (includeFiles = false) => exportBackup(Boolean(includeFiles));
  data.backupDatabase = async () => exportBackup(false);
  data.restoreFullData = async (file: BackupFile) => importBackup(file);
  data.restoreDatabase = async (file: BackupFile) => importBackup(file);

  const library = api.library as Record<string, Record<string, unknown>> & { quickSearch: unknown };
  library.distillations.list = async () => listDistillations();
  library.quickSearch = async (query: string) => {
    const q = String(query ?? '').trim();
    if (!q) return [];
    const [highlights, distillations] = await Promise.all([getAllHighlights(), listDistillations()]);
    return [
      ...highlights.filter((h) => h.text.includes(q) || h.thought?.includes(q))
        .map((h) => ({ kind: 'highlight', id: h.id, bookId: h.bookId, text: h.text })),
      ...distillations.filter((d) => d.title.includes(q) || d.body.includes(q))
        .map((d) => ({ kind: 'distillation', id: d.id, text: d.title })),
    ];
  };

  // Reading memory: keyword fallback now; embedding model is a later
  // prototype (see README). Search must work without AI (product red line).
  const readingMemory = api.readingMemory as Record<string, Record<string, unknown>>;
  readingMemory.library.search = library.quickSearch as Record<string, unknown>;

  // WeRead sync via official Gateway API (user's own key, local only).
  const weRead = api.weRead as Record<string, unknown>;
  weRead.getSettings = async () => ({
    configured: Boolean(loadWeReadKey()),
    apiKey: loadWeReadKey(),
    lastSyncAt: loadSyncState().lastSyncAt,
    message: loadSyncState().lastError || loadSyncState().lastResult,
  });
  weRead.saveSettings = async (s: { apiKey?: string }) => saveWeReadKey((s.apiKey ?? '').trim());
  weRead.readApiKey = async () => loadWeReadKey();
  weRead.test = async (apiKey?: string) => {
    await testWeReadKey((apiKey ?? loadWeReadKey()).trim());
    return { ok: true, message: 'OK' };
  };
  weRead.sync = async () => syncWeRead();
  weRead.syncBook = async () => syncWeRead(undefined, true);
  weRead.getState = async () => ({
    ...loadSyncState(),
    configured: Boolean(loadWeReadKey()),
    stats: loadWeReadStats(),
  });
  weRead.getBook = async (bookId: string) => getBook(wereadLocalId(bookId));
  weRead.getReadingStats = async () => loadWeReadStats();
  weRead.queryReadingStats = async (mode = 'overall') => fetchWeReadStats(String(mode));
  weRead.open = async (bookId: string) => { window.location.href = wereadOpenUrl(bookId); };
  // In-app web reader degrades to the WeRead app / external browser.
  weRead.closeReader = async () => undefined;
  weRead.setReaderBounds = async () => undefined;
  weRead.turnReaderPage = async () => undefined;

  const annotations = api.annotations as Record<string, unknown>;
  annotations.onDiscussionWindowState = noopEvent;
  annotations.onDistillationCommitted = noopEvent;
  annotations.onWindowClosing = noopEvent;
  (api.updates as Record<string, unknown>).onStatus = noopEvent;
  article.onPatched = noopEvent;
  (api.assistant as Record<string, unknown>).onRun = noopEvent;
  (api.assistant as Record<string, unknown>).onRevealPassage = noopEvent;
  (api.weRead as Record<string, unknown>).onStateUpdated = noopEvent;

  return {
    platform: 'android',
    startupTiming: { preloadLoadedAt: performance.now() },
    ...api,
  } as AndroidDesktopApi;
}

/** Install under the same global the desktop renderer expects. */
export function installAndroidDesktopApi(): AndroidDesktopApi {
  const api = createAndroidDesktopApi();
  (globalThis as Record<string, unknown>).yomitomoDesktop = api;
  return api;
}

