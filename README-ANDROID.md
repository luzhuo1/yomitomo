# Yomitomo 安卓平板版

目标设备：小米平板 6 Pro + 灵感触控笔二代（4096 级压感）。
上游：xingkaixin/yomitomo（MIT，许可证声明保留在根目录 LICENSE）。
策略：**完整移植**。原 renderer 通过 `window.yomitomoDesktop`（DesktopApi，
约 143 条 IPC 路由）与主进程通信；安卓端在
`apps/android/src/platform/android-desktop-api.ts` 实现同一接口面，
安装到同一全局变量。今晚的壳 UI 消费同一适配层；后续把原 renderer
打包进来（pnpm workspace 别名 `@yomitomo/shared|core|reader-ui|ai`）
即可逐步替换壳 UI，平台层不动。未实现的接口抛 `NotImplementedError`
并点名功能，不静默失败。

## 已实现

第三轮（本轮）：

- **整屏点按翻页**（`apps/android/src/paging.ts`）：PDF/EPUB/文章统一
  「下一屏」——点阅读区下半屏向下整屏滚动（留约两行重叠避免断句）、
  点上半屏上一屏；**下一屏可跨页/跨章**：当前页剩余不足一屏时一次
  点按直接跨到下一页并在新页继续滚完这一屏（carry 补足位移），
  不在页边界停住、不用多点一次，上一屏同理；跨页按实际落点保存
  页码+页内滚动比例。手指滑动不翻页、不滚屏（`touch-action:none`
  + 点按判定，防误触）；仅 PDF 缩放放大时手指拖动平移局部。长按选字、
  有选区、批注面板打开时点按不翻屏。按钮改为「上一屏/下一屏」，
  键盘 PageDown/PageUp/空格/方向键同样翻屏。PDF 进度保存页码+页内
  滚动比例，重开恢复到屏位置。
- **手写笔快捷键翻屏**：监听 pen 的 PointerEvent `button===2`
  （安卓 BUTTON_STYLUS_PRIMARY 在 Chromium 通常映射为右键），短按
  下一屏、长按（≥550ms）上一屏，侧键不落墨；橡皮键（button 5）
  保留擦除。设置页「阅读与翻页」可开关。**真机验证项**：小米平板
  6 Pro 灵感触控笔侧键可能被系统全局手势（笔快捷方式）吞掉，
  WebView 收不到事件——需在系统设置里关掉笔按键全局动作后实测
  短按/长按是否翻屏；若系统把侧键映射成按键事件，PageDown 通道
  已覆盖。
- **页面结构与操作流程按原版复刻**（不只是配色，`src/shell.ts`）：
  顶层左侧栏导航（字标 → 阅读库/阅读记忆/助手/统计 → 底部设置，
  阅读器全屏隐藏侧栏）；阅读库顶栏搜索 +「＋」添加菜单、
  「继续阅读」横条、书架网格卡（封面+进度线、作者、来源徽章、
  批注/沉淀计数，点卡打开、「…」删除）；阅读器顶栏
  「← 阅读库」+ 居中书名 + 底部进度条，顶栏下方居中悬浮胶囊
  工具栏（目录/批注/翻屏/字号或缩放/手写），批注卡轨在右侧
  开合、点卡进讨论；划线走原版选字浮动菜单
  （复制/划线/记录想法/问一下），不再用工具栏按钮；阅读记忆
  分段页签（沉淀/问书库/重新审视）；设置左侧分类栏
  （通用/模型与路由/数据来源/数据管理/关于）+ 面包屑。
  术语对齐原版：「沉淀」而非「蒸馏」。仍是壳 UI 实现，
  未挂原 renderer；合集、批注卡与正文纵向对齐、讨论独立窗、
  助手多角色等原版细节未复刻。

第二轮：

- **EPUB 导入与阅读**：自研 ZIP（DecompressionStream）+ OPF/spine/TOC
  （EPUB3 nav / EPUB2 NCX）解析，无外部依赖；章节渲染、目录、翻章、
  字号、滚动进度恢复、内链跳章、图片 blob 化、脚本消毒。
  划线锚点为 quote+上下文（对齐桌面 TextAnchor 思路），改字号不漂移；
  点划线打开批注面板。AZW3/MOBI 未做。
- **网页文章导入**：粘贴 URL，CapacitorHttp 原生抓取（绕 CORS），
  轻量 readability 提取（语义标签优先、链接密度评分、去噪、链接
  绝对化），存为文章在文本阅读器里读，可划线/提问。
