# 召唤土土桥接

平板版 Yomitomo 批注讨论里有两个提问通道并存：

- **@助手**：模型 API（设置页填 OpenAI 兼容接口），即时回复。
- **@土土**：本桥接。问题经用户自己的 EMQX（与班级大屏同一 broker）
  异步送到土土，土土回复后写回同一讨论串。离线排队，不花额外费用，
  只消耗土土的对话额度。

## 主题与消息

| 主题 | 方向 | 内容 |
| --- | --- | --- |
| `yomitomo/{channel}/ask` | 平板 → 土土 | `{id, bookTitle, quote, context, question, createdAt}` |
| `yomitomo/{channel}/reply` | 土土 → 平板 | `{id, text, createdAt}` |

QoS 1 + 持久会话（cleanSession=false）：任一端离线时 broker 排队，
上线后自动投递。平板侧问题先存本地排队，连上自动发出；讨论串里
显示「已召唤土土，等待回复…」，回复到达弹提示并写入讨论（署名 @土土）。

## 平板侧配置

设置 →「召唤土土（桥接通道）」：

- MQTT 地址：`wss://你的EMQX地址:8084/mqtt`（WebSocket over TLS）
- 账号/密码：与班级大屏手机端同一账号即可
- 通道：默认 `yomitomo-001`，与土土侧保持一致

## 土土侧脚本

`bridge/check-asks.mjs`，零依赖 Node 脚本。连接参数从环境变量或
`bridge/config.json` 读（复制 `config.example.json` 改，config.json
已被 .gitignore 忽略，凭据不进仓库）：

```bash
export YOMITOMO_MQTT_URL=mqtts://你的EMQX地址:8883
export YOMITOMO_MQTT_USERNAME=土土侧账号
export YOMITOMO_MQTT_PASSWORD=…
export YOMITOMO_MQTT_CHANNEL=yomitomo-001

node bridge/check-asks.mjs                 # 拉未处理问题，输出 JSON 数组
node bridge/check-asks.mjs --reply <id> --text "回复内容"
node bridge/check-asks.mjs --reply <id> --text-file reply.txt
```

已回复的 id 记在 `bridge/.state.json`，重复投递不重复输出。

## 土土如何定时检查并回复

建议节奏（任选其一）：

1. **定时任务**：每 15–30 分钟跑一次 `check-asks.mjs`；输出非空时，
   土土逐条阅读原文与问题、写回复，用 `--reply` 发回；为空则静默。
2. **用户提醒**：用户在聊天里说「看看 Yomitomo 里的问题」时立即检查。
3. 回复要求：围绕原文回答，引用准确，不确定就说不确定；简体中文，
   简洁。回复只发到 reply 主题，不在聊天里重复贴全文（可简短告知已回）。

注意：EMQX 若切白名单 ACL，需给平板账号加
`yomitomo/{channel}/ask` 发布 + `reply` 订阅，土土账号反之。
