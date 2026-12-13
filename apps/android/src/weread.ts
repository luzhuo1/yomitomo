// WeRead sync via the official Gateway API, using the user's own API key
// (wrk-…). Protocol mirrors the desktop client
// (apps/desktop/src/main/weread/weread-client.ts): POST
// https://i.weread.qq.com/api/agent/gateway with
// { api_name, skill_version, ...params } and Bearer auth.
// Requests go through CapacitorHttp on device to bypass WebView CORS.
// The key lives only in localStorage on this device and is never included
// in backup exports. Sync is user-triggered only.

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import {
  getBook, putBook, listBooks, getBookHighlights, putHighlight, deleteHighlight,
  putReadingStat, type BookRecord, type Highlight,
} from './db';

const GATEWAY_URL = 'https://i.weread.qq.com/api/agent/gateway';
let skillVersion = '1.0.5'; // WEREAD_SKILL_VERSION in desktop weread-protocol.ts
const KEY_STORAGE = 'weread-api-key';
const STATE_STORAGE = 'weread-sync-state';
const STATS_STORAGE = 'weread-reading-stats';

export const loadWeReadKey = () => localStorage.getItem(KEY_STORAGE) || '';
export function saveWeReadKey(key: string): void {
  if (key) localStorage.setItem(KEY_STORAGE, key);
  else localStorage.removeItem(KEY_STORAGE);
}

export interface WeReadSyncState {
  lastSyncAt?: number;
  lastResult?: string;
  lastError?: string;
}
export const loadSyncState = (): WeReadSyncState => {
  try { return JSON.parse(localStorage.getItem(STATE_STORAGE) || '{}') as WeReadSyncState; }
  catch { return {}; }
};
function saveSyncState(patch: WeReadSyncState): WeReadSyncState {
  const next = { ...loadSyncState(), ...patch };
  localStorage.setItem(STATE_STORAGE, JSON.stringify(next));
  return next;
}

export interface WeReadStatsSnapshot {
  totalReadTime: number; // seconds
  readDays?: number;
  dayAverageReadTime?: number;
  fetchedAt: number;
}
export const loadWeReadStats = (): WeReadStatsSnapshot | null => {
  try { return JSON.parse(localStorage.getItem(STATS_STORAGE) || 'null') as WeReadStatsSnapshot | null; }
  catch { return null; }
};

// ------------------------------------------------------------ gateway call
type GatewayResponse = Record<string, unknown>;

async function postGateway(apiKey: string, apiName: string, params: Record<string, unknown>, version: string): Promise<GatewayResponse> {
  const body = { api_name: apiName, skill_version: version, ...params };
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  let status: number;
  let data: unknown;
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.post({ url: GATEWAY_URL, headers, data: body });
    status = res.status;
    data = typeof res.data === 'string' ? safeJson(res.data) : res.data;
  } else {
    const res = await fetch(GATEWAY_URL, { method: 'POST', headers, body: JSON.stringify(body) });
    status = res.status;
    data = safeJson(await res.text());
  }
  if (status >= 400) throw new Error(`微信读书请求失败：HTTP ${status}`);
  if (!data || typeof data !== 'object') throw new Error('微信读书返回了无法解析的数据');
  return data as GatewayResponse;
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

async function request(apiKey: string, apiName: string, params: Record<string, unknown> = {}): Promise<GatewayResponse> {
  if (!apiKey) throw new Error('先填写微信读书 API Key');
  let data = await postGateway(apiKey, apiName, params, skillVersion);
  const upgrade = isRecord(data.upgrade_info) ? data.upgrade_info : undefined;
  const latest = typeof upgrade?.latest_version === 'string' ? upgrade.latest_version : '';
  if (latest && latest !== skillVersion) {
    skillVersion = latest;
    data = await postGateway(apiKey, apiName, params, latest);
  }
  const upgrade2 = isRecord(data.upgrade_info) ? data.upgrade_info : undefined;
  if (upgrade2 && !latest) {
    throw new Error(typeof upgrade2.message === 'string' && upgrade2.message
      ? upgrade2.message : '微信读书接口版本需要升级');
  }
  const errcode = num(data.errcode);
  if (errcode) {
    const msg = typeof data.errmsg === 'string' && data.errmsg ? data.errmsg : `错误码 ${errcode}`;
    throw new Error(`微信读书：${msg}${errcode === -2013 || /key|auth|token|鉴权/i.test(msg) ? '（API Key 可能无效或已过期，重新获取一个再试）' : ''}`);
  }
  return data;
}

