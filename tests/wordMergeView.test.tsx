// WordMerge 组件测试（原则 25）：占位写法提示 / 占位清单 / 无占位时的错误写法提示 / 解析错误文案 /
// 写回确认 / 预览里的超链接 / 字段取值到填充的链路
// js-sdk 无浏览器环境，mock 掉 bitable；jsdom 渲染不了 docx 和 canvas，这两个也 mock。
// 这里只验渲染与交互分支，不连真表——真表链路由浏览器 E2E 覆盖。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { renderAsync } from 'docx-preview';
import html2canvas from 'html2canvas';

const { table } = vi.hoisted(() => ({
  table: { getFieldMetaList: vi.fn(), getField: vi.fn(), getActiveView: vi.fn() },
}));

vi.mock('@lark-base-open/js-sdk', () => ({ bitable: { base: { getActiveTable: vi.fn(async () => table) } } }));
// 两个渲染函数只在测试里逐个给实现（jsdom 渲染不了真 docx 和 canvas）
vi.mock('docx-preview', () => ({ renderAsync: vi.fn() }));
vi.mock('html2canvas', () => ({ default: vi.fn() }));

import WordMerge from '../src/views/WordMerge';
import { initI18n } from '../src/i18n';
import { makeDocx, PARA, rel, relsOf, hyperlink, partText, DOC, damageEntry } from './helpers/docx';

initI18n('zh');

/**
 * 表里的字段：文本「姓名」、附件「回写附件」（写回目标——插件固定写表中第一个附件字段，所以它必须排在「照片」前面）、
 * 附件「照片」（占位用它时属于不支持的类型）
 */
const FIELDS = [
  { id: 'name', name: '姓名', type: 1 },
  { id: 'att', name: '回写附件', type: 17 },
  { id: 'photo', name: '照片', type: 17 },
];

