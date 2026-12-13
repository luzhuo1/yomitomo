# 召唤土土桥接（GitHub 中转）

平板版 Yomitomo 批注讨论里有两个提问通道并存：

- **@助手**：模型 API（设置页填 OpenAI 兼容接口），即时回复。
- **@土土**：本桥接。问题经 GitHub Issues 异步送到土土，土土回复后
  写回同一讨论串。离线排队，不占 EMQX 额度（原 EMQX 方案已弃用），
  只消耗土土的对话额度。

## 协议

| 步骤 | 内容 |
| --- | --- |
| 平板提问 | 在仓库建 Issue：标题 `[土土] 《书名》`，label `tutu-ask`（无权限加 label 时自动省略），body 含原文/上下文/问题 + `<!-- tutu-ask -->` 后的 JSON 块（`{id, bookId, highlightId, bookTitle, quote, context, question, createdAt}`） |
| 土土回复 | 在该 Issue 发带 `<!-- tutu-reply -->` 标记的评论，然后关闭 Issue |
| 平板收取 | 打开应用时及每分钟轮询等待中 Issue 的评论，回复写入讨论串（署名 @土土）并弹提示，随后确保 Issue 关闭 |

离线或请求失败时问题留在平板本地队列，讨论串显示「问题已排队…」，
连上后自动建 Issue；已发出显示「已召唤土土，等待回复…」。
只在用户显式点 @土土 时外发原文与问题。

## Token（平板与土土侧各一份或共用）

用 **Fine-grained personal access token**，最小权限：

1. GitHub → Settings → Developer settings → Personal access tokens →
   Fine-grained tokens → Generate new token。
2. Repository access 只选 `luzhuo1/yomitomo`（或你填的仓库）。
3. Permissions → Repository permissions → **Issues: Read and write**，
   其余不给。
4. 生成后分别填入平板设置页与土土侧环境变量/本地配置。
   Token 只存本机，不进备份导出、不进仓库。

仓库需开启 Issues（Settings → Features → Issues）。

## 平板侧配置

设置 →「召唤土土（GitHub 中转）」：

- GitHub 仓库：默认 `luzhuo1/yomitomo`
- GitHub Token：上面的 Fine-grained token

「保存并检查回复」会立即发出排队问题并轮询回复；「测试连接」
验证仓库与 Token 的 Issues 权限。

## 土土侧脚本

`bridge/check-asks.mjs`，零依赖 Node（需全局 fetch，Node 18+）。
凭据从环境变量或 `bridge/config.json` 读（复制
`config.example.json` 改，config.json 已被 .gitignore 忽略）：

```bash
export GITHUB_TOKEN=<fine-grained token>
export YOMITOMO_GITHUB_REPO=luzhuo1/yomitomo   # 可选，默认值

node bridge/check-asks.mjs                 # 列未处理问题，输出 JSON 数组
node bridge/check-asks.mjs --reply <id> --text "回复内容"
node bridge/check-asks.mjs --reply <id> --text-file reply.txt
node bridge/check-asks.mjs --reply-issue <number> --text "回复内容"
```

`--reply` 按问题 id 找到对应 Issue，发布 `<!-- tutu-reply -->`
评论并关闭 Issue。已有回复评论的 Issue 不再出现在未处理列表。

## 土土如何定时检查并回复

建议节奏（任选其一）：

1. **定时任务**：每 15–30 分钟跑一次 `check-asks.mjs`；输出非空时，
   土土逐条阅读原文与问题、写回复，用 `--reply` 发回；为空则静默。
2. **用户提醒**：用户在聊天里说「看看 Yomitomo 里的问题」时立即检查。
3. 回复要求：围绕原文回答，引用准确，不确定就说不确定；简体中文，
   简洁。回复只发到 Issue 评论，不在聊天里重复贴全文（可简短告知已回）。
