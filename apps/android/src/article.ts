// Web article import: fetch + lightweight readability extraction.
// Desktop uses defuddle/Readability in the main process
// (packages/core/src/articles); on Android the WebView DOMParser replaces
// jsdom and CapacitorHttp (native bridge) bypasses CORS when available.

import { Capacitor, CapacitorHttp } from '@capacitor/core';

export interface ExtractedArticle {
  title: string;
  author?: string;
  sourceUrl: string;
  contentHtml: string;
  text: string;
}

export async function fetchText(url: string): Promise<string> {
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({
      url,
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android) Yomitomo/0.1' },
      responseType: 'text',
    });
    if (res.status >= 400) throw new Error(`抓取失败：HTTP ${res.status}`);
    return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`抓取失败：HTTP ${res.status}`);
  return res.text();
}

const NOISE = 'script, style, nav, header, footer, aside, form, iframe, noscript, svg, button, [role="navigation"], [role="banner"], [role="contentinfo"]';

function textLen(node: Element): number {
  return (node.textContent ?? '').replace(/\s+/g, '').length;
}

function linkDensity(node: Element): number {
  const total = textLen(node);
  if (!total) return 1;
  let links = 0;
  node.querySelectorAll('a').forEach((a) => { links += textLen(a); });
  return links / total;
}

export function extractArticle(html: string, sourceUrl: string): ExtractedArticle {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const meta = (sel: string) => doc.querySelector(sel)?.getAttribute('content')?.trim() || undefined;
  const title = meta('meta[property="og:title"]') || doc.title?.trim() || sourceUrl;
  const author = meta('meta[name="author"]') || meta('meta[property="article:author"]');

  doc.querySelectorAll(NOISE).forEach((n) => n.remove());

  // Candidate roots: semantic article/main first, else densest block.
  let best: Element | null = doc.querySelector('article') || doc.querySelector('main');
  if (!best || textLen(best) < 200) {
    let bestScore = 0;
    for (const cand of Array.from(doc.querySelectorAll('div, section'))) {
      const len = textLen(cand);
      if (len < 200) continue;
      const paragraphs = cand.querySelectorAll('p').length;
      const score = len * (1 - linkDensity(cand)) * (1 + Math.min(paragraphs, 20) / 10);
      if (score > bestScore) { bestScore = score; best = cand; }
    }
  }
  if (!best) best = doc.body;

  const clone = best.cloneNode(true) as Element;
  clone.querySelectorAll(NOISE).forEach((n) => n.remove());
  for (const node of Array.from(clone.querySelectorAll('*'))) {
    for (const attr of Array.from(node.attributes)) {
      if (/^on/i.test(attr.name)) node.removeAttribute(attr.name);
    }
    // Absolutize links/images so they keep working offline-ish / on tap.
    const href = node.getAttribute('href');
    if (href) { try { node.setAttribute('href', new URL(href, sourceUrl).href); } catch { node.removeAttribute('href'); } }
    const src = node.getAttribute('src');
    if (src) { try { node.setAttribute('src', new URL(src, sourceUrl).href); } catch { node.removeAttribute('src'); } }
  }
  const text = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (text.length < 50) throw new Error('没能从这个网页提取到正文，可能需要登录或由脚本渲染');
  return { title, author, sourceUrl, contentHtml: clone.innerHTML, text };
}

export async function importArticleUrl(url: string): Promise<ExtractedArticle> {
  const normalized = /^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
  return extractArticle(await fetchText(normalized), normalized);
}
