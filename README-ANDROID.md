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

## 今晚已实现（MVP 纵切）

- Capacitor 壳（appId `app.yomitomo.android`），书库列表、删除
- 导入 PDF（系统文件选择器），pdf.js 本地打包渲染（无境外 CDN），
  文本层可选字
- 翻页（按钮 + 手指滑动）、缩放、阅读进度持久化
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
| 划线高亮/想法 | ⚠️ 高亮已实现，想法未 | 挂原 reader-ui 批注侧栏 |
| EPUB/AZW3/MOBI | ❌ 未实现 | 复用 packages/core EPUB 索引 + reader-ui；AZW3/MOBI 解析在桌面 main，需搬运 |
| 网页文章导入 | ❌ 未实现 | core 的 defuddle 提取 + WebView DOMParser 替代 jsdom |
| AI 助手/讨论/@助手 | ❌ 接口已留 | packages/ai 为 fetch 直连，可移植；API key 存安卓 Keystore；ChatGPT OAuth 改系统浏览器+deep link，或先只支持 API key |
| 蒸馏/沉淀 | ❌ 接口已留 | 随 renderer 挂载恢复 |
| 微信读书同步 | ❌ 接口已留 | API 同步可移植；内嵌阅读器降级为外部浏览器打开 |
| embedding 阅读记忆检索 | ❌ 接口已留 | 300M 模型在 WebView 跑 transformers.js 需原型验证性能/发热；不行降级关键词检索（产品红线允许）或原生推理 |
| 备份/恢复 | ❌ 接口已留 | 导出/导入 JSON+原文件到系统文件；与桌面互通靠备份文件（无实时同步） |
| 阅读统计 | ❌ 接口已留 | 本地统计，随 renderer 恢复 |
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

1. 打开应用 → 导入 PDF → 翻页/缩放
2. 手写笔书写：压感粗细变化、手指滑动不留痕、掌根 resting 不误触
3. 橡皮/撤销/换色；杀掉应用重开，笔迹与进度还在
4. 关「手写」长按选字 → 划线 → 重开高亮还在

## 已知问题

- EPUB 尚未支持；扫描版 PDF 无文本层时不能划线（手写不受影响）
- 大 PDF 全文件存 IndexedDB，超大文件（>200MB）未测
- 壳 UI 是纵切验证用界面，不是原 renderer；视觉与桌面不一致，
  挂载原 renderer 后解决
- `apps/android` 在 pnpm workspace 的 `apps/*` 范围内，但今晚用独立
  npm 安装；正式并入 workspace 前需把依赖改 catalog 引用
