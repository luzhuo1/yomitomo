// AI assistant via OpenAI-compatible chat completions (fetch / CapacitorHttp).
// Desktop packages/ai does provider calls the same way; here one configurable
// provider (baseURL + API key + model) covers OpenAI/DeepSeek/通义/Ollama 等
// OpenAI 兼容端点。Per product red lines: AI output only on explicit user
// action (@assistant / ask), and reading/annotation never wait on AI.

import { Capacitor, CapacitorHttp } from '@capacitor/core';

export interface ProviderSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  assistantName: string;
}

const KEY = 'yomitomo-provider';

export function loadProvider(): ProviderSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '{}') as Partial<ProviderSettings>;
    return {
      baseUrl: raw.baseUrl || 'https://api.deepseek.com/v1',
      apiKey: raw.apiKey || '',
      model: raw.model || 'deepseek-chat',
      assistantName: raw.assistantName || '助手',
    };
  } catch {
    return { baseUrl: 'https://api.deepseek.com/v1', apiKey: '', model: 'deepseek-chat', assistantName: '助手' };
  }
}

export function saveProvider(p: ProviderSettings): void {
  // TODO: move API key to Android Keystore via a secure-storage plugin;
  // localStorage matches the shell's existing settings storage for now.
  localStorage.setItem(KEY, JSON.stringify(p));
}

export const providerConfigured = () => {
  const p = loadProvider();
  return Boolean(p.baseUrl && p.model && (p.apiKey || /localhost|127\.0\.0\.1/.test(p.baseUrl)));
};

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

async function postJson(url: string, apiKey: string, body: unknown): Promise<unknown> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.post({ url, headers, data: body as Record<string, unknown> });
    if (res.status >= 400) {
      throw new Error(`AI 请求失败：HTTP ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
    }
    return res.data;
  }
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`AI 请求失败：HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export async function chat(messages: ChatMessage[]): Promise<string> {
  const p = loadProvider();
  if (!providerConfigured()) throw new Error('先在「设置」里填 AI 服务的 API key、地址和模型');
  const base = p.baseUrl.replace(/\/$/, '');
  const data = await postJson(`${base}/chat/completions`, p.apiKey, {
    model: p.model, messages, stream: false,
  }) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('AI 没有返回内容');
  return content;
}

export async function testProvider(): Promise<string> {
  const reply = await chat([
    { role: 'user', content: '只回复两个字：在的' },
  ]);
  return reply;
}

export async function listModels(): Promise<string[]> {
  const p = loadProvider();
  const base = p.baseUrl.replace(/\/$/, '');
  const headers: Record<string, string> = {};
  if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;
  let data: { data?: { id: string }[] };
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({ url: `${base}/models`, headers });
    if (res.status >= 400) throw new Error(`获取模型失败：HTTP ${res.status}`);
    data = res.data as typeof data;
  } else {
    const res = await fetch(`${base}/models`, { headers });
    if (!res.ok) throw new Error(`获取模型失败：HTTP ${res.status}`);
    data = await res.json() as typeof data;
  }
  return (data.data ?? []).map((m) => m.id);
}

/** Ask about a selected passage, with surrounding context when available. */
export async function askAboutPassage(opts: {
  bookTitle: string;
  quote: string;
  context?: string;
  question: string;
  history?: ChatMessage[];
}): Promise<string> {
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: '你是 Yomitomo 的伴读助手。围绕用户给出的原文段落回答，引用原文时保持准确；'
        + '不确定的地方明确说不确定，不要编造出处。回答简洁，用简体中文。',
    },
    ...(opts.history ?? []),
    {
      role: 'user',
      content: `书名：《${opts.bookTitle}》\n选中段落：\n「${opts.quote}」`
        + (opts.context ? `\n\n上下文（节选）：\n${opts.context.slice(0, 3000)}` : '')
        + `\n\n我的问题：${opts.question}`,
    },
  ];
  return chat(messages);
}