function setup(opts: { selected?: string[]; existing?: Record<string, Array<{ name: string }>>; fields?: typeof FIELDS } = {}) {
  table.getFieldMetaList.mockResolvedValue(opts.fields ?? FIELDS);
  table.getActiveView.mockResolvedValue({ getSelectedRecordIdList: vi.fn(async () => opts.selected ?? []) });
  const setValue = vi.fn(async (_recordId: string, _file: File | File[]) => {});
  table.getField.mockImplementation(async (id: string) => {
    if (id === 'att') {
      return { getValue: vi.fn(async (rid: string) => opts.existing?.[rid] ?? []), setValue };
    }
    return { getValue: vi.fn(async (rid: string) => `${id}-${rid}`) };
  });
  return { setValue };
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/**
 * 往文件输入框里送一个文件。默认是 .docx；传 type='application/msword' 模拟旧版 .doc
 * （输入框的 accept 只是过滤建议，用户仍能选到别的文件）
 */
function upload(bytes: Uint8Array, name = '模板.docx', type = DOCX_MIME) {
  const file = new File([bytes as unknown as BlobPart], name, { type });
  // jsdom 27 的 File 没有实现 arrayBuffer：直接返回构造时的字节
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  const input = document.querySelector('input[type=file]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

/** 假 canvas：只实现 toBlob（jsdom 画不了真图） */
const fakeCanvas = () =>
  ({ toBlob: (cb: (b: Blob) => void) => cb(new Blob(['png'], { type: 'image/png' })) }) as unknown as HTMLCanvasElement;

const bodyText = () => document.body.textContent ?? '';
const listItemTexts = () => Array.from(document.querySelectorAll('li')).map((li) => li.textContent);
/** 四个按钮：批量下载 / 预览 / 打印 / 写回 */
const buttons = () => Array.from(document.querySelectorAll('button'));
const previewButton = () => buttons()[1];
const writeBackButton = () => buttons()[3];

async function uploadAndWait(bytes: Uint8Array, expect: () => void) {
  upload(bytes);
  await waitFor(expect);
}

async function uploadOneTag(documentXml = PARA('{姓名}')) {
  await uploadAndWait(makeDocx({ documentXml }), () => expect(listItemTexts()).toHaveLength(1));
}

describe('WordMerge 组件', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(renderAsync).mockReset();
    vi.mocked(renderAsync).mockImplementation(async (_data: unknown, el: HTMLElement) => {
      el.innerHTML = '<div class="docx-wrapper">预览</div>';
    });
    vi.mocked(html2canvas).mockReset();
    vi.mocked(html2canvas).mockImplementation(async () => fakeCanvas());
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('上传入口下方始终显示占位写法提示', async () => {
    setup();
    const { findByText } = render(<WordMerge baseId="b" tableId="t" />);
    await findByText(/占位写法/);
  });

  it('上传后列出占位：存在的字段正常，不存在的标红提示，不支持的类型有标注', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('{姓名}{不存在}{照片}') }), () => expect(listItemTexts()).toHaveLength(3));
    expect(listItemTexts()).toEqual(['姓名', '不存在 — 字段不存在', '照片 — 暂不支持该类型']);
    // 有「字段不存在」时，下载/预览/写回都禁用
    const [download, preview, , writeBack] = buttons();
    expect([download.disabled, preview.disabled, writeBack.disabled]).toEqual([true, true, true]);
  });

  it('页眉里的占位也出现在清单里', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('{姓名}'), headerXml: PARA('{公司}') }), () => expect(listItemTexts()).toHaveLength(2));
    expect(listItemTexts()).toEqual(['姓名', '公司 — 字段不存在']);
  });

  it('脚注里的占位也出现在清单里，不会再被静默置空', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('{姓名}'), footnotesXml: PARA('{备注}') }), () => expect(listItemTexts()).toHaveLength(2));
    expect(listItemTexts()).toEqual(['姓名', '备注 — 字段不存在']);
  });

  it('含超链接的模板可以正常上传', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(
      makeDocx({ documentXml: PARA('{姓名}'), relsXml: relsOf([hyperlink('https://example.com')]) }),
      () => expect(listItemTexts()).toHaveLength(1),
    );
    expect(listItemTexts()).toEqual(['姓名']);
    expect(buttons()[0].disabled).toBe(false);
  });

  it('一个占位都没识别到时给出提示，并指出常见的错误写法', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('&lt;&lt;姓名&gt;&gt;') }), () => expect(bodyText()).toContain('没有识别到占位'));
    expect(bodyText()).toContain('尖括号');
    expect(listItemTexts()).toEqual([]);
  });

  it('{{姓名}} 给出看得懂的提示：指出两层花括号和出错的占位', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('{{姓名}}') }), () => expect(bodyText()).toContain('两层花括号'));
    expect(bodyText()).toContain('{{姓名}}');
    expect(bodyText()).not.toContain('TemplateError');
  });

  it('占位里带空格时提示删掉空格', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('{ 姓名 }') }), () => expect(bodyText()).toContain('首尾有空格'));
  });

  it('循环写法提示不支持，并指出是哪个占位', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('{#明细}') + PARA('一行') }), () => expect(bodyText()).toContain('循环'));
    expect(bodyText()).toContain('{#明细}');
    expect(bodyText()).not.toContain('TemplateError');
  });

  it('旧版 .doc 提示另存为 .docx', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    upload(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]), '模板.doc', 'application/msword');
    await waitFor(() => expect(bodyText()).toContain('不是有效的 .docx 文件'));
    expect(bodyText()).not.toContain('ZIP');
  });

  it('文件损坏（读不出某个部件）时提示另存，页面不报错', async () => {
    // 预检拦不住这种文件：压缩包目录完好，只是有一个部件的解压流坏了
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    upload(damageEntry(makeDocx({ documentXml: PARA('{姓名}'), headerXml: PARA('{公司}') }), 'word/header1.xml'));
    await waitFor(() => expect(bodyText()).toContain('不是有效的 .docx 文件'));
    expect(listItemTexts()).toEqual([]);
    expect(buttons()[3].disabled).toBe(true); // 没有模板可写回
  });

  it('模板里嵌入了文档片段时给出提示：预览里不显示，下载的 DOCX 保留', async () => {
    setup();
    render(<WordMerge baseId="b" tableId="t" />);
    upload(
      makeDocx({
        documentXml: PARA('{姓名}'),
        relsXml: relsOf([rel({ Id: 'rIdAlt', Type: `${DOC}/aFChunk`, Target: 'chunk1.html' })]),
        extraFiles: { 'word/chunk1.html': '<html><body>片段</body></html>' },
      }),
    );
    await waitFor(() => expect(bodyText()).toContain('嵌入了其它文档的片段'));
    expect(listItemTexts()).toEqual(['姓名']);
    expect(bodyText()).toContain('下载的 DOCX 里会保留');
  });

  it('字段取值一路填进 docx：与原型同名的字段名也不会丢', async () => {
    // 视图用普通对象攒值时，values['__proto__'] = x 是静默无效的，这类占位会被填成空
    const fields = [...FIELDS, { id: 'proto', name: '__proto__', type: 1 }];
    setup({ selected: ['rec1'], fields });
    let filled: ArrayBuffer | undefined;
    vi.mocked(renderAsync).mockImplementationOnce(async (data: unknown, el: HTMLElement) => {
      filled = data as ArrayBuffer;
      el.innerHTML = '<div class="docx-wrapper">预览</div>';
    });
    render(<WordMerge baseId="b" tableId="t" />);
    await uploadAndWait(makeDocx({ documentXml: PARA('{__proto__}|{姓名}') }), () => expect(listItemTexts()).toHaveLength(2));
    fireEvent.click(previewButton());
    await waitFor(() => expect(filled).toBeInstanceOf(ArrayBuffer));
    expect(partText(new Uint8Array(filled!))).toBe('proto-rec1|name-rec1');
  });

  describe('预览里的超链接', () => {
    /** 点预览，让预览区里出现给定的 HTML */
    async function previewWith(html: string) {
      setup({ selected: ['rec1'] });
      vi.mocked(renderAsync).mockImplementationOnce(async (_data: unknown, el: HTMLElement) => {
        el.innerHTML = html;
      });
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(previewButton());
      await waitFor(() => expect(document.querySelector('.print-area')?.childElementCount).toBeGreaterThan(0));
    }

    /** 在 window 上记下这次点击最终有没有被拦下（冒泡到 window 时才读得到 defaultPrevented） */
    function trackClick(target: Element) {
      const seen: boolean[] = [];
      const listener = (e: Event) => seen.push(e.defaultPrevented);
      window.addEventListener('click', listener);
      fireEvent.click(target);
      window.removeEventListener('click', listener);
      return seen;
    }

    it('点链接不会让插件自己跳走，而是交给宿主在新窗口打开', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      await previewWith('<a href="https://example.com/x"><span>官网</span></a>');
      // 点的是链接里的文字节点：同样要被拦下
      const [prevented] = trackClick(document.querySelector('.print-area a span')!);
      expect(prevented).toBe(true);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.mock.calls[0]).toEqual(['https://example.com/x', '_blank', 'noopener,noreferrer']);
    });

    it('文档内的锚点只拦下，不打开', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      await previewWith('<a href="#第二节">跳转</a>');
      const [prevented] = trackClick(document.querySelector('.print-area a')!);
      expect(prevented).toBe(true);
      expect(open).not.toHaveBeenCalled();
    });

    it('不在白名单里的地址只拦下，不打开', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      // 模板检查已经拒绝这类链接；这里是第二道防线
      await previewWith('<a href="javascript:alert(1)">x</a><a href="/relative/path">y</a>');
      const anchors = document.querySelectorAll('.print-area a');
      expect(trackClick(anchors[0])).toEqual([true]);
      expect(trackClick(anchors[1])).toEqual([true]);
      expect(open).not.toHaveBeenCalled();
    });

    it('点链接以外的文字不受影响', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      await previewWith('<p>普通文字</p>');
      expect(trackClick(document.querySelector('.print-area p')!)).toEqual([false]);
      expect(open).not.toHaveBeenCalled();
    });

    it('预览和写回渲染都关掉「嵌入片段」：开着的话，模板里的 HTML 会被放进一个没有沙箱的 iframe 里执行', async () => {
      setup({ selected: ['rec1'], existing: { rec1: [] } });
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(previewButton());
      await waitFor(() => expect(renderAsync).toHaveBeenCalledTimes(1));
      fireEvent.click(writeBackButton());
      await waitFor(() => expect(renderAsync).toHaveBeenCalledTimes(2));
      for (const call of vi.mocked(renderAsync).mock.calls) {
        // renderAsync(数据, 容器, 样式容器, 选项)
        expect(call.length, '参数个数').toBe(4);
        expect(call[2], '样式容器不单独传').toBeUndefined();
        expect(call[3], '预览和写回的渲染选项').toEqual({ renderAltChunks: false });
      }
    });
  });

  describe('写回附件列', () => {
    it('附件字段里已有非本插件文件时先弹确认；取消则一张图都不渲染、不写', async () => {
      const { setValue } = setup({ selected: ['rec1', 'rec2'], existing: { rec1: [{ name: '合同扫描件.pdf' }], rec2: [] } });
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(writeBackButton());
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      expect(confirm.mock.calls[0][0]).toContain('回写附件'); // 文案里点名是哪个字段
      await waitFor(() => expect(bodyText()).toContain('已取消写回'));
      expect(setValue).not.toHaveBeenCalled();
      expect(html2canvas).not.toHaveBeenCalled();
    });

    it('确认后才渲染并写入，每条记录一份图片', async () => {
      const { setValue } = setup({ selected: ['rec1', 'rec2'], existing: { rec1: [{ name: '合同扫描件.pdf' }] } });
      vi.spyOn(window, 'confirm').mockReturnValue(true);
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(writeBackButton());
      await waitFor(() => expect(setValue).toHaveBeenCalledTimes(2));
      expect(setValue.mock.calls.map((c) => c[0])).toEqual(['rec1', 'rec2']);
      expect((setValue.mock.calls[0][1] as File).name).toMatch(/-套打-p1\.png$/);
      await waitFor(() => expect(bodyText()).toContain('完成 (2)'));
      // 渲染用的离屏容器用完即移除，页面上不留节点
      expect(document.querySelectorAll('body > div[style*="-9999px"]').length).toBe(0);
    });

    it('某一条渲染失败只影响这一条：其余照写，失败项列出来', async () => {
      const { setValue } = setup({ selected: ['rec1', 'rec2'], existing: { rec1: [] } });
      let calls = 0;
      vi.mocked(html2canvas).mockImplementation(async () => {
        if (++calls === 1) throw new Error('render failed');
        return fakeCanvas();
      });
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(writeBackButton());
      await waitFor(() => expect(bodyText()).toContain('失败项'));
      expect(setValue).toHaveBeenCalledTimes(1);
      expect(setValue.mock.calls[0][0]).toBe('rec2');
      expect(bodyText()).toContain('rec1');
    });

    it('某一条出不来图片时同样记为该条失败，不悄悄跳过', async () => {
      const { setValue } = setup({ selected: ['rec1', 'rec2'], existing: { rec1: [] } });
      let calls = 0;
      vi.mocked(html2canvas).mockImplementation(async () => {
        const canvas = ++calls === 1 ? null : new Blob(['png'], { type: 'image/png' });
        return { toBlob: (cb: (b: Blob | null) => void) => cb(canvas) } as unknown as HTMLCanvasElement;
      });
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(writeBackButton());
      await waitFor(() => expect(bodyText()).toContain('失败项'));
      expect(setValue.mock.calls.map((c) => c[0])).toEqual(['rec2']);
      expect(bodyText()).toContain('rec1');
    });

    it('现有附件都是本插件产物时不打扰，直接写', async () => {
      // expectedName 语义（2026-12-02）：不打扰的条件从「长得像插件产物」收紧为「与本次将写入的文件完全同名」。
      // 模拟表的标题值是 name-rec1 -> 写入文件名固定为 name-rec1-套打-p1.png
      const { setValue } = setup({ selected: ['rec1'], existing: { rec1: [{ name: 'name-rec1-套打-p1.png' }] } });
      const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => {
        throw new Error('不应弹确认');
      });
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(writeBackButton());
      await waitFor(() => expect(setValue).toHaveBeenCalledTimes(1));
      expect(confirm).not.toHaveBeenCalled();
    });

    it('读取现有附件失败时同样先确认（拿不准就多问一次）', async () => {
      table.getFieldMetaList.mockResolvedValue(FIELDS);
      table.getActiveView.mockResolvedValue({ getSelectedRecordIdList: vi.fn(async () => ['rec1']) });
      const setValue = vi.fn(async () => {});
      table.getField.mockImplementation(async (id: string) => {
        if (id === 'att') {
          return { getValue: vi.fn(async () => { throw new Error('no permission'); }), setValue };
        }
        return { getValue: vi.fn(async () => 'v') };
      });
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      render(<WordMerge baseId="b" tableId="t" />);
      await uploadOneTag();
      fireEvent.click(writeBackButton());
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      expect(setValue).not.toHaveBeenCalled();
    });
  });
});

