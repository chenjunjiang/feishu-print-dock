// B Word 模板套打视图：上传 docx -> 占位映射 -> 批量填充 zip / 单条预览打印 / 写回附件
// 2026-12-02：占位写法提示、无占位/错误写法提示、解析错误三语文案、写回前确认（确认在 writeBackBatch 内部）、
// 预览里的超链接不在插件内跳转
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { bitable } from '@lark-base-open/js-sdk';
import PizZip from 'pizzip';
import { renderAsync } from 'docx-preview';
import html2canvas from 'html2canvas';
import { extractTags, fillTemplate, detectSyntaxHints, verifyInflateBudget, TemplateTags, SyntaxHint, HINTS_WITH_TAGS } from '../engine/template';
import { fitDocxPreview } from '../engine/fitPreview';
import { serializeValue, FieldTypeName, SERIALIZABLE_TYPES } from '../engine/serialize';
import { getSelectedRecordIds, MAX_BATCH_B, MAX_BATCH_C, safeFileName, recordTitleOf } from '../records';
import { writeBackBatch, AttachmentFieldLike } from '../writeback';
import { configKey, isPlaceholderId, loadConfig, saveConfig, contentHash, saveTemplate, loadTemplate } from '../persist';

interface FieldMeta {
  id: string;
  name: string;
  type: number;
}

/** 字段 type 数值 -> 白名单类型名（js-sdk FieldType 枚举对齐）；19=查找引用，值按文本序列化（serializeValue 兜底数组/富文本段） */
const TYPE_MAP: Record<number, FieldTypeName> = {
  1: 'Text',
  2: 'Number',
  3: 'SingleSelect',
  5: 'DateTime',
  7: 'Checkbox',
  15: 'Url',
  19: 'Text',
  1005: 'AutoNumber',
};

const MAX_TEMPLATE_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_BYTES = 200 * 1024 * 1024;

/** 模板错误的展示文案：有错误码用三语文案；语言包里没有对应文案时退回引擎的中文兜底 */
function templateErrorText(t: TFunction, r: TemplateTags): string {
  if (r.code) {
    const key = `merge.err.${r.code}`;
    const text = t(key, r.params ?? {});
    if (text !== key) return text;
  }
  return r.reason ?? '';
}

/**
 * docx-preview 的渲染选项（renderAsync 的第 4 个参数；第 3 个是样式容器，保持不传）。
 * renderAltChunks 必须关：默认开着时，文档里嵌入的片段（altChunk）会被原样当成 HTML 放进一个没有沙箱的 iframe——
 * 里面的 <script> 在插件自己的源里执行，<img> 会向外发请求。模板是用户从别处拿来的文件，这一层不能开
 */
const PREVIEW_OPTIONS = { renderAltChunks: false } as const;
/** renderAsync(data, 容器, 样式容器, 选项)：样式容器沿用默认行为（不单独传） */
const renderDocxInto = (container: HTMLElement, docx: ArrayBuffer) => renderAsync(docx, container, undefined, PREVIEW_OPTIONS);

/** 把一份填好的 docx 渲染成首页 PNG：离屏容器里渲染，用完即移除。出不来图时抛错，由写回流水线记为该条失败 */
async function renderFirstPagePng(docx: Uint8Array): Promise<Blob> {
  const holder = document.createElement('div');
  holder.style.position = 'fixed';
  holder.style.left = '-9999px';
  document.body.appendChild(holder);
  try {
    await renderDocxInto(holder, docx.buffer as ArrayBuffer);
    // useCORS: true 防御性统一——docx 内嵌图为 blob: 不受影响，外链图防静默丢图
    const canvas = await html2canvas(holder, { scale: 1.5, backgroundColor: '#ffffff', useCORS: true });
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) throw new Error('preview image could not be generated');
    return blob;
  } finally {
    holder.remove();
  }
}

/**
 * 预览区里的超链接：模板允许带超链接后，预览里会出现 <a href>。
 * 直接点击会让插件自己跳到外站（外站普遍禁止内嵌，结果是插件白屏），所以一律拦下，改交给宿主在新窗口打开。
 * 只放行模板检查已经允许的四种协议；锚点（#）不出插件，直接忽略
 */
