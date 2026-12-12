// Minimal EPUB reader: ZIP via DecompressionStream + OPF/spine parsing with
// DOMParser. No external dependency (nothing fetched from a CDN), chapters
// render as sanitized HTML in the shell reader. Highlight anchors use
// quote+context, mirroring the desktop TextAnchor approach
// (packages/shared + packages/core/src/epub) so they survive reflow.

interface ZipEntry { name: string; method: number; compSize: number; offset: number }

async function readZip(data: ArrayBuffer): Promise<Map<string, () => Promise<ArrayBuffer>>> {
  const view = new DataView(data);
  const bytes = new Uint8Array(data);
  // Find End Of Central Directory (scan back over the optional comment).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 EPUB（ZIP）文件');
  const count = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const entries = new Map<string, ZipEntry>();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const offset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.set(name, { name, method, compSize, offset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  const files = new Map<string, () => Promise<ArrayBuffer>>();
  for (const entry of entries.values()) {
    files.set(entry.name, async () => {
      const nameLen = view.getUint16(entry.offset + 26, true);
      const extraLen = view.getUint16(entry.offset + 28, true);
      const start = entry.offset + 30 + nameLen + extraLen;
      const comp = bytes.subarray(start, start + entry.compSize);
      if (entry.method === 0) return comp.slice().buffer;
      if (entry.method !== 8) throw new Error(`EPUB 压缩方式不支持：${entry.method}`);
      const stream = new Blob([comp as BlobPart]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream).arrayBuffer();
    });
  }
  return files;
}

export interface EpubChapter { id: string; title: string; href: string }
export interface EpubBook {
  title: string;
  author?: string;
  chapters: EpubChapter[];
  /** Render-ready chapter HTML with images rewritten to blob URLs. */
  chapterHtml(index: number): Promise<string>;
  /** Plain text of a chapter (for AI context / search). */
  chapterText(index: number): Promise<string>;
  dispose(): void;
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  svg: 'image/svg+xml', webp: 'image/webp', css: 'text/css',
};

function resolvePath(baseDir: string, href: string): string {
  const clean = decodeURIComponent(href.split('#')[0]);
  const parts = (baseDir ? baseDir.split('/') : []).concat(clean.split('/'));
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

export async function parseEpub(data: ArrayBuffer): Promise<EpubBook> {
  const files = await readZip(data);
  const text = async (path: string) => {
    const get = files.get(path);
    if (!get) throw new Error(`EPUB 缺少文件：${path}`);
    return new TextDecoder().decode(await get());
  };
  const parser = new DOMParser();
  const container = parser.parseFromString(await text('META-INF/container.xml'), 'application/xml');
  const opfPath = container.getElementsByTagName('rootfile')[0]?.getAttribute('full-path');
  if (!opfPath) throw new Error('EPUB 缺少 OPF 路径');
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const opf = parser.parseFromString(await text(opfPath), 'application/xml');
  const title = opf.getElementsByTagName('dc:title')[0]?.textContent?.trim() || '未命名 EPUB';
  const author = opf.getElementsByTagName('dc:creator')[0]?.textContent?.trim() || undefined;

  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  for (const item of Array.from(opf.getElementsByTagName('item'))) {
    manifest.set(item.getAttribute('id') ?? '', {
      href: item.getAttribute('href') ?? '',
      mediaType: item.getAttribute('media-type') ?? '',
      properties: item.getAttribute('properties') ?? '',
    });
  }

  // TOC titles from EPUB3 nav or EPUB2 NCX, keyed by resolved href.
  const tocTitles = new Map<string, string>();
  const navItem = [...manifest.values()].find((i) => i.properties.includes('nav'));
  const ncxItem = [...manifest.values()].find((i) => i.mediaType === 'application/x-dtbncx+xml');
  try {
    if (navItem) {
      const navPath = resolvePath(opfDir, navItem.href);
      const navDir = navPath.includes('/') ? navPath.slice(0, navPath.lastIndexOf('/')) : '';
      const nav = parser.parseFromString(await text(navPath), 'text/html');
      for (const a of Array.from(nav.querySelectorAll('a[href]'))) {
        tocTitles.set(resolvePath(navDir, a.getAttribute('href')!), a.textContent?.trim() ?? '');
      }
    } else if (ncxItem) {
      const ncxPath = resolvePath(opfDir, ncxItem.href);
      const ncxDir = ncxPath.includes('/') ? ncxPath.slice(0, ncxPath.lastIndexOf('/')) : '';
      const ncx = parser.parseFromString(await text(ncxPath), 'application/xml');
      for (const point of Array.from(ncx.getElementsByTagName('navPoint'))) {
        const label = point.getElementsByTagName('text')[0]?.textContent?.trim();
        const src = point.getElementsByTagName('content')[0]?.getAttribute('src');
        if (label && src) tocTitles.set(resolvePath(ncxDir, src), label);
      }
    }
  } catch { /* TOC is optional */ }

  const chapters: EpubChapter[] = [];
  for (const ref of Array.from(opf.getElementsByTagName('itemref'))) {
    const item = manifest.get(ref.getAttribute('idref') ?? '');
    if (!item || !/x?html/.test(item.mediaType)) continue;
    const href = resolvePath(opfDir, item.href);
    chapters.push({
      id: ref.getAttribute('idref') ?? href,
      title: tocTitles.get(href) || `第 ${chapters.length + 1} 章`,
      href,
    });
  }
  if (!chapters.length) throw new Error('EPUB 没有可读章节');

  const blobUrls: string[] = [];
  const htmlCache = new Map<number, string>();

  async function chapterHtml(index: number): Promise<string> {
    const cached = htmlCache.get(index);
    if (cached) return cached;
    const chapter = chapters[index];
    const chapterDir = chapter.href.includes('/')
      ? chapter.href.slice(0, chapter.href.lastIndexOf('/')) : '';
    const doc = parser.parseFromString(await text(chapter.href), 'text/html');
    // Sanitize: no scripts/iframes/event handlers from book content.
    doc.querySelectorAll('script, iframe, object, embed, form').forEach((n) => n.remove());
    for (const node of Array.from(doc.querySelectorAll('*'))) {
      for (const attr of Array.from(node.attributes)) {
        if (/^on/i.test(attr.name) || (attr.name === 'href' && /^\s*javascript:/i.test(attr.value))) {
          node.removeAttribute(attr.name);
        }
      }
    }
    // Inline book CSS (scoped loosely; shell reader styles take precedence
    // for layout) and rewrite images to blob URLs.
    const styles: string[] = [];
    for (const link of Array.from(doc.querySelectorAll('link[rel="stylesheet"]'))) {
      const href = link.getAttribute('href');
      if (href) {
        try { styles.push(await text(resolvePath(chapterDir, href))); } catch { /* optional */ }
      }
      link.remove();
    }
    for (const img of Array.from(doc.querySelectorAll('img, image'))) {
      const src = img.getAttribute('src') || img.getAttribute('xlink:href') || img.getAttribute('href');
      if (!src || /^(data:|https?:)/.test(src)) continue;
      const get = files.get(resolvePath(chapterDir, src));
      if (!get) continue;
      const ext = src.split('.').pop()?.toLowerCase() ?? '';
      const url = URL.createObjectURL(new Blob([await get()], { type: MIME[ext] ?? 'application/octet-stream' }));
      blobUrls.push(url);
      img.setAttribute('src', url);
      img.removeAttribute('xlink:href');
    }
    // Internal links become chapter jumps handled by the reader shell.
    for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
      const href = a.getAttribute('href')!;
      if (/^https?:/.test(href)) { a.setAttribute('target', '_blank'); continue; }
      const target = resolvePath(chapterDir, href);
      const idx = chapters.findIndex((c) => c.href === target);
      if (idx >= 0) a.setAttribute('href', `#chapter-${idx}`);
      else a.removeAttribute('href');
    }
    const html = (styles.length ? `<style>${styles.join('\n')}</style>` : '') + doc.body.innerHTML;
    htmlCache.set(index, html);
    return html;
  }

  return {
    title, author, chapters, chapterHtml,
    async chapterText(index) {
      const doc = parser.parseFromString(await chapterHtml(index), 'text/html');
      return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
    },
    dispose() { blobUrls.forEach((u) => URL.revokeObjectURL(u)); },
  };
}

/** Wrap occurrences of highlight quotes in <mark> inside a rendered chapter. */
export function markQuotes(root: HTMLElement, quotes: { id: string; quote: string; color: string }[]): void {
  for (const { id, quote, color } of quotes) {
    if (!quote) continue;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const textNode = node as Text;
      const at = textNode.data.indexOf(quote);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(textNode, at);
      range.setEnd(textNode, at + quote.length);
      const mark = document.createElement('mark');
      mark.dataset.highlightId = id;
      mark.style.background = color;
      try { range.surroundContents(mark); } catch { /* quote spans nodes; skip */ }
      break; // first occurrence only; context disambiguation is a later refinement
    }
  }
}
