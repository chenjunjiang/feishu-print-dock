# feishu-print-dock · 打印台

产品形态: B端
项目阶段: 存量（浏览器端应用，print-dock.snapdiff.app）

## 概述

飞书多维表格浏览器端打印应用：标签打印 / Word 套打 / 写回。纯前端形态（无渲染服务依赖），Vercel 托管自定义子域。

## 快速命令

```bash
npm install && npm test   # 组件/单测
npm run build             # 构建产物入库（官方上架要求）
```

## 关键约定

- **Word 套打约束（2026-12-02 七坑复盘，改 template.ts/writeback.ts 前必读）**：别用 `getTags()`；`renderAsync` 选项是第 4 个参数；模板恢复三层修复 + 限流 + expectedName 已在案
- 大陆可达性：对外链接统一 `print-dock.snapdiff.app`；发链接前断代理直连验证
- 商店包手动更新制（2026-12-02 遗留待办：商店包更新）

## 流程

B端存量流程（见全局 CLAUDE.md 第四节）。本仓 git 即产品真源（2026-12-29 自 feishu_table 家族仓迁出；round2 修复线 49ad3eb→6aa8ecd 已含在历史中）。