// --------------------------------------------------------------- parsing
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const optNum = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const objArray = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter(isRecord) : [];

export interface WeReadNotebookBook {
  bookId: string; title: string; author?: string; cover?: string; intro?: string;
  reviewCount: number; noteCount: number; bookmarkCount: number;
  readingProgress: number; sort?: number;
}

function notebookBook(item: Record<string, unknown>): WeReadNotebookBook {
  const book = isRecord(item.book) ? item.book : item;
  return {
    bookId: str(item.bookId) || str(book.bookId),
    title: str(book.title) || '未命名书籍',
    author: str(book.author) || undefined,
    cover: str(book.cover) || undefined,
    intro: str(book.intro) || undefined,
    reviewCount: num(item.reviewCount),
    noteCount: num(item.noteCount),
    bookmarkCount: num(item.bookmarkCount),
    readingProgress: num(item.readingProgress),
    sort: optNum(item.sort),
  };
}

async function fetchNotebooks(apiKey: string): Promise<WeReadNotebookBook[]> {
  const books: WeReadNotebookBook[] = [];
  const seen = new Set<string>();
  let lastSort: number | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await request(apiKey, '/user/notebooks', {
      count: 100, ...(lastSort === undefined ? {} : { lastSort }),
    });
    const items = objArray(res.books);
    for (const item of items) {
      const book = notebookBook(item);
      if (!book.bookId || seen.has(book.bookId)) continue;
      seen.add(book.bookId);
      books.push(book);
    }
    if (res.hasMore !== 1) return books;
    const next = items.length ? optNum(items[items.length - 1].sort) : undefined;
    if (next === undefined || next === lastSort) return books;
    lastSort = next;
  }
  return books;
}

interface RemoteHighlight {
  bookmarkId: string; chapterUid: number; range?: string; markText: string;
  colorStyle?: number; createTime: number;
}
interface RemoteThought {
  reviewId: string; chapterUid?: number; chapterName?: string; range?: string;
  abstract?: string; content: string; createTime: number;
}

async function fetchThoughts(apiKey: string, bookId: string): Promise<RemoteThought[]> {
  const thoughts: RemoteThought[] = [];
  let synckey: number | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await request(apiKey, '/review/list/mine', {
      bookid: bookId, count: 100, ...(synckey === undefined ? {} : { synckey }),
    });
    for (const item of objArray(res.reviews)) {
      const review = isRecord(item.review) ? item.review : item;
      thoughts.push({
        reviewId: str(review.reviewId) || str(item.reviewId),
        chapterUid: optNum(review.chapterUid),
        chapterName: str(review.chapterName) || undefined,
        range: str(review.range) || undefined,
        abstract: str(review.abstract) || undefined,
        content: str(review.content) || str(review.htmlContent),
        createTime: num(review.createTime),
      });
    }
    if (res.hasMore !== 1) return thoughts;
    const next = optNum(res.synckey);
    if (next === undefined || next === synckey) return thoughts;
    synckey = next;
  }
  return thoughts;
}

export interface WeReadBookDetail {
  chapters: { chapterUid: number; chapterIdx: number; title: string }[];
  highlights: RemoteHighlight[];
  thoughts: RemoteThought[];
  readingProgress: number;
  readingTime?: number;
  lastReadAt?: number;
}

async function fetchBookDetail(apiKey: string, bookId: string): Promise<WeReadBookDetail> {
  const [chaptersRes, progressRes, bookmarksRes, thoughts] = await Promise.all([
    request(apiKey, '/book/chapterinfo', { bookId }),
    request(apiKey, '/book/getprogress', { bookId }),
    request(apiKey, '/book/bookmarklist', { bookId }),
    fetchThoughts(apiKey, bookId),
  ]);
  const chapters = objArray(chaptersRes.chapters).map((c) => ({
    chapterUid: num(c.chapterUid),
    chapterIdx: num(c.chapterIdx),
    title: str(c.title) || '未命名章节',
  }));
  const highlights = objArray(bookmarksRes.updated)
    .map((item) => ({
      bookmarkId: str(item.bookmarkId) || `${bookId}:${num(item.chapterUid)}:${str(item.range)}`,
      chapterUid: num(item.chapterUid),
      range: str(item.range) || undefined,
      markText: str(item.markText),
      colorStyle: optNum(item.colorStyle),
      createTime: num(item.createTime),
    }))
    .filter((h) => h.chapterUid && h.range && h.markText.trim());
  const progress = isRecord(progressRes.book) ? progressRes.book : {};
  return {
    chapters,
    highlights,
    thoughts: thoughts.filter((t) => t.abstract?.trim() || t.content.trim()),
    readingProgress: num(progress.progress),
    readingTime: optNum(progress.readingTime),
    lastReadAt: optNum(progress.updateTime),
  };
}

