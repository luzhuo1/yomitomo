// 「召唤土土」桥接通道：与模型 API 通道并存的异步提问通道。
// 中转走 GitHub Issues（用户决定：EMQX 额度有限，不再占用）：
// @土土 提问时在用户仓库创建一个 Issue（标题 [土土] 书名，body 含
// 人类可读的原文/问题 + 机器可读 JSON 块，label tutu-ask），
// 土土侧脚本读 Issue、把回复作为带 <!-- tutu-reply --> 标记的评论
// 发回并关闭 Issue；平板定时/打开时轮询评论，回复写入批注讨论。
// 只在用户显式点 @土土 时外发（产品红线）；离线时问题本地排队。
// Token 只存本机 localStorage，不进备份导出、不进仓库。

import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { putComment, uid } from './db';

export interface BridgeSettings {
  /** owner/repo，默认用户自己的 fork */
  repo: string;
  /** Fine-grained PAT，仅该仓库 Issues 读写 */
  token: string;
}

export interface PendingAsk {
  id: string;
  bookId: string;
  highlightId: string;
  bookTitle: string;
  quote: string;
  context: string;
  question: string;
  createdAt: number;
  /** queued = 还没发出去；waiting = Issue 已创建，等土土回复评论 */
  status: 'queued' | 'waiting';
  issueNumber?: number;
  issueUrl?: string;
}

const SETTINGS_KEY = 'yomitomo-bridge';
const PENDING_KEY = 'yomitomo-bridge-pending';
const DEFAULT_REPO = 'luzhuo1/yomitomo';
const API_BASE = 'https://api.github.com';
const POLL_MS = 60_000;

export function loadBridge(): BridgeSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') as Partial<BridgeSettings>;
    // 旧版 EMQX 设置（url/username/password/channel）直接忽略，仓库回落默认。
    return {
      repo: (raw.repo || DEFAULT_REPO).trim(),
      token: raw.token || '',
    };
  } catch {
    return { repo: DEFAULT_REPO, token: '' };
  }
}

export function saveBridge(s: BridgeSettings): void {
  // TODO: move GitHub token to Android Keystore, same as provider API key.
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({
    repo: s.repo.trim() || DEFAULT_REPO,
    token: s.token.trim(),
  }));
}

const repoValid = (repo: string) => /^[\w.-]+\/[\w.-]+$/.test(repo);

export const bridgeConfigured = () => {
  const s = loadBridge();
  return Boolean(s.token && repoValid(s.repo));
};

export function loadPending(): PendingAsk[] {
  try {
    const list = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]') as PendingAsk[];
    // 旧 EMQX 时代 waiting 但没有 Issue 的问题，改回排队经 GitHub 重发。
    return list.map((p) => (p.status === 'waiting' && !p.issueNumber
      ? { ...p, status: 'queued' as const }
      : p));
  } catch {
    return [];
  }
}

function savePending(list: PendingAsk[]): void {
  localStorage.setItem(PENDING_KEY, JSON.stringify(list));
}

// ---------------------------------------------------------- GitHub API
interface GhResponse { status: number; data: unknown }

