// 「召唤土土」桥接通道：与模型 API 通道并存的异步提问通道。
// 平板经 MQTT over WebSocket 连用户自己的 EMQX（与班级大屏同一 broker，
// 设置页填写，不预填任何个人地址），把问题发到 yomitomo/{channel}/ask，
// 土土侧脚本订阅后回复到 yomitomo/{channel}/reply，回复写入批注讨论。
// 只在用户显式点 @土土 时外发（产品红线）；离线时问题本地排队。
// 内嵌最小 MQTT 3.1.1 客户端，零外部依赖、不用境外 CDN。

import { putComment, uid } from './db';

export interface BridgeSettings {
  /** wss://host:8084/mqtt */
  url: string;
  username: string;
  password: string;
  channel: string;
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
  /** queued = 还没发出去；waiting = 已发出等回复 */
  status: 'queued' | 'waiting';
}

const SETTINGS_KEY = 'yomitomo-bridge';
const PENDING_KEY = 'yomitomo-bridge-pending';
const CLIENT_ID_KEY = 'yomitomo-bridge-client-id';

export function loadBridge(): BridgeSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') as Partial<BridgeSettings>;
    return {
      url: raw.url || '',
      username: raw.username || '',
      password: raw.password || '',
      channel: raw.channel || 'yomitomo-001',
    };
  } catch {
    return { url: '', username: '', password: '', channel: 'yomitomo-001' };
  }
}

export function saveBridge(s: BridgeSettings): void {
  // TODO: move MQTT password to Android Keystore, same as provider API key.
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

export const bridgeConfigured = () => {
  const s = loadBridge();
  return Boolean(s.url && s.channel);
};

export function loadPending(): PendingAsk[] {
  try {
    return JSON.parse(localStorage.getItem(PENDING_KEY) || '[]') as PendingAsk[];
  } catch {
    return [];
  }
}

function savePending(list: PendingAsk[]): void {
  localStorage.setItem(PENDING_KEY, JSON.stringify(list));
}

const askTopic = (channel: string) => `yomitomo/${channel}/ask`;
const replyTopic = (channel: string) => `yomitomo/${channel}/reply`;

// ---------------------------------------------------------- MQTT 3.1.1 最小客户端
const enc = new TextEncoder();
const dec = new TextDecoder();

function encodeLength(len: number): number[] {
  const out: number[] = [];
  do {
    let b = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) b |= 0x80;
    out.push(b);
  } while (len > 0);
  return out;
}

function encodeString(s: string): number[] {
  const bytes = enc.encode(s);
  return [(bytes.length >> 8) & 0xff, bytes.length & 0xff, ...bytes];
}

function packet(type: number, body: number[]): Uint8Array {
  return new Uint8Array([type, ...encodeLength(body.length), ...body]);
}

interface MqttHandlers {
  onMessage: (topic: string, payload: string) => void;
  onState: (state: 'connected' | 'disconnected', detail?: string) => void;
}

class MqttWsClient {
  private ws: WebSocket | null = null;
  private buf = new Uint8Array(0);
  private packetId = 0;
  private pubWaiters = new Map<number, () => void>();
  private pingTimer: number | undefined;
  connected = false;

  constructor(private settings: BridgeSettings, private handlers: MqttHandlers) {}

  connect(): void {
    this.close();
    let clientId = localStorage.getItem(CLIENT_ID_KEY);
    if (!clientId) {
      clientId = `yomitomo-tablet-${uid().slice(0, 8)}`;
      localStorage.setItem(CLIENT_ID_KEY, clientId);
    }
    const ws = new WebSocket(this.settings.url, 'mqtt');
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      // CONNECT: protocol MQTT/4, cleanSession=false（持久会话，离线回复由 broker 排队）
      let flags = 0x00;
      const payload: number[] = [...encodeString(clientId!)];
      if (this.settings.username) {
        flags |= 0x80;
        payload.push(...encodeString(this.settings.username));
        if (this.settings.password) {
          flags |= 0x40;
          payload.push(...encodeString(this.settings.password));
        }
      }
      const variable = [...encodeString('MQTT'), 4, flags, 0, 60];
      ws.send(packet(0x10, [...variable, ...payload]));
    };
    ws.onmessage = (ev) => this.feed(new Uint8Array(ev.data as ArrayBuffer));
    ws.onclose = () => {
      const was = this.connected;
      this.connected = false;
      window.clearInterval(this.pingTimer);
      this.handlers.onState('disconnected', was ? '连接断开' : '连接失败');
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  close(): void {
    window.clearInterval(this.pingTimer);
    if (this.ws) {
      this.ws.onclose = null;
      try { this.ws.send(packet(0xe0, [])); } catch { /* ignore */ }
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
  }

  private nextId(): number {
    this.packetId = (this.packetId % 65535) + 1;
    return this.packetId;
  }

  subscribe(topic: string): void {
    const id = this.nextId();
    const body = [(id >> 8) & 0xff, id & 0xff, ...encodeString(topic), 1];
    this.ws?.send(packet(0x82, body));
  }

  publish(topic: string, payload: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.connected || !this.ws) { reject(new Error('未连接')); return; }
      const id = this.nextId();
      const body = [...encodeString(topic), (id >> 8) & 0xff, id & 0xff, ...enc.encode(payload)];
      this.pubWaiters.set(id, resolve);
      this.ws.send(packet(0x32, body)); // QoS 1
      setTimeout(() => {
        if (this.pubWaiters.delete(id)) reject(new Error('发送超时'));
      }, 10000);
    });
  }

  private feed(chunk: Uint8Array): void {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    for (;;) {
      if (this.buf.length < 2) return;
      let len = 0;
      let mult = 1;
      let i = 1;
      for (;;) {
        if (i >= this.buf.length) return;
        const b = this.buf[i++];
        len += (b & 0x7f) * mult;
        mult *= 128;
        if (!(b & 0x80)) break;
      }
      if (this.buf.length < i + len) return;
      const type = this.buf[0] >> 4;
      const flags = this.buf[0] & 0x0f;
      const body = this.buf.slice(i, i + len);
      this.buf = this.buf.slice(i + len);
      this.handle(type, flags, body);
    }
  }

  private handle(type: number, flags: number, body: Uint8Array): void {
    if (type === 2) { // CONNACK
      const rc = body[1];
      if (rc === 0) {
        this.connected = true;
        this.subscribe(replyTopic(this.settings.channel));
        this.pingTimer = window.setInterval(() => {
          try { this.ws?.send(packet(0xc0, [])); } catch { /* ignore */ }
        }, 30000);
        this.handlers.onState('connected');
      } else {
        this.handlers.onState('disconnected', `broker 拒绝连接（代码 ${rc}），检查账号密码`);
        this.ws?.close();
      }
    } else if (type === 3) { // PUBLISH
      const topicLen = (body[0] << 8) | body[1];
      const topic = dec.decode(body.slice(2, 2 + topicLen));
      let offset = 2 + topicLen;
      const qos = (flags >> 1) & 0x03;
      if (qos > 0) {
        const id = (body[offset] << 8) | body[offset + 1];
        offset += 2;
        if (qos === 1) this.ws?.send(packet(0x40, [(id >> 8) & 0xff, id & 0xff]));
      }
      this.handlers.onMessage(topic, dec.decode(body.slice(offset)));
    } else if (type === 4) { // PUBACK
      const id = (body[0] << 8) | body[1];
      this.pubWaiters.get(id)?.();
      this.pubWaiters.delete(id);
    }
  }
}