const OPENABLE_LINK = /^(https?:|mailto:|tel:)/i;

function onPreviewClick(e: React.MouseEvent<HTMLDivElement>) {
  const anchor = (e.target as HTMLElement).closest?.('a');
  if (!anchor) return;
  e.preventDefault();
  const href = anchor.getAttribute('href') ?? '';
  if (OPENABLE_LINK.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
}

export default function WordMerge({ baseId, tableId }: { baseId: string; tableId: string }) {
  const { t } = useTranslation();
  const [template, setTemplate] = useState<{ name: string; data: Uint8Array; hash: string } | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  /** 模板里的可疑写法（<< >>、全角括号、合并域、占位前的 $、嵌入的文档片段）；只用于提示 */
  const [syntaxHints, setSyntaxHints] = useState<SyntaxHint[]>([]);
  const [fields, setFields] = useState<FieldMeta[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [templateRestored, setTemplateRestored] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);

  // 字段清单
  useEffect(() => {
    (async () => {
      try {
        const table = await bitable.base.getActiveTable();
        const metas = await table.getFieldMetaList();
        setFields(metas.map((f) => ({ id: f.id, name: f.name, type: f.type })));
      } catch (e) {
        setError(String(e).slice(0, 150));
      }
    })();
  }, [baseId, tableId]);

  // 启动时恢复 IndexedDB 模板（键 = 持久化保存的 hash）；宿主 id 没就绪时不读，等 id 解析后 effect 重跑
  const idsReady = !isPlaceholderId(baseId, tableId);
  useEffect(() => {
    if (!idsReady) return;
    (async () => {
      const key = configKey(baseId, tableId, 'merge', 'currentTemplate');
      const hash = loadConfig<string>(key);
      if (!hash) return;
      const stored = await loadTemplate(hash);
      if (!stored) return;
      const data = stored.data instanceof Uint8Array ? stored.data : new Uint8Array(stored.data);
      // 解压实时限流（恢复的模板与上传的模板过同一道防线）
      const budget = await verifyInflateBudget(data);
      if (!budget.ok) {
        setError(templateErrorText(t, { ...budget, ok: false, tags: [] }));
        return;
      }
      const r = extractTags(data);
      if (!r.ok) {
        // 以前保存的模板按现在的规则校验不过（如占位带空格）：显示原因，不静默吞掉
        setError(templateErrorText(t, r));
        return;
      }
      setTemplate({ name: stored.name, data, hash });
      setTags(r.tags);
      setSyntaxHints(detectSyntaxHints(data));
      setTemplateRestored(true);
    })();
  }, [baseId, tableId, idsReady, t]);

  const onUpload = useCallback(
    async (file: File) => {
      setError('');
      setTemplateRestored(false);
      if (file.size > MAX_TEMPLATE_BYTES) {
        setError('模板超过 10MB 上限');
        return;
      }
      const data = new Uint8Array(await file.arrayBuffer());
      // 解压实时限流：声明值可伪造，按实际输出字节掐断 zip bomb（先于解析）
      const budget = await verifyInflateBudget(data);
      if (!budget.ok) {
        setError(templateErrorText(t, { ...budget, ok: false, tags: [] }));
        return;
      }
      const r = extractTags(data);
      if (!r.ok) {
        setError(templateErrorText(t, r));
        return;
      }
      const hash = contentHash(data);
      setTemplate({ name: file.name, data, hash });
      setTags(r.tags);
      setSyntaxHints(detectSyntaxHints(data));
      if (!idsReady) {
        // 独立打开调试（无宿主）时没有键空间可持久化：本次会话内有效即可，提示说清楚
        setStatus(t('merge.storageNotReady'));
        return;
      }
      await saveTemplate(hash, file.name, data);
      saveConfig(configKey(baseId, tableId, 'merge', 'currentTemplate'), hash);
    },
    [baseId, tableId, idsReady, t],
  );

  /** 占位 -> 字段名映射有效性（占位名即字段名；缺失红色标注 + 执行禁用） */
  const missingTags = tags.filter((tag) => !fields.some((f) => f.name === tag));

  const fillForRecords = useCallback(
    async (onlyFirst = false) => {
      if (!template) return null;
      const sel = await getSelectedRecordIds(MAX_BATCH_B);
      if (!sel.ok) {
        setError(sel.reason!);
        return null;
      }
      const table = await bitable.base.getActiveTable();
      const out: { recordId: string; title: string; docx: Uint8Array }[] = [];
      const ids = onlyFirst ? sel.recordIds.slice(0, 1) : sel.recordIds;
      for (const recordId of ids) {
        // 用无原型对象攒值：字段名可能是 __proto__ 这类名字，普通对象上按键赋值会被静默丢弃
        const values: Record<string, string> = Object.create(null);
        let primaryTitle = recordId.slice(-6);
        for (const tag of tags) {
          const meta = fields.find((f) => f.name === tag);
          if (!meta) continue;
          try {
            const field = await table.getField(meta.id);
            const raw = await (field as unknown as { getValue(recordOrId: string): Promise<unknown> }).getValue(recordId);
            const typeName = TYPE_MAP[meta.type];
            if (typeName && SERIALIZABLE_TYPES.includes(typeName)) {
              const ser = serializeValue(typeName, raw);
              values[tag] = ser.ok ? ser.text : '';
            } else {
              values[tag] = ''; // 不支持类型显式空（UI 已标注）
            }
            if (primaryTitle === recordId.slice(-6)) primaryTitle = recordTitleOf(recordId, raw);
          } catch {
            values[tag] = '';
          }
        }
        out.push({ recordId, title: primaryTitle, docx: fillTemplate(template.data, values) });
      }
      return out;
    },
    [template, tags, fields],
  );

  const doDownloadZip = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const filled = await fillForRecords();
      if (!filled) return;
      const zip = new PizZip();
      const usedNames = new Map<string, number>();
      let total = 0;
      for (const f of filled) {
        let name = safeFileName(f.title, '套打', 'docx');
        const n = usedNames.get(name) ?? 0;
        usedNames.set(name, n + 1);
        if (n > 0) name = name.replace('.docx', `(${n + 1}).docx`);
        total += f.docx.length;
        if (total > MAX_ZIP_BYTES) {
          setError('输出超过 200MB 上限，请分批处理');
          return;
        }
        zip.file(name, f.docx);
      }
      const blob = zip.generate({ type: 'blob', compression: 'DEFLATE' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '套打.zip';
      a.click();
      URL.revokeObjectURL(a.href);
    } finally {
      setBusy(false);
    }
  }, [fillForRecords]);

  const doPreview = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const filled = await fillForRecords(true);
      if (!filled || filled.length === 0 || !previewRef.current) return;
      previewRef.current.innerHTML = '';
      previewRef.current.style.height = ''; // 清掉上次缩放留下的固定高度
      await renderDocxInto(previewRef.current, filled[0].docx.buffer as ArrayBuffer);
      fitDocxPreview(previewRef.current); // A4 实宽缩进面板，防 flex 居中裁左
    } catch (e) {
      setError(String(e).slice(0, 150));
    } finally {
      setBusy(false);
    }
  }, [fillForRecords]);

  const doPrint = useCallback(() => {
    window.print();
  }, []);

  const doWriteBack = useCallback(async () => {
    if (!previewRef.current || !template) return;
    setBusy(true);
    setStatus('');
    setError('');
    try {
      const sel = await getSelectedRecordIds(MAX_BATCH_C);
      if (!sel.ok) {
        setError(sel.reason!);
        return;
      }
      const table = await bitable.base.getActiveTable();
      // 写回目标 = 表中第一个附件字段
      const metas = await table.getFieldMetaList();
      const attMeta = metas.find((f) => f.type === 17);
      if (!attMeta) {
        setError('表中没有附件字段可写回');
        return;
      }
      const field = (await table.getField(attMeta.id)) as unknown as AttachmentFieldLike;
      const filled = await fillForRecords();
      if (!filled) return;
      // 写回是覆盖语义。覆盖确认由 writeBackBatch 统一把关（SPEC Task 0.2 决策表）：
      // 现有附件里有非本插件文件时先确认，确认通过才开始逐条渲染；用户取消时一次渲染都不做
      // 单条预览图（单页 png；多页 docx 每页一图的完整实现依 Task 0.2 契约扩展）
      const r = await writeBackBatch(
        field,
        filled.map((f) => {
          const name = safeFileName(f.title, '套打-p1', 'png');
          return {
            recordId: f.recordId,
            expectedName: name,
            files: async () => {
              const blob = await renderFirstPagePng(f.docx);
              return [{ name, blob }];
            },
          };
        }),
        {
          confirmOverwrite: () => window.confirm(t('writeback.confirm', { field: attMeta.name })),
          onProgress: (p) => setStatus(`${t('writeback.progress')}: ${p.done}/${p.total}`),
        },
      );
      if (r.unconfirmed) {
        setStatus(t('writeback.cancelled'));
        return;
      }
      setStatus(
        r.ok
          ? `${t('writeback.done')} (${r.succeeded.length})`
          : `${t('writeback.failed')}: ${r.failed.map((x) => x.recordId.slice(-4)).join(', ')}`,
      );
    } finally {
      setBusy(false);
    }
  }, [fillForRecords, template, t]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8 }}>
      <label>
        {t('merge.upload')}
        <input
          type="file"
          accept=".docx"
          onChange={(e) => e.target.files?.[0] && onUpload(e.target.files[0])}
        />
      </label>
      <div style={{ fontSize: 12, color: 'var(--pd-text-secondary)' }}>{t('merge.syntaxHint')}</div>
      {template && (
        <div style={{ fontSize: 12, color: 'var(--pd-text-secondary)' }}>
          {template.name}
          {templateRestored && ` · ${t('merge.templateSaved')}`}
        </div>
      )}
      {template && tags.length === 0 && (
        <div style={{ color: 'var(--pd-error)' }}>
          {t('merge.noTags')}
          {syntaxHints.length > 0 && `${t('merge.noTagsHints')}${syntaxHints.map((h) => t(`merge.hint.${h}`)).join(t('merge.hintSep'))}`}
        </div>
      )}
      {/* 识别到占位时仍然要提示的写法（如占位前多了 $、嵌入了文档片段），逐条显示 */}
      {tags.length > 0 &&
        syntaxHints
          .filter((h) => HINTS_WITH_TAGS.includes(h))
          .map((h) => (
            <div key={h} style={{ fontSize: 12, color: 'var(--pd-warning, #d97706)' }}>
              {t(`merge.hint.${h}`)}
            </div>
          ))}
      {tags.length > 0 && (
        <div>
          <div style={{ fontWeight: 600 }}>{t('merge.tags')}</div>
          <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
            {tags.map((tag) => {
              const missing = missingTags.includes(tag);
              const meta = fields.find((f) => f.name === tag);
              const unsupported = meta && !TYPE_MAP[meta.type];
              return (
                <li key={tag} style={{ color: missing || unsupported ? 'var(--pd-error)' : undefined }}>
                  {tag}
                  {missing && ` — ${t('merge.tagMissing')}`}
                  {unsupported && ` — ${t('merge.tagUnsupported')}`}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button disabled={busy || !template || missingTags.length > 0} onClick={doDownloadZip}>
          {t('merge.downloadZip')}
        </button>
        <button disabled={busy || !template || missingTags.length > 0} onClick={doPreview}>
          {t('merge.preview')}
        </button>
        <button disabled={busy || !template} onClick={doPrint}>
          {t('common.print')}
        </button>
        <button disabled={busy || !template || missingTags.length > 0} onClick={doWriteBack}>
          {t('common.writeBack')}
        </button>
      </div>
      <div style={{ fontSize: 12, color: 'var(--pd-text-secondary)' }}>{t('merge.batchNote')}</div>
      {error && <div style={{ color: 'var(--pd-error)' }}>{error}</div>}
      {status && <div>{status}</div>}
      <div
        ref={previewRef}
        className="print-area"
        onClick={onPreviewClick}
        style={{ background: '#fff', maxWidth: '100%', overflow: 'auto' }}
      />
    </div>
  );
}