- **AI 助手**：设置页填 OpenAI 兼容接口（baseURL/API key/模型/助手名，
  本机存储），测试连接、拉模型列表；阅读页选中文本「问 AI」，
  批注面板里写想法、发评论、@助手 提问（带原文+上下文+讨论历史）。
  只在显式点击时调用（产品红线）。ChatGPT OAuth 未做。
- **召唤土土桥接**：与模型通道并存的异步提问，走 GitHub Issues
  中转（不占 EMQX 额度）。设置页填仓库（默认 `luzhuo1/yomitomo`）与
  Fine-grained Token（仅该仓库 Issues 读写，本机存储不进备份），
  批注讨论里 @土土 提问即在仓库建 Issue（标题 `[土土] 书名`，
  label `tutu-ask`，body 含原文/上下文/问题与机器可读 JSON 块）；
  土土以带 `<!-- tutu-reply -->` 标记的评论回复并关闭 Issue，
  平板打开时及每分钟轮询评论，回复写回讨论串（署名 @土土）并弹
  提示。离线本地排队、讨论串显示等待状态。土土侧
  `bridge/check-asks.mjs` 列问题/发回复，Token 创建与定时检查方式
  见 `bridge/README.md`。
- **蒸馏**：选一本书的划线聚合生成卡片（引文+想法原样），可编辑、
  可选 AI 润色、导出 Markdown、删除；删书后卡片保留。
- **备份/恢复**：导出 JSON（书库/划线/想法/讨论/笔迹/蒸馏/统计，
  可选含原文件 base64，不含 API key），系统分享或下载；
  导入为合并覆盖、不删除现有数据。
- **阅读统计**：阅读时长（可见时累计）、翻页/翻章、划线数；
  今日/累计/最近 7 天/按书。
- **阅读记忆**：关键词检索划线/想法/蒸馏（无 AI 可用）；
  embedding 语义检索留设置入口说明，待原型验证。
- **微信读书同步**：官方 Gateway API（用户自己的 wrk- API Key，
  本机存储、不进备份）。设置页验证并保存 Key、立即同步/强制全量；
  书架书籍进本地书库（微信读书来源，进度/划线数展示，点开看
  简介与全部划线想法，可跳微信读书 App 阅读），划线与想法同步为
  本地批注（确定性 id 增量 upsert，远端删除的同步批注会移除，
  本地批注不动），阅读时长计入统计。增量同步按书架 sort +
  划线/想法计数跳过无变化的书。同步只在用户点按时联网。
- 以上均已挂到 DesktopApi 适配层对应路由（ebook.importFile、
  article.importUrl、provider.*、data.backup/restore、
  library.distillations.list/quickSearch、readingMemory.library.search、
  weRead.test/sync/getState/getBook/queryReadingStats、article.readStatsSummaries）。

第一轮（MVP 纵切）：

- Capacitor 壳（appId `app.yomitomo.android`），书库列表、删除
- 导入 PDF（系统文件选择器），pdf.js 本地打包渲染（无境外 CDN），
  文本层可选字
- 翻页（第三轮改为整屏点按，见上）、缩放、阅读进度持久化
- **手写笔墨迹层**：只响应 `pointerType==='pen'`（手指滚动/翻页，
  天然防误触），读 pressure/tilt，`getCoalescedEvents` 平滑，
  压感变粗细；颜色/粗细/橡皮（工具栏或笔身键）/撤销；
  笔迹矢量存储（点列+压感），锚定 PDF 页码+归一化坐标，
  关掉重开还在
- 划线高亮：选字后保存，锚定页码+归一化矩形+原文
- 存储：IndexedDB（书文件、进度、笔迹、高亮）。数据模型对齐桌面端
  书/批注概念，后续换 `@capacitor-community/sqlite` 是存储层替换

## 功能对照表

