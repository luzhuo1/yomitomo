// Local-first storage. MVP uses IndexedDB (persists in the Android WebView);
// schema mirrors the desktop concepts (book / annotation) so a later move to
// @capacitor-community/sqlite is a storage-layer swap, not a data-model change.

export interface BookRecord {
  id: string;
  title: string;
  format: 'pdf';
  size: number;
  pageCount: number;
  lastPage: number; // 1-based reading progress
  addedAt: number;
  updatedAt: number;
  data: ArrayBuffer;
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
  page: number;
  text: string;
  color: string;
  // normalized rects within the page
  rects: { x: number; y: number; w: number; h: number }[];
  createdAt: number;
}

const DB_NAME = 'yomitomo-android';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('books', { keyPath: 'id' });
      const strokes = db.createObjectStore('ink_strokes', { keyPath: 'id' });
      strokes.createIndex('bookPage', ['bookId', 'page']);
      const highlights = db.createObjectStore('highlights', { keyPath: 'id' });
      highlights.createIndex('bookPage', ['bookId', 'page']);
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

export const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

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
  for (const store of ['ink_strokes', 'highlights']) {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(store, 'readwrite');
      const idx = t.objectStore(store).index('bookPage');
      const req = idx.openCursor(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
      t.oncomplete = () => { db.close(); resolve(); };
      t.onerror = () => reject(t.error);
    });
  }
}

async function byBookPage<T>(store: string, bookId: string, page: number): Promise<T[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readonly');
    const req = t.objectStore(store).index('bookPage').getAll(IDBKeyRange.only([bookId, page]));
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
    t.oncomplete = () => db.close();
  });
}

export const getStrokes = (bookId: string, page: number) => byBookPage<InkStroke>('ink_strokes', bookId, page);
export const putStroke = (s: InkStroke) => tx('ink_strokes', 'readwrite', (o) => o.put(s));
export const deleteStroke = (id: string) => tx('ink_strokes', 'readwrite', (o) => o.delete(id));

export const getHighlights = (bookId: string, page: number) => byBookPage<Highlight>('highlights', bookId, page);
export const putHighlight = (h: Highlight) => tx('highlights', 'readwrite', (o) => o.put(h));
export const deleteHighlight = (id: string) => tx('highlights', 'readwrite', (o) => o.delete(id));
