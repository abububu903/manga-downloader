# 漫画下载器

个人离线漫画下载工具：粘贴一个章节页或目录页链接 → 在网页里勾选章节 → 下载到本地，可选打包成 `.cbz`（手机漫画 App 可直接读）。零第三方依赖，只需要 Node.js（18+，用到内置 fetch）。

> 仅供个人备份自己有权阅读的内容，请勿用于传播盗版。

## 两种用法

**1. 网页界面（推荐）**

- 双击 `漫画下载器.app`（或 `启动漫画下载器.command`）→ 后台启动本地服务并自动打开 http://localhost:8765
- 首次打开如果 macOS 提示"无法验证开发者"：右键 App → 打开，或执行
  `xattr -dr com.apple.quarantine 漫画下载器.app`
- 所有网页标签关闭后，本地服务会自动退出，不占后台

**2. 命令行**

```bash
node manga-dl.js <章节或目录URL> [--list] [--cbz] [--out 目录] [--delay 毫秒] [--concurrency n]
```

支持断点续传：中断后重跑同一命令，已下载的图片自动跳过。

## 支持站点

- `cuimh.com`：专用适配器，自动解密图片列表、识别整本目录、按话数排序
- 其他网站：通用静态图廊兜底适配器，从 HTML 直接收集图片直链（不做站点专属解密）

下载失败提示 `fetch failed` 多半是 DNS 污染，把系统 DNS 换成 `1.1.1.1` 或 `8.8.8.8` 再试。

## 文件说明

| 文件 | 作用 |
|---|---|
| `manga-dl.js` | 下载引擎 + 站点适配器（CLI 入口，也被 server.js 引用） |
| `server.js` | 本地服务（http://localhost:8765），任务管理、SSE 进度推送、历史记录 |
| `public/index.html` | 网页界面 |
| `public/assets/` | 页面素材（背景、图标、吉祥物） |
| `漫画下载器.app` | macOS 启动壳（Info.plist + launcher + 图标） |
| `启动漫画下载器.command` | 等效的终端启动脚本 |

## 已知边界

- 仅测试 macOS：打包 cbz 依赖系统 `zip`，选择文件夹依赖 `osascript`
- VIP / 已下架章节会被跳过；站点改版可能导致解析失败
- 历史下载记录保存在本地 `history.json`（已在 .gitignore 中，不会提交）