async function gh(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<GhResponse> {
  const { token } = loadBridge();
  const url = `${API_BASE}${path}`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (Capacitor.isNativePlatform()) {
    const opts = { url, headers, data: body as Record<string, unknown> | undefined };
    const res = method === 'GET'
      ? await CapacitorHttp.get({ url, headers })
      : method === 'POST'
        ? await CapacitorHttp.post(opts)
        : await CapacitorHttp.patch(opts);
    return { status: res.status, data: res.data };
  }
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

function ghError(status: number, data: unknown): Error {
  const msg = (data as { message?: string } | null)?.message || '';
  if (status === 401) return new Error('GitHub Token 无效或已过期，重新生成后填入');
  if (status === 403) return new Error(`GitHub 拒绝请求（403）${msg ? `：${msg}` : ''}，检查 Token 是否有该仓库 Issues 读写权限`);
  if (status === 404) return new Error('找不到仓库或 Token 无权访问，检查仓库名与 Token 的仓库范围');
  return new Error(`GitHub 请求失败：HTTP ${status}${msg ? ` ${msg}` : ''}`);
}

async function ghOk(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<unknown> {
  const { status, data } = await gh(method, path, body);
  if (status >= 400) throw ghError(status, data);
  return data;
}

const repoPath = () => {
  const [owner, repo] = loadBridge().repo.split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
};

// ---------------------------------------------------------- Issue 中转
function issueBody(ask: PendingAsk): string {
  const payload = {
    id: ask.id,
    bookId: ask.bookId,
    highlightId: ask.highlightId,
    bookTitle: ask.bookTitle,
    quote: ask.quote,
    context: ask.context,
    question: ask.question,
    createdAt: ask.createdAt,
  };
  return [
    `在《${ask.bookTitle}》里划线提问，土土回复请发评论并带 \`<!-- tutu-reply -->\` 标记。`,
    '',
    '## 原文',
    '',
    `> ${ask.quote.replace(/\n/g, '\n> ')}`,
    ...(ask.context ? ['', '## 上下文', '', ask.context] : []),
    '',
    '## 问题',
    '',
    ask.question,
    '',
    '<!-- tutu-ask -->',
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
  ].join('\n');
}

async function createIssue(ask: PendingAsk): Promise<{ number: number; url: string }> {
  const title = `[土土] 《${ask.bookTitle}》`.slice(0, 120);
  const body = issueBody(ask);
  let res = await gh('POST', `${repoPath()}/issues`, { title, body, labels: ['tutu-ask'] });
  if (res.status === 422) {
    // label 不存在或无权加 label：不带 label 重试，土土侧靠标题/标记识别。
    res = await gh('POST', `${repoPath()}/issues`, { title, body });
  }
  if (res.status >= 400) throw ghError(res.status, res.data);
  const data = res.data as { number: number; html_url: string };
  return { number: data.number, url: data.html_url };
}

interface GhComment { id: number; body: string; created_at: string }

async function fetchReplies(issueNumber: number): Promise<{ text: string; createdAt: number }[]> {
  const data = await ghOk('GET', `${repoPath()}/issues/${issueNumber}/comments?per_page=100`) as GhComment[];
  return (Array.isArray(data) ? data : [])
    .filter((c) => typeof c.body === 'string' && c.body.includes('<!-- tutu-reply -->'))
    .map((c) => ({
      text: c.body.replace(/<!--\s*tutu-reply\s*-->/g, '').trim(),
      createdAt: Date.parse(c.created_at) || Date.now(),
    }))
    .filter((r) => r.text);
}

async function closeIssue(issueNumber: number): Promise<void> {
  try {
    await gh('PATCH', `${repoPath()}/issues/${issueNumber}`, { state: 'closed' });
  } catch { /* 土土侧回复时也会关闭，失败不影响本地落盘 */ }
}

// ---------------------------------------------------------- 桥接管理器
let pollTimer: number | undefined;
let polling = false;
let stateListener: ((text: string) => void) | null = null;

export function onBridgeState(fn: ((text: string) => void) | null): void {
  stateListener = fn;
}

function toast(text: string): void {
  const n = document.createElement('div');
  n.className = 'bridge-toast';
  n.textContent = text;
  document.body.append(n);
  setTimeout(() => n.remove(), 5000);
}

function reportState(extra?: string): void {
  const pending = loadPending();
  const waiting = pending.filter((p) => p.status === 'waiting').length;
  const queued = pending.filter((p) => p.status === 'queued').length;
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const parts = [`上次检查 ${time}`];
  if (waiting) parts.push(`等待土土回复 ${waiting} 个`);
  if (queued) parts.push(`排队待发 ${queued} 个`);
  if (!waiting && !queued) parts.push('没有待回复的问题');
  stateListener?.(extra ? `${extra}（${parts.join('，')}）` : parts.join('，'));
}

/** 发出排队问题（建 Issue）并轮询等待中的 Issue 评论收回复。 */
export async function pollBridge(): Promise<void> {
  if (polling || !bridgeConfigured()) return;
  polling = true;
  try {
    let pending = loadPending();
    let changed = false;
    for (const ask of pending) {
      if (ask.status !== 'queued') continue;
      try {
        const issue = await createIssue(ask);
        ask.status = 'waiting';
        ask.issueNumber = issue.number;
        ask.issueUrl = issue.url;
        changed = true;
      } catch (err) {
        // 网络/权限问题：留在队列，下轮再试；状态行给出原因。
        if (changed) savePending(pending);
        stateListener?.(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    if (changed) {
      savePending(pending);
      window.dispatchEvent(new CustomEvent('yomitomo-bridge-pending'));
    }

    for (const ask of [...pending]) {
      if (ask.status !== 'waiting' || !ask.issueNumber) continue;
      let replies: { text: string; createdAt: number }[];
      try {
        replies = await fetchReplies(ask.issueNumber);
      } catch {
        continue; // 单个 Issue 拉取失败不阻塞其他，下轮重试
      }
      if (!replies.length) continue;
      for (const reply of replies) {
        await putComment({
          id: uid(),
          bookId: ask.bookId,
          highlightId: ask.highlightId,
          role: 'assistant',
          author: 'tutu',
          text: reply.text,
          createdAt: reply.createdAt,
        });
      }
      pending = pending.filter((p) => p.id !== ask.id);
      savePending(pending);
      void closeIssue(ask.issueNumber);
      toast(`土土回复了《${ask.bookTitle}》里的问题`);
      window.dispatchEvent(new CustomEvent('yomitomo-bridge-reply', { detail: { bookId: ask.bookId } }));
    }
    reportState();
  } finally {
    polling = false;
  }
}

/** 启动桥接：立即检查一次，之后每分钟轮询（无待回复时只发排队、不拉评论）。 */
export function startBridge(): void {
  window.clearInterval(pollTimer);
  pollTimer = undefined;
  if (!bridgeConfigured()) {
    stateListener?.('未配置');
    return;
  }
  void pollBridge();
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') void pollBridge();
  }, POLL_MS);
}

/** 测试连接：能读到仓库且 Token 可用即通过。 */
export async function testBridge(): Promise<string> {
  if (!bridgeConfigured()) throw new Error('先填仓库（owner/repo）和 GitHub Token');
  const data = await ghOk('GET', repoPath()) as { full_name?: string; has_issues?: boolean };
  if (data.has_issues === false) throw new Error('该仓库未开启 Issues，请先在仓库 Settings 里打开');
  // 再探一次 Issues 列表，确认 Token 的 Issues 权限范围。
  await ghOk('GET', `${repoPath()}/issues?state=open&per_page=1`);
  return `连接成功：${data.full_name ?? loadBridge().repo}`;
}

/**
 * 向土土提问：问题立即存本地排队，随即尝试建 Issue 发出；
 * 回复异步到达（轮询评论），写入同一讨论串。
 */
export async function askTutu(opts: {
  bookId: string;
  highlightId: string;
  bookTitle: string;
  quote: string;
  context?: string;
  question: string;
}): Promise<PendingAsk> {
  if (!bridgeConfigured()) {
    throw new Error('先在书库「设置」的「召唤土土」里填 GitHub 仓库和 Token');
  }
  const ask: PendingAsk = {
    id: uid(),
    bookId: opts.bookId,
    highlightId: opts.highlightId,
    bookTitle: opts.bookTitle,
    quote: opts.quote,
    context: (opts.context ?? '').slice(0, 3000),
    question: opts.question,
    createdAt: Date.now(),
    status: 'queued',
  };
  savePending([...loadPending(), ask]);
  await pollBridge();
  return loadPending().find((p) => p.id === ask.id) ?? ask;
}

export const pendingFor = (bookId: string, highlightId: string): PendingAsk[] =>
  loadPending().filter((p) => p.bookId === bookId && p.highlightId === highlightId);
