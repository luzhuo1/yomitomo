#!/usr/bin/env node
// 土土侧桥接脚本：连接用户 EMQX，收取平板「@土土」的问题并发布回复。
//
// 用法：
//   node bridge/check-asks.mjs              # 拉取未处理问题，输出 JSON 数组
//   node bridge/check-asks.mjs --reply <id> --text "回复内容"
//   node bridge/check-asks.mjs --reply <id> --text-file reply.txt
//
// 连接参数（不硬编码凭据，二选一）：
//   环境变量 YOMITOMO_MQTT_URL / YOMITOMO_MQTT_USERNAME /
//            YOMITOMO_MQTT_PASSWORD / YOMITOMO_MQTT_CHANNEL
//   或 bridge/config.json（见 config.example.json，已被 .gitignore 忽略）
// URL 形如 mqtts://host:8883（土土侧走 TCP/TLS；平板走 wss://host:8084/mqtt）。
//
// 持久会话（cleanSession=false + 固定 clientId）：脚本不在线时 broker
// 会排队 QoS 1 问题，下次运行一次拉完。已处理 id 记在 bridge/.state.json，
// 重复投递不会重复输出。

import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.join(here, '.state.json');

function loadConfig() {
  let file = {};
  const cfgPath = path.join(here, 'config.json');
  if (fs.existsSync(cfgPath)) file = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const cfg = {
    url: process.env.YOMITOMO_MQTT_URL || file.url || '',
    username: process.env.YOMITOMO_MQTT_USERNAME || file.username || '',
    password: process.env.YOMITOMO_MQTT_PASSWORD || file.password || '',
    channel: process.env.YOMITOMO_MQTT_CHANNEL || file.channel || 'yomitomo-001',
  };
  if (!cfg.url) {
    console.error('缺少 MQTT 地址：设置 YOMITOMO_MQTT_URL 或 bridge/config.json（见 config.example.json）');
    process.exit(2);
  }
  return cfg;
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }
  catch { return { processed: [] }; }
}
function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------- MQTT 3.1.1 最小客户端（TCP/TLS）
const enc = new TextEncoder();
const dec = new TextDecoder();

function encodeLength(len) {
  const out = [];
  do {
    let b = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) b |= 0x80;
    out.push(b);
  } while (len > 0);
  return out;
}
function encodeString(s) {
  const bytes = enc.encode(s);
  return [(bytes.length >> 8) & 0xff, bytes.length & 0xff, ...bytes];
}
function packet(type, body) {
  return Buffer.from([type, ...encodeLength(body.length), ...body]);
}

