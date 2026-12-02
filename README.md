# 打印台（feishu-print-dock）

飞书多维表格边栏插件：标签排版打印 / Word 模板套打 / 排版写回附件列。SPEC：`../docs/specs/2026-09-02-print-dock-v1.md`

## 快速命令

```bash
npm install
npm run dev        # 本地调试 :3000（多维表格「扩展脚本」粘贴 URL 加载）
npm test           # vitest（222 例：grid/serialize/template/templateErrors/persist/records/writeback/writeback-confirm/receipt/receiptView/wordMergeView/labelPrintView/beforeprint/fitPreview/html2canvas-cors）
npm run typecheck
npm run build      # 产物 dist/（须提交，官方托管契约）
```

## 关键约定

- **Word 套打的占位解析只有一个入口**：`src/engine/template.ts` 的 `extractTags`。占位清单直接取自 docxtemplater 的编译结果（引擎会替换的全部部件：正文、页眉、页脚、脚注、批注、文档属性），和填充是同一份，界面校验与填充因此不会不一致。不要再加第二套解析（如对正文文本跑正则），也不要改用引擎自带的 `getTags()`——它漏 `.dotx`/`.docm` 模板的正文、脚注批注文档属性，还会吞掉 `constructor` 这类与原型方法同名的占位。2026-12-02 的页眉页脚占位丢失、带空格占位填出 `undefined` 都是因为存在第二套解析，见 `../docs/evidence/2026-12-02-print-dock-word-merge-fixes.md`
- **`extractTags` 和 `detectSyntaxHints` 永不抛异常**：压缩包目录完好但某个部件的解压流损坏时，读任何部件都可能抛错（解压库抛的是裸字符串）。调用方不做兜底，所以这两个函数内部整体兜住，读不出来一律返回 `not_docx`
- **引擎选项只有一份**（`ENGINE_OPTIONS`）：解析和填充共用。`syntax.changeDelimiterPrefix` 置空是为了关掉引擎默认开着的 `{=[ ]}` 更换分隔符语法——不关的话 `{=价格}` 报英文错，`{=[ ]}` 之后的 `{占位}` 既不列出也不填充
- **写回是覆盖语义，确认在 `writeBackBatch` 内部**：调用方只传 `confirmOverwrite` 回调；待写记录的现有附件里有非本插件文件时先确认，未确认不渲染不写。「是否本插件产物」按 **expectedName 完全一致**判定（2026-12-02 收紧：每个 WriteBackItem 必须带将写入的文件名，现有附件全部等于它才免确认——只看 `-label.png`/`-套打-pN.png` 后缀会放过改标题前的旧产物）。`src` 下除 `writeback.ts` 外不得出现 `setValue` / `setCellValue` / `setRecord` / `addRecord` / `addField` / 上传接口这些名字（`tests/writeback-confirm.test.ts` 用源码扫描守着）
- **docx 上传/恢复先过解压实时限流**（`template.ts` 的 `verifyInflateBudget`）：zip 目录里的声明尺寸可伪造，按实际解压字节掐 zip bomb（单条目 = 声明值 + 64KB 余量，累计 100MB）。声明值取 pizzip 条目 `_data.uncompressedSize`——pizzip **没有** JSZip 的 `unsafeOriginalSize`，用错属性预算基线恒 0
- **宿主 id 与模板持久化三层防线**（2026-12-02「面板重开模板消失」修复）：① App 启动用 `resolveBaseSelection` 带退避重试拿 baseId/tableId（握手前调用会抛错）；② id 未就绪（`isPlaceholderId`）时视图跳过一切持久化读写并提示；③ IndexedDB 缺 templates 表时自动升版重建（`openDbWithStore`），存储失败 `console.error` 留痕不静默
- **预览渲染关掉嵌入片段**：两处 `renderAsync` 的第 4 个参数都传 `{ renderAltChunks: false }`（第 3 个是样式容器，不传）。库默认会把文档里嵌入的 HTML 片段放进一个没有沙箱的 iframe，里面的脚本在插件自己的源里执行
- **预览里的超链接不在插件内跳转**：`WordMerge.tsx` 的 `onPreviewClick` 拦截预览区的链接点击，http/https/mailto/tel 交给宿主新窗口打开，其余只拦不开。docx-preview 渲染出的 `<a>` 没有 `target`，不拦的话点一下插件自己就跳到外站
- **标签排版写回时截图按 `recordId` 现找那一格**，不要提前攥住 DOM 节点：写回要持续一段时间，排版一变同一个节点上就是另一条记录
- 模板 `.rels` 里的外部关系：只有「超链接类型 + 协议在白名单（http/https/mailto/tel）」放行（Transitional 与 Strict 两种命名空间都算超链接），其余一律拒绝，读不懂的 `.rels` 也拒绝
- 示例模板：`store-assets/word-merge-sample-template.docx`（注意仓库根 `.gitignore` 忽略了 `*.docx`，入库需 `git add -f`）

## 官方契约（docs/官方边栏插件开发指南.md）

- `package.json.output = "dist"`；dist 提交入仓库；Vite `base: './'`；hash 路由（单页无路由）
- i18n 三语：locales/{zh,en,jp}.json（i18next）
- useTheme 浅深主题；垂直布局适配侧栏宽度；变化监听
- 数据安全：记录与模板内容不主动上传（依赖全 npm 内嵌，无 CDN/遥测）

## 发布链路

```
本仓库(gitee monorepo, 工作区备份)
  → git subtree split -P feishu_print_dock -b print-dock-export
  → push print-dock-export 到 github.com/chenjunjiang/feishu-print-dock 的 main 分支
  → Vercel(Gumu1 team) 自动部署生产 → print-dock.snapdiff.app
```

- 注意：只推 gitee **不会**触发部署；必须 split 后推 GitHub main（Vercel 只接 GitHub，不认 gitee）
- split 分支命名 `print-dock-export`；其他子项目同理（feishu-qr-shortcut / feishu-qr-scan-shortcut / feishu-img-watermark-shortcut 各有独立 GitHub 仓库）
- CLI 直接 `vercel --prod` 会被 commit 作者校验拦（全局 git email 是占位邮箱 example.com，非团队成员）——走上面的 split 推送即可
- 上架表单：随 Vercel 生产地址提交（Task 0 阻断项见 SPEC）