// ---------------------------------------------------------- 桥接管理器
let client: MqttWsClient | null = null;
let reconnectTimer: number | undefined;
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

async function flushQueue(): Promise<void> {
  if (!client?.connected) return;
  const settings = loadBridge();
  const pending = loadPending();
  let changed = false;
  for (const ask of pending) {
    if (ask.status !== 'queued') continue;
    try {
      await client.publish(askTopic(settings.channel), JSON.stringify({
        id: ask.id,
        bookTitle: ask.bookTitle,
        quote: ask.quote,
        context: ask.context,
        question: ask.question,
        createdAt: ask.createdAt,
      }));
      ask.status = 'waiting';
      changed = true;
    } catch {
      break;
    }
  }
  if (changed) {
    savePending(pending);
    window.dispatchEvent(new CustomEvent('yomitomo-bridge-pending'));
  }
}

async function handleReply(payload: string): Promise<void> {
  let data: { id?: string; text?: string; createdAt?: number };
  try { data = JSON.parse(payload) as typeof data; } catch { return; }
  if (!data.id || !data.text) return;
  const pending = loadPending();
  const ask = pending.find((p) => p.id === data.id);
  if (!ask) return; // 不是本机的问题，或已处理
  await putComment({
    id: uid(),
    bookId: ask.bookId,
    highlightId: ask.highlightId,
    role: 'assistant',
    author: 'tutu',
    text: data.text,
    createdAt: data.createdAt ?? Date.now(),
  });
  savePending(pending.filter((p) => p.id !== data.id));
  toast(`土土回复了《${ask.bookTitle}》里的问题`);
  window.dispatchEvent(new CustomEvent('yomitomo-bridge-reply', { detail: { bookId: ask.bookId } }));
}

/** 启动/重启桥接连接（应用启动与设置保存后调用）。未配置时静默跳过。 */
export function startBridge(): void {
  window.clearTimeout(reconnectTimer);
  client?.close();
  client = null;
  if (!bridgeConfigured()) {
    stateListener?.('未配置');
    return;
  }
  const settings = loadBridge();
  client = new MqttWsClient(settings, {
    onMessage: (_topic, payload) => void handleReply(payload),
    onState: (state, detail) => {
      if (state === 'connected') {
        stateListener?.('已连接');
        void flushQueue();
      } else {
        stateListener?.(detail ?? '未连接');
        window.clearTimeout(reconnectTimer);
        reconnectTimer = window.setTimeout(startBridge, 15000);
      }
    },
  });
  stateListener?.('连接中…');
  client.connect();
}

/** 测试连接：连上并订阅成功即返回，超时/拒绝抛错。 */
export function testBridge(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!bridgeConfigured()) { reject(new Error('先填 MQTT 地址和通道')); return; }
    const settings = loadBridge();
    const probe = new MqttWsClient(settings, {
      onMessage: () => { /* ignore */ },
      onState: (state, detail) => {
        if (state === 'connected') {
          probe.close();
          resolve('连接成功');
        } else if (detail && detail !== '连接断开') {
          reject(new Error(detail));
        }
      },
    });
    probe.connect();
    setTimeout(() => { probe.close(); reject(new Error('连接超时，检查地址/端口/网络')); }, 10000);
  });
}

/**
 * 向土土提问：问题立即存本地排队，连上后自动发出；回复异步到达，
 * 写入同一讨论串。返回 pending 记录供界面显示等待状态。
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
    throw new Error('先在书库「设置」的「召唤土土」里填 MQTT 地址、账号和通道');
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
  if (!client) startBridge();
  await flushQueue();
  return loadPending().find((p) => p.id === ask.id) ?? ask;
}

export const pendingFor = (bookId: string, highlightId: string): PendingAsk[] =>
  loadPending().filter((p) => p.bookId === bookId && p.highlightId === highlightId);
