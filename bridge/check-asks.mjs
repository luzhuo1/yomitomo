#!/usr/bin/env node
// 土土侧桥接脚本：经 GitHub Issues 中转收取平板「@土土」的问题并回复。
// （原 EMQX 方案已弃用：额度有限，改走 GitHub，不占 broker 额度。）
//
// 用法：
//   node bridge/check-asks.mjs              # 列未处理问题，输出 JSON 数组
//   node bridge/check-asks.mjs --reply <id> --text "回复内容"
//   node bridge/check-asks.mjs --reply <id> --text-file reply.txt
//   node bridge/check-asks.mjs --reply-issue <number> --text "回复内容"
//
// 凭据（不硬编码，二选一）：
//   环境变量 GITHUB_TOKEN（+ 可选 YOMITOMO_GITHUB_REPO，默认 luzhuo1/yomitomo）
//   或 bridge/config.json（见 config.example.json，已被 .gitignore 忽略）
// Token 用 Fine-grained PAT：只选该仓库，权限只给 Issues 读写。
//
// 协议：平板提问建 Issue（标题 [土土] 书名，label tutu-ask，body 含
// <!-- tutu-ask --> + JSON 块）；本脚本回复为带 <!-- tutu-reply -->
// 标记的评论并关闭 Issue；平板轮询评论把回复写回讨论串。
// 已有 tutu-reply 评论的 Issue 视为已处理，不重复输出。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const API_BASE = process.env.GITHUB_API_URL || 'https://api.github.com';

function loadConfig() {
  let file = {};
  const cfgPath = path.join(here, 'config.json');
  if (fs.existsSync(cfgPath)) file = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const cfg = {
    repo: process.env.YOMITOMO_GITHUB_REPO || file.repo || 'luzhuo1/yomitomo',
    token: process.env.GITHUB_TOKEN || file.token || '',
  };
  if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) {
    console.error(`仓库格式应为 owner/repo，收到：${cfg.repo}`);
    process.exit(2);
  }
  if (!cfg.token) {
    console.error('缺少 GitHub Token：设置 GITHUB_TOKEN 或 bridge/config.json（见 config.example.json）');
    process.exit(2);
  }
  return cfg;
}

let cfg;
async function gh(method, apiPath, body) {
  const res = await fetch(`${API_BASE}${apiPath}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${cfg.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data?.message || text.slice(0, 200);
    throw new Error(`GitHub API ${method} ${apiPath} 失败：HTTP ${res.status} ${msg}`);
  }
  return data;
}

const repoPath = () => {
  const [owner, repo] = cfg.repo.split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
};

/** 从 Issue body 的 JSON 块解析问题；不是土土提问返回 null。 */
function parseAsk(issue) {
  const body = issue.body || '';
  if (!body.includes('<!-- tutu-ask -->') && !issue.title.startsWith('[土土]')) return null;
  const m = body.match(/```json\s*([\s\S]*?)```/);
  if (!m) return null;
  try {
    const data = JSON.parse(m[1]);
    if (!data.id || !data.question) return null;
    return { ...data, issueNumber: issue.number, issueUrl: issue.html_url };
  } catch {
    return null;
  }
}

async function listAskIssues() {
  // 先按 label 查；label 不存在时 GitHub 返回空，再退回全量 open 过滤。
  let issues = await gh('GET', `${repoPath()}/issues?state=open&labels=tutu-ask&per_page=100`);
  if (!Array.isArray(issues) || !issues.length) {
    issues = await gh('GET', `${repoPath()}/issues?state=open&per_page=100`);
  }
  return (Array.isArray(issues) ? issues : [])
    .filter((i) => !i.pull_request)
    .map((issue) => ({ issue, ask: parseAsk(issue) }))
    .filter((x) => x.ask);
}

async function hasReply(issueNumber) {
  const comments = await gh('GET', `${repoPath()}/issues/${issueNumber}/comments?per_page=100`);
  return (Array.isArray(comments) ? comments : [])
    .some((c) => typeof c.body === 'string' && c.body.includes('<!-- tutu-reply -->'));
}

async function replyToIssue(issueNumber, text) {
  await gh('POST', `${repoPath()}/issues/${issueNumber}/comments`, {
    body: `<!-- tutu-reply -->\n\n${text.trim()}`,
  });
  await gh('PATCH', `${repoPath()}/issues/${issueNumber}`, { state: 'closed' });
}

const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: node bridge/check-asks.mjs | --reply <id> (--text 内容 | --text-file 文件) | --reply-issue <number> (--text 内容 | --text-file 文件)');
    return;
  }
  cfg = loadConfig();
  const replyId = argValue('--reply');
  const replyIssue = argValue('--reply-issue');

  if (replyId || replyIssue) {
    const text = argValue('--text')
      ?? (argValue('--text-file') ? fs.readFileSync(argValue('--text-file'), 'utf8') : '');
    if (!text.trim()) { console.error('回复内容为空'); process.exit(2); }
    let issueNumber = replyIssue ? Number(replyIssue) : undefined;
    if (!issueNumber) {
      const found = (await listAskIssues()).find((x) => x.ask.id === replyId);
      if (!found) {
        console.error(`找不到 id=${replyId} 的未关闭土土 Issue（可能已回复关闭）`);
        process.exit(1);
      }
      issueNumber = found.issue.number;
    }
    await replyToIssue(issueNumber, text);
    console.log(JSON.stringify({ ok: true, replied: replyId ?? null, issueNumber }));
    return;
  }

  const asks = [];
  for (const { issue, ask } of await listAskIssues()) {
    if (await hasReply(issue.number)) continue; // 已回复（待平板收取/关闭）
    asks.push(ask);
  }
  asks.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  console.log(JSON.stringify(asks, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
