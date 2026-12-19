# AGENTS.md — Codex Gemini Quota Widget

Windows 任务栏常驻的 AI 额度监控组件（Electron 31 + 原生 JS，CommonJS）。
5 个圆环：Codex 周额度 / Gemini 周额度 / Antigravity Gemini 组 / Antigravity Claude·GPT 组 / Colab 计算单元。
基于 stupdada/codex-quota-widget（MIT）修改。

## 环境

- Node.js 24+，Windows 11。依赖只有 electron + electron-builder：`npm install`。
- `rg` 未安装——搜索用 `grep` / `find`。
- 运行/测试都必须在**本机**做：各 provider 依赖本机的登录态和本地服务（见下）。

## 常用命令

| 命令 | 用途 |
|---|---|
| `npm install` | 首次安装依赖 |
| `npm test` | 全部测试（6 个 suite，含 Electron 集成测试，约 1-2 分钟） |
| `npm run dev` / `start` | 开发模式启动（注意会与已部署实例冲突） |
| `npm run build` | electron-builder 打包 → `dist/win-unpacked/` |

## 部署流程（改完代码要生效必须走一遍）

```bash
npm run build
taskkill /IM "Codex Gemini Quota Widget.exe" /F
cp -r dist/win-unpacked/* "/c/Users/denti/Apps/QuotaWidget/"
explorer.exe "C:\Users\denti\Apps\QuotaWidget\Codex Gemini Quota Widget.exe"
```

- 部署目录 `C:\Users\denti\Apps\QuotaWidget`，桌面快捷方式「额度显示」、开机自启（Startup 文件夹的 `Codex Gemini Quota Widget.lnk`）都指向它。**不要动这两个快捷方式**。
- 必须用 `explorer.exe` 启动，使进程独立于开发工具（父进程应为 explorer）。
- 验证：等 ~60s 后读 `%APPDATA%\codex-quota-widget\quota-cache.json`，确认各 provider `savedAt` 更新。
- 截图验证：该窗口是透明分层窗口，`CopyFromScreen` 抓不到，用 `PrintWindow`（PW_RENDERFULLCONTENT）对其 HWND 截图。

## 架构

```
src/main/        Electron 主进程：窗口/托盘/停靠、各 provider 服务、quota-store（缓存+10min 刷新+30min 陈旧窗口）
src/main/*-service.js   各 provider 数据读取
src/main/colab-auth.js  Colab PKCE 授权流（点圆环 → 浏览器授权 → 弹窗粘授权码）
src/renderer/    圆环 HUD（index.html + renderer.js + styles.css）
src/shared/compact-layout.js  停靠尺寸计算（5 环 ≈ 470px 宽）
scripts/verify-*.js    各 provider 单元测试 + Electron 集成测试
assets/providers/      各应用图标（环中心）
```

## Provider 数据通路（改之前先读）

| Provider | 来源 | 关键约束 |
|---|---|---|
| Codex | 本地 Codex CLI/服务 | 读超时 25s |
| Gemini | 专用 Chrome profile `..\AppData\Roaming\codex-quota-widget-gemini-chrome`（dayan wang / Ultra 已登录）headless 打开 `gemini.google.com/usage`，只解析 "Weekly limit" 行 | 登录态过期 → `GEMINI_LOGIN_REQUIRED`，点圆环重开登录；profile 被占用时跳过该轮 |
| Antigravity | 优先桌面版 daemon（`~/.gemini/antigravity/daemon/hub_*.json` + Connect RPC RetrieveUserQuotaSummary）；桌面版没开时回退 CLI `~/.gemini/antigravity/bin/agy.exe usage --json` | 只取 `window === "weekly"` 的 bucket，分 Gemini / Claude·GPT 两组 |
| Colab | `%APPDATA%\codex-quota-widget\colab-token.json`（OAuth2，dayan wang）；`GET colab.research.google.com/tun/m/ccu-info?authuser=0`，Bearer + `X-Colab-Client-Agent`；XSSI 前缀要剥掉；access_token 过期/401 → oauth2 刷新并写回文件 | 余额是计算单元数（非百分比），满环 + 数字显示；refresh_token 失效 → `COLAB_AUTH_REQUIRED` + 点击圆环走 PKCE 授权 |

## 显示规则

- 单次刷新失败：保留上次值，变淡（`data-stale`），tooltip 注明"上次更新 + 本次读取失败"。
- 旧值最多保留 **30 分钟**，或到重置时间为止 → 显示 `--`。
- 任意一家失败不影响其他家；环下方倒计时单位取最短（`6d`/`29h`/`40m`）。
- 剩余 <20% 时数字变红；环保持各家颜色。

## 约定

- 不要提交 `*.bak`（Grok 留下的备份，本地保留）；`artifacts/` 已被 gitignore。
- 不要在错误信息/日志里输出令牌、cookie。
- 测试用例的时序断言要留余量（此前有过 reset 时间跨过 Date.now() 的偶发失败）。
- 版本号改动升 minor/patch 并打 `v*` tag；提交身份用 wangkaisen。
- `TASK-*.md` 是历次需求书，保留作历史参考。