// ------------------------------------------------------------------ sync
export const wereadLocalId = (bookId: string) => `weread:${bookId}`;

const COLOR_STYLES = [
  'rgba(250,204,21,0.55)', 'rgba(248,113,113,0.45)', 'rgba(96,165,250,0.45)',
  'rgba(52,211,153,0.45)', 'rgba(192,132,252,0.45)',
];

export async function testWeReadKey(apiKey: string): Promise<void> {
  await request(apiKey, '/user/notebooks', { count: 1 });
}

export interface SyncReport {
  booksTotal: number;
  booksUpdated: number;
  booksSkipped: number;
  highlights: number;
  thoughts: number;
  message: string;
}

export async function syncWeRead(
  onProgress?: (text: string) => void,
  force = false,
): Promise<SyncReport> {
  const apiKey = loadWeReadKey();
  if (!apiKey) throw new Error('先填写微信读书 API Key');
  try {
    onProgress?.('正在拉取微信读书书架…');
    const notebooks = await fetchNotebooks(apiKey);
    const existing = new Map((await listBooks()).map((b) => [b.id, b]));
    let updated = 0;
    let skipped = 0;
    let highlightCount = 0;
    let thoughtCount = 0;

    for (const [i, nb] of notebooks.entries()) {
      const localId = wereadLocalId(nb.bookId);
      const prev = existing.get(localId);
      const unchanged = !force && prev?.weread
        && prev.weread.sort === nb.sort
        && prev.weread.noteCount === nb.noteCount
        && prev.weread.reviewCount === nb.reviewCount;
      if (unchanged) { skipped++; continue; }

      onProgress?.(`同步《${nb.title}》（${i + 1}/${notebooks.length}）…`);
      const detail = await fetchBookDetail(apiKey, nb.bookId);
      const chapterTitle = new Map(detail.chapters.map((c) => [c.chapterUid, c.title]));
      const chapterIdx = new Map(detail.chapters.map((c) => [c.chapterUid, c.chapterIdx]));
      const now = Date.now();
      const book: BookRecord = {
        id: localId,
        title: nb.title,
        author: nb.author,
        format: 'weread',
        size: 0,
        pageCount: detail.chapters.length,
        lastPage: Math.max(1, Math.round((detail.readingProgress / 100) * Math.max(1, detail.chapters.length))),
        addedAt: prev?.addedAt ?? now,
        updatedAt: now,
        data: new ArrayBuffer(0),
        weread: {
          bookId: nb.bookId,
          cover: nb.cover,
          intro: nb.intro,
          readingProgress: detail.readingProgress || nb.readingProgress,
          noteCount: detail.highlights.length,
          reviewCount: detail.thoughts.length,
          sort: nb.sort,
          readingTime: detail.readingTime,
          lastReadAt: detail.lastReadAt,
          chapters: detail.chapters,
          syncedAt: now,
        },
      };
      await putBook(book);

      // Highlights + thoughts -> local annotation model, deterministic ids
      // so re-sync upserts instead of duplicating. Thoughts attach to the
      // highlight at the same chapter+range; standalone thoughts become
      // their own annotation carrying the quoted abstract.
      const localBefore = new Map((await getBookHighlights(localId)).map((h) => [h.id, h]));
      const seenIds = new Set<string>();
      const thoughtByAnchor = new Map<string, RemoteThought>();
      const standalone: RemoteThought[] = [];
      for (const t of detail.thoughts) {
        if (t.chapterUid !== undefined && t.range) thoughtByAnchor.set(`${t.chapterUid}:${t.range}`, t);
        else standalone.push(t);
      }
      for (const h of detail.highlights) {
        const id = `weread-hl:${h.bookmarkId}`;
        seenIds.add(id);
        const thought = thoughtByAnchor.get(`${h.chapterUid}:${h.range}`);
        if (thought) thoughtByAnchor.delete(`${h.chapterUid}:${h.range}`);
        const prevHl = localBefore.get(id);
        await putHighlight({
          id,
          bookId: localId,
          page: chapterIdx.get(h.chapterUid) ?? 0,
          text: h.markText,
          color: COLOR_STYLES[(h.colorStyle ?? 0) % COLOR_STYLES.length],
          rects: [],
          anchor: { quote: h.markText, prefix: '', suffix: '' },
          // Remote thought wins; keep a purely local thought if remote has none.
          thought: thought?.content || prevHl?.thought,
          createdAt: h.createTime ? h.createTime * 1000 : now,
          source: 'weread',
          chapterTitle: chapterTitle.get(h.chapterUid),
        } satisfies Highlight);
        highlightCount++;
      }
      for (const t of [...thoughtByAnchor.values(), ...standalone]) {
        const id = `weread-th:${t.reviewId || `${nb.bookId}:${t.chapterUid}:${t.range}`}`;
        seenIds.add(id);
        await putHighlight({
          id,
          bookId: localId,
          page: t.chapterUid !== undefined ? (chapterIdx.get(t.chapterUid) ?? 0) : 0,
          text: t.abstract || t.content,
          color: COLOR_STYLES[0],
          rects: [],
          anchor: { quote: t.abstract || t.content, prefix: '', suffix: '' },
          thought: t.abstract ? t.content : undefined,
          createdAt: t.createTime ? t.createTime * 1000 : now,
          source: 'weread',
          chapterTitle: t.chapterName
            || (t.chapterUid !== undefined ? chapterTitle.get(t.chapterUid) : undefined),
        } satisfies Highlight);
        thoughtCount++;
      }
      // Remove weread annotations deleted on the WeRead side; local ones stay.
      for (const old of localBefore.values()) {
        if (old.source === 'weread' && !seenIds.has(old.id)) await deleteHighlight(old.id);
      }
      updated++;
    }

    onProgress?.('同步阅读统计…');
    await syncReadingStats(apiKey).catch(() => undefined); // stats failure must not fail the sync

    const message = `同步完成：书架 ${notebooks.length} 本，更新 ${updated} 本`
      + `${skipped ? `，无变化跳过 ${skipped} 本` : ''}，划线 ${highlightCount} 条，想法 ${thoughtCount} 条`;
    saveSyncState({ lastSyncAt: Date.now(), lastResult: message, lastError: undefined });
    onProgress?.(message);
    return {
      booksTotal: notebooks.length, booksUpdated: updated, booksSkipped: skipped,
      highlights: highlightCount, thoughts: thoughtCount, message,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    saveSyncState({ lastError: message });
    throw err;
  }
}

async function syncReadingStats(apiKey: string): Promise<void> {
  const res = await request(apiKey, '/readdata/detail', { mode: 'overall' });
  const snapshot: WeReadStatsSnapshot = {
    totalReadTime: num(res.totalReadTime),
    readDays: optNum(res.readDays),
    dayAverageReadTime: optNum(res.dayAverageReadTime),
    fetchedAt: Date.now(),
  };
  localStorage.setItem(STATS_STORAGE, JSON.stringify(snapshot));
  // readTimes: { "<dayStartUnixSeconds>": seconds } -> daily local stats.
  if (isRecord(res.readTimes)) {
    for (const [key, value] of Object.entries(res.readTimes)) {
      const seconds = num(value);
      const ts = num(key);
      if (!seconds || !ts) continue;
      const d = new Date(ts * 1000);
      const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      await putReadingStat({
        id: `weread-total|${date}`, bookId: 'weread-total', date,
        seconds, pagesTurned: 0,
      });
    }
  }
}

export async function fetchWeReadStats(mode: string): Promise<GatewayResponse> {
  return request(loadWeReadKey(), '/readdata/detail', { mode });
}

export function wereadOpenUrl(bookId: string): string {
  return `weread://reading?bId=${encodeURIComponent(bookId)}`;
}