class MqttClient {
  constructor(cfg, onMessage) {
    this.cfg = cfg;
    this.onMessage = onMessage;
    this.buf = Buffer.alloc(0);
    this.packetId = 0;
    this.pubWaiters = new Map();
    this.connected = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const u = new URL(this.cfg.url);
      const secure = u.protocol === 'mqtts:' || u.protocol === 'ssl:';
      const port = Number(u.port) || (secure ? 8883 : 1883);
      const socket = secure
        ? tls.connect({ host: u.hostname, port, servername: u.hostname })
        : net.connect({ host: u.hostname, port });
      this.socket = socket;
      const timer = setTimeout(() => reject(new Error('连接超时')), 15000);
      socket.on('error', (err) => { clearTimeout(timer); reject(err); });
      socket.on('data', (chunk) => this.feed(chunk));
      this.onConnack = (rc) => {
        clearTimeout(timer);
        if (rc === 0) { this.connected = true; resolve(); }
        else reject(new Error(`broker 拒绝连接（代码 ${rc}），检查账号密码`));
      };
      const sendConnect = () => {
        let flags = 0x00; // cleanSession=false，持久会话排队
        const payload = [...encodeString('yomitomo-tutu-bridge')];
        if (this.cfg.username) {
          flags |= 0x80;
          payload.push(...encodeString(this.cfg.username));
          if (this.cfg.password) {
            flags |= 0x40;
            payload.push(...encodeString(this.cfg.password));
          }
        }
        const variable = [...encodeString('MQTT'), 4, flags, 0, 60];
        socket.write(packet(0x10, [...variable, ...payload]));
      };
      if (secure) socket.once('secureConnect', sendConnect);
      else socket.once('connect', sendConnect);
    });
  }

  nextId() { this.packetId = (this.packetId % 65535) + 1; return this.packetId; }

  subscribe(topic) {
    const id = this.nextId();
    this.socket.write(packet(0x82, [(id >> 8) & 0xff, id & 0xff, ...encodeString(topic), 1]));
  }

  publish(topic, payload) {
    return new Promise((resolve, reject) => {
      const id = this.nextId();
      const body = [...encodeString(topic), (id >> 8) & 0xff, id & 0xff, ...enc.encode(payload)];
      this.pubWaiters.set(id, resolve);
      this.socket.write(packet(0x32, body)); // QoS 1
      setTimeout(() => {
        if (this.pubWaiters.delete(id)) reject(new Error('发布超时'));
      }, 10000);
    });
  }

  feed(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      let len = 0, mult = 1, i = 1;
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
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.subarray(i + len);
      this.handle(type, flags, body);
    }
  }

  handle(type, flags, body) {
    if (type === 2) { // CONNACK
      this.onConnack?.(body[1]);
    } else if (type === 3) { // PUBLISH
      const topicLen = (body[0] << 8) | body[1];
      const topic = dec.decode(body.subarray(2, 2 + topicLen));
      let offset = 2 + topicLen;
      const qos = (flags >> 1) & 0x03;
      if (qos > 0) {
        const id = (body[offset] << 8) | body[offset + 1];
        offset += 2;
        if (qos === 1) this.socket.write(packet(0x40, [(id >> 8) & 0xff, id & 0xff]));
      }
      this.onMessage(topic, dec.decode(body.subarray(offset)));
    } else if (type === 4) { // PUBACK
      const id = (body[0] << 8) | body[1];
      this.pubWaiters.get(id)?.();
      this.pubWaiters.delete(id);
    }
  }

  close() {
    try { this.socket?.write(packet(0xe0, [])); } catch { /* ignore */ }
    this.socket?.end();
  }
}

// ---------------------------------------------------------- 主流程
const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: node bridge/check-asks.mjs [--wait 秒] | --reply <id> (--text 内容 | --text-file 文件)');
    return;
  }
  const cfg = loadConfig();
  const askTopic = `yomitomo/${cfg.channel}/ask`;
  const replyTopic = `yomitomo/${cfg.channel}/reply`;
  const replyId = argValue('--reply');

  if (replyId) {
    const text = argValue('--text')
      ?? (argValue('--text-file') ? fs.readFileSync(argValue('--text-file'), 'utf8') : '');
    if (!text.trim()) { console.error('回复内容为空'); process.exit(2); }
    const client = new MqttClient(cfg, () => {});
    await client.connect();
    await client.publish(replyTopic, JSON.stringify({
      id: replyId, text: text.trim(), createdAt: Date.now(),
    }));
    const state = loadState();
    if (!state.processed.includes(replyId)) state.processed.push(replyId);
    saveState(state);
    client.close();
    console.log(JSON.stringify({ ok: true, replied: replyId }));
    return;
  }

  // 拉取模式：订阅后等 broker 把排队问题投完（默认等 5 秒无新消息即结束）
  const waitSec = Number(argValue('--wait') || 5);
  const state = loadState();
  const seen = new Set(state.processed);
  const asks = [];
  let lastAt = Date.now();
  const client = new MqttClient(cfg, (_topic, payload) => {
    lastAt = Date.now();
    try {
      const ask = JSON.parse(payload);
      if (ask.id && !seen.has(ask.id) && !asks.some((a) => a.id === ask.id)) asks.push(ask);
    } catch { /* 忽略非 JSON 消息 */ }
  });
  await client.connect();
  client.subscribe(askTopic);
  const deadline = Date.now() + Math.max(waitSec, 1) * 1000 + 10000;
  while (Date.now() < deadline && Date.now() - lastAt < waitSec * 1000) {
    await new Promise((r) => setTimeout(r, 200));
  }
  client.close();
  console.log(JSON.stringify(asks, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