// 占位 id 守卫（2026-12-02 baseId 竞态修复）：宿主 id 没就绪（'unknown'）时不读不写持久化，
// 上传的模板只在本次会话有效并明确提示——旧代码会把配置写进 unknown:unknown 的垃圾键
describe('占位 id 守卫', () => {
  it('baseId=unknown：上传成功不写任何存储键，状态提示仅本次会话有效', async () => {
    setup();
    render(<WordMerge baseId="unknown" tableId="unknown" />);
    // 先清掉前面用例异步尾巴写进来的键，取基线再做差集（上传后腾一个事件循环让异步尾巴落地）
    localStorage.clear();
    await new Promise((r) => setTimeout(r, 20));
    await uploadAndWait(makeDocx({ documentXml: PARA('{姓名}') }), () =>
      expect(document.body.textContent).toContain('尚未连接到表格'),
    );
    await new Promise((r) => setTimeout(r, 20));
    const keys = Object.keys(localStorage).filter((k) => k.startsWith('print-dock'));
    expect(keys).toEqual([]);
  });

  it('baseId=unknown：恢复 effect 直接跳过（不出现「模板已保存」恢复标记，也没有误报错误）', () => {
    setup();
    render(<WordMerge baseId="unknown" tableId="unknown" />);
    expect(document.body.textContent).not.toContain('模板已保存');
    expect(document.body.textContent).not.toContain('模板解析失败');
  });
});