| 原版功能 | 安卓状态 | 计划/降级方案 |
| --- | --- | --- |
| PDF 导入/阅读 | ✅ 已实现 | 后续换回原 pdfium 渲染管线 |
| 手写笔批注 | ✅ 已实现（新增，桌面没有） | EPUB 手写锚段落，见下 |
| 划线高亮/想法/讨论 | ✅ PDF/EPUB/文章划线、想法、评论、@助手 | 选字浮动菜单+批注卡轨按原版流程；卡轨未与正文纵向对齐 |
| EPUB | ✅ 导入/目录/阅读/划线 | AZW3/MOBI 未实现，解析在桌面 main，需搬运 |
| 网页文章导入 | ✅ URL 抓取+正文提取 | 提取为轻量实现，非桌面 defuddle 全量 |
| AI 助手/讨论/@助手 | ✅ OpenAI 兼容接口、选段提问、讨论串 | API key 暂存 localStorage，待 Keystore；ChatGPT OAuth 未做 |
| 召唤土土桥接/@土土 | ✅ GitHub Issues 异步提问，与模型通道并存 | 设置页填仓库+Fine-grained Token（仅 Issues 读写）；离线排队、轮询回复提示；土土侧脚本 `bridge/check-asks.mjs`，见 `bridge/README.md`；未真机实测 |
| 沉淀 | ✅ 聚合划线成卡、编辑、AI 润色、导出 MD | 桌面沉淀流程的完整形态待 renderer 挂载 |
| 微信读书同步 | ✅ 书架/划线/想法/阅读统计增量同步 | 内嵌阅读器降级为跳微信读书 App/外部浏览器；无真实 Key 未实测 |
| embedding 阅读记忆检索 | ⚠️ 关键词检索已实现，语义检索待原型 | 300M 模型在 WebView 跑 transformers.js 需验证性能/发热；或原生推理 |
| 备份/恢复 | ✅ JSON 导出/合并导入，可选含原文件 | 与桌面互通靠备份文件（无实时同步） |
| 阅读统计 | ✅ 时长/翻页/划线，今日/7天/按书 | 本地统计 |
| 双语翻译 | ❌ 接口已留 | 随 AI provider 一起 |
| 应用锁 | ❌ 接口已留 | PIN + Keystore |
| 区域截图 | 🚫 降级 | 安卓无对应形态；改系统截图或整页截图 |
| 多窗口讨论 | 🚫 降级 | 单窗口内面板/抽屉 |
| 自动更新 | 🚫 降级 | 手动装 APK / GitHub Release |
| 托盘/菜单/快捷键 | 🚫 不适用 | 平板触摸+笔交互替代 |

## 构建与安装

本地（有 JDK 21 + Android SDK 时）：

```bash
cd apps/android
npm ci
npm run build
npx cap sync android
cd android && ./gradlew assembleDebug
# APK: android/app/build/outputs/apk/debug/app-debug.apk
```

GitHub Actions：推送 `android` 分支或手动触发
`.github/workflows/android.yml`，在运行结果里下载
`yomitomo-android-apk`，解压得到 APK，传到平板安装
（需允许「安装未知应用」）。

> 注：开发沙箱里 Gradle 守护进程/依赖下载被代理阻断，本地 APK 未能
> 产出；网页构建与类型检查已通过，PDF 解析已用样本验证。
> Actions 路径与班级大屏项目同款，已验证可行。

## 测试清单（平板上）

1. 打开应用 → 导入 PDF → 点下半屏/上半屏整屏翻页、滑动不翻页、缩放
2. 手写笔书写：压感粗细变化、手指滑动不留痕、掌根 resting 不误触
3. 橡皮/撤销/换色；杀掉应用重开，笔迹与进度还在
4. 关「手写」长按选字 → 划线 → 重开高亮还在
5. 导入 EPUB → 目录跳章 → 划线 → 点划线写想法、@助手 提问
6. 导入网页文章链接 → 正文是否干净 → 划线
7. 设置填 AI 接口 → 测试连接 → 选段问 AI
8. 沉淀：选划线生成卡片 → 编辑 → 导出 MD
9. 备份导出（不含/含原文件）→ 导入恢复；统计页数字是否合理
10. 笔侧键短按下一屏、长按上一屏（先在系统设置关笔按键全局手势）；
    设置页关掉「手写笔快捷键翻屏」后侧键不翻屏

## 已知问题

- AZW3/MOBI 尚未支持；扫描版 PDF 无文本层时不能划线（手写不受影响）
- EPUB 手写墨迹未做（流式排版锚点漂移），EPUB 用划线+想法
- 网页提取为轻量实现，复杂站点（需登录/脚本渲染）可能提取失败
- AI API key 暂存 localStorage，未进安卓 Keystore
- 大 PDF 全文件存 IndexedDB，超大文件（>200MB）未测
- 壳 UI 不是原 renderer；页面结构/操作流程已按原版复刻
  （侧栏导航、书架卡、悬浮工具栏、选字菜单、卡轨、设置分类），
  合集/多助手/讨论独立窗/卡轨纵向对齐等待挂载原 renderer
- `apps/android` 在 pnpm workspace 的 `apps/*` 范围内，但今晚用独立
  npm 安装；正式并入 workspace 前需把依赖改 catalog 引用
