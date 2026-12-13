// Local-first storage. IndexedDB persists in the Android WebView; schema
// mirrors the desktop concepts (book / annotation / comment / distillation)
// so a later move to @capacitor-community/sqlite is a storage-layer swap,
// not a data-model change.

export type BookFormat = 'pdf' | 'epub' | 'article' | 'weread';

export interface WeReadMeta {
  bookId: string;
  cover?: string;
  intro?: string;
  /** 0..100 */
  readingProgress: number;
  noteCount: number;
  reviewCount: number;
  /** Notebook sort cursor; doubles as the incremental-sync change marker. */
  sort?: number;
  readingTime?: number;
  lastReadAt?: number;
  chapters: { chapterUid: number; chapterIdx: number; title: string }[];
  syncedAt: number;
}

export interface BookRecord {
  id: string;
  title: string;
  author?: string;
  format: BookFormat;
  size: number;
  /** PDF pages, or EPUB chapters, or 1 for an article. */
  pageCount: number;
  /** 1-based PDF page / EPUB chapter index+1. */
  lastPage: number;
  /** Scroll fraction 0..1 within the current chapter (EPUB/article). */
  lastScroll?: number;
  sourceUrl?: string;
  addedAt: number;
  updatedAt: number;
  /** Original file bytes (PDF/EPUB). Articles store extracted HTML instead. */
  data: ArrayBuffer;
  /** Extracted article HTML (format==='article'). */
  contentHtml?: string;
  /** Present for format==='weread' (remote book, no local file). */
  weread?: WeReadMeta;
}

export interface InkPoint {
  x: number; // normalized 0..1 within the page
  y: number;
  p: number; // pressure 0..1
  tiltX?: number;
  tiltY?: number;
}

export interface InkStroke {
  id: string;
  bookId: string;
  page: number; // 1-based
  color: string;
  width: number; // base width in CSS px at page width 1000
  points: InkPoint[];
  createdAt: number;
}

export interface Highlight {
  id: string;
  bookId: string;
  /** PDF page (1-based) or EPUB chapter index (0-based); 0 for articles. */
  page: number;
  text: string;
  color: string;
  /** Normalized rects within the PDF page; empty for reflowable text. */
  rects: { x: number; y: number; w: number; h: number }[];
  /** Reflowable anchor: quote plus surrounding context, mirroring the
   * desktop TextAnchor idea (packages/shared) so highlights survive
   * font-size changes. */
  anchor?: { quote: string; prefix: string; suffix: string };
  /** User's own thought, stored verbatim — never rewritten by AI. */
  thought?: string;
  createdAt: number;
  /** 'weread' for synced annotations (upserted by deterministic id). */
  source?: 'weread';
  chapterTitle?: string;
}

export interface CommentRecord {
  id: string;
  bookId: string;
  /** Highlight the thread hangs off; '' for a whole-book question. */
  highlightId: string;
  role: 'user' | 'assistant';
  /** 'tutu' = 桥接通道的土土回复；缺省为模型助手。 */
  author?: 'tutu';
  text: string;
  createdAt: number;
}

export interface Distillation {
  id: string;
  title: string;
  body: string;
  sourceBookId: string;
  sourceTitle: string;
  highlightIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface ReadingStat {
  /** `${bookId}|${yyyy-mm-dd}` */
  id: string;
  bookId: string;
  date: string;
  seconds: number;
  pagesTurned: number;
}

const DB_NAME = 'yomitomo-android';
const DB_VERSION = 2;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('ink_strokes')) {
        const s = db.createObjectStore('ink_strokes', { keyPath: 'id' });
        s.createIndex('bookPage', ['bookId', 'page']);
        s.createIndex('bookId', 'bookId');
      } else {
        const s = req.transaction!.objectStore('ink_strokes');
        if (!s.indexNames.contains('bookId')) s.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains('highlights')) {
        const s = db.createObjectStore('highlights', { keyPath: 'id' });
        s.createIndex('bookPage', ['bookId', 'page']);
        s.createIndex('bookId', 'bookId');
      } else {
        const s = req.transaction!.objectStore('highlights');
        if (!s.indexNames.contains('bookId')) s.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains('comments')) {
        const s = db.createObjectStore('comments', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
        s.createIndex('highlightId', 'highlightId');
      }
      if (!db.objectStoreNames.contains('distillations')) {
        db.createObjectStore('distillations', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('stats')) {
        const s = db.createObjectStore('stats', { keyPath: 'id' });
        s.createIndex('bookId', 'bookId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    t.oncomplete = () => db.close();
  });
}

async function byIndex<T>(store: string, index: string, key: IDBValidKey | IDBKeyRange): Promise<T[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readonly');
    const req = t.objectStore(store).index(index).getAll(key);
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
    t.oncomplete = () => db.close();
  });
}

async function deleteByIndex(store: string, index: string, key: IDBValidKey | IDBKeyRange): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    const req = t.objectStore(store).index(index).openCursor(key);
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
    t.oncomplete = () => { db.close(); resolve(); };
    t.onerror = () => reject(t.error);
  });
}

export const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

