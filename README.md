# 湖南电销综合看板

综合看板包括创收分析、人力成本、产能分析和新人分析。GitHub Pages 提供已生成的静态快照。页面及其 HTML 源码均可公开访问。

本仓库和公开看板均不包含 AI 查询或 AI 数据分析师功能。

## 本地生成

使用 Node.js 22 或更新版本，在仓库根目录运行以下命令。

```sh
npm ci
```

如需刷新数据，在仓库根目录创建本地 `config.json`，填入有权限访问源数据的 MySQL 配置。配置文件使用顶层 `database` 对象，字段为 `host`、`port`、`username`、`password`、`database`。

```sh
npm run generate:all
npm run generate:combined
```

第一条生成命令将四张独立看板及 ECharts 写入 `output/`。第二条使用这些快照生成 `output/湖南电销综合看板_预览.html`。如果本地已有这五个文件，可以直接运行第二条命令。

## 发布

本地核对后运行 `npm run build:pages`，生成 `docs/index.html`。GitHub Pages 的发布源为 `main` 分支的 `/docs`。推送该文件即可更新公开快照。

在已配置数据库及 GitHub 推送权限的机器上，也可双击 Windows 的 `一键更新全部看板.bat`，或运行 `node scripts/refresh_and_publish_dashboard.mjs`。脚本依次刷新四张看板、合并并校验页面、提交并推送 `docs/index.html`、核对公开页面。只需发布已核验的本地快照时，给脚本加上 `--publish-existing`。自动发布仅暂存 `docs/index.html`。