// ------------------------------------------------------------------ books
export async function listBooks(): Promise<Omit<BookRecord, 'data'>[]> {
  const all = await tx<BookRecord[]>('books', 'readonly', (s) => s.getAll() as IDBRequest<BookRecord[]>);
  return all
    .map(({ data: _data, ...rest }) => rest)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export const getBook = (id: string) => tx<BookRecord | undefined>('books', 'readonly', (s) => s.get(id));
export const putBook = (book: BookRecord) => tx('books', 'readwrite', (s) => s.put(book));
export async function deleteBook(id: string): Promise<void> {
  await tx('books', 'readwrite', (s) => s.delete(id));
  await deleteByIndex('ink_strokes', 'bookPage', IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
  await deleteByIndex('highlights', 'bookId', id);
  await deleteByIndex('comments', 'bookId', id);
  await deleteByIndex('stats', 'bookId', id);
  // Distillations survive book deletion (they carry a source-title snapshot).
}

// ------------------------------------------------------------- annotations
export const getStrokes = (bookId: string, page: number) =>
  byIndex<InkStroke>('ink_strokes', 'bookPage', IDBKeyRange.only([bookId, page]));
export const getAllStrokes = (bookId: string) => byIndex<InkStroke>('ink_strokes', 'bookId', bookId);
export const putStroke = (s: InkStroke) => tx('ink_strokes', 'readwrite', (o) => o.put(s));
export const deleteStroke = (id: string) => tx('ink_strokes', 'readwrite', (o) => o.delete(id));

export const getHighlights = (bookId: string, page: number) =>
  byIndex<Highlight>('highlights', 'bookPage', IDBKeyRange.only([bookId, page]));
export const getBookHighlights = async (bookId: string) =>
  (await byIndex<Highlight>('highlights', 'bookId', bookId)).sort((a, b) => a.createdAt - b.createdAt);
export const getAllHighlights = () =>
  tx<Highlight[]>('highlights', 'readonly', (s) => s.getAll() as IDBRequest<Highlight[]>);
export const putHighlight = (h: Highlight) => tx('highlights', 'readwrite', (o) => o.put(h));
export const deleteHighlight = (id: string) => tx('highlights', 'readwrite', (o) => o.delete(id));

// ---------------------------------------------------------------- comments
export const getComments = async (bookId: string) =>
  (await byIndex<CommentRecord>('comments', 'bookId', bookId)).sort((a, b) => a.createdAt - b.createdAt);
export const putComment = (c: CommentRecord) => tx('comments', 'readwrite', (o) => o.put(c));
export const deleteComment = (id: string) => tx('comments', 'readwrite', (o) => o.delete(id));

// ------------------------------------------------------------ distillations
export const listDistillations = async () =>
  (await tx<Distillation[]>('distillations', 'readonly', (s) => s.getAll() as IDBRequest<Distillation[]>))
    .sort((a, b) => b.updatedAt - a.updatedAt);
export const putDistillation = (d: Distillation) => tx('distillations', 'readwrite', (o) => o.put(d));
export const deleteDistillation = (id: string) => tx('distillations', 'readwrite', (o) => o.delete(id));

// ------------------------------------------------------------------- stats
export async function addReadingStat(bookId: string, seconds: number, pagesTurned: number): Promise<void> {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const id = `${bookId}|${date}`;
  const existing = await tx<ReadingStat | undefined>('stats', 'readonly', (s) => s.get(id));
  await tx('stats', 'readwrite', (s) => s.put({
    id, bookId, date,
    seconds: (existing?.seconds ?? 0) + seconds,
    pagesTurned: (existing?.pagesTurned ?? 0) + pagesTurned,
  } satisfies ReadingStat));
}
export const putReadingStat = (r: ReadingStat) => tx('stats', 'readwrite', (o) => o.put(r));
export const listStats = () =>
  tx<ReadingStat[]>('stats', 'readonly', (s) => s.getAll() as IDBRequest<ReadingStat[]>);

// ------------------------------------------------------------------ backup
export interface BackupFile {
  app: 'yomitomo-android';
  version: 1;
  exportedAt: number;
  includeFiles: boolean;
  books: (Omit<BookRecord, 'data'> & { dataBase64?: string })[];
  highlights: Highlight[];
  strokes: InkStroke[];
  comments: CommentRecord[];
  distillations: Distillation[];
  stats: ReadingStat[];
}

function bufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function base64ToBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export async function exportBackup(includeFiles: boolean): Promise<BackupFile> {
  const books = await tx<BookRecord[]>('books', 'readonly', (s) => s.getAll() as IDBRequest<BookRecord[]>);
  const [highlights, comments, distillations, stats] = await Promise.all([
    getAllHighlights(),
    tx<CommentRecord[]>('comments', 'readonly', (s) => s.getAll() as IDBRequest<CommentRecord[]>),
    listDistillations(),
    listStats(),
  ]);
  const strokes: InkStroke[] = [];
  for (const b of books) strokes.push(...await getAllStrokes(b.id));
  return {
    app: 'yomitomo-android', version: 1, exportedAt: Date.now(), includeFiles,
    books: books.map(({ data, ...rest }) => ({
      ...rest,
      ...(includeFiles && data.byteLength ? { dataBase64: bufferToBase64(data) } : {}),
    })),
    highlights, strokes, comments, distillations, stats,
  };
}

/** Merge-import: same-id records are overwritten, nothing is deleted. */
export async function importBackup(file: BackupFile): Promise<{ books: number; annotations: number }> {
  if (file.app !== 'yomitomo-android') throw new Error('不是 Yomitomo 安卓版备份文件');
  let annotations = 0;
  for (const b of file.books ?? []) {
    const { dataBase64, ...rest } = b;
    const existing = await getBook(b.id);
    await putBook({
      ...rest,
      data: dataBase64 ? base64ToBuffer(dataBase64) : (existing?.data ?? new ArrayBuffer(0)),
    });
  }
  for (const h of file.highlights ?? []) { await putHighlight(h); annotations++; }
  for (const s of file.strokes ?? []) { await putStroke(s); annotations++; }
  for (const c of file.comments ?? []) await putComment(c);
  for (const d of file.distillations ?? []) await putDistillation(d);
  for (const s of file.stats ?? []) await tx('stats', 'readwrite', (o) => o.put(s));
  return { books: file.books?.length ?? 0, annotations };
}
