// LabelPrint 组件测试（原则 25）：写回附件列的覆盖确认分支
// js-sdk 无浏览器环境，mock 掉 bitable；jsdom 画不了 canvas，html2canvas 也 mock。
// 这里只验交互分支，不连真表——真表链路由浏览器 E2E 覆盖。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import html2canvas from 'html2canvas';

const { table } = vi.hoisted(() => ({
  table: { getFieldMetaList: vi.fn(), getField: vi.fn(), getActiveView: vi.fn() },
}));

vi.mock('@lark-base-open/js-sdk', () => ({ bitable: { base: { getActiveTable: vi.fn(async () => table) } } }));
vi.mock('html2canvas', () => ({ default: vi.fn() }));

import LabelPrint from '../src/views/LabelPrint';
import { initI18n } from '../src/i18n';

initI18n('zh');

/** 表里的字段：文本「品名」、附件「商品图」（写回目标 = 用户选的图片字段本身） */
const FIELDS = [
  { id: 'name', name: '品名', type: 1 },
  { id: 'img', name: '商品图', type: 17 },
];

/** 假 canvas：只实现 toBlob（jsdom 画不了真图） */
const fakeCanvas = () =>
  ({ toBlob: (cb: (b: Blob) => void) => cb(new Blob(['png'], { type: 'image/png' })) }) as unknown as HTMLCanvasElement;

function setup(opts: { selected?: string[]; existing?: Record<string, Array<{ name: string }>> } = {}) {
  table.getFieldMetaList.mockResolvedValue(FIELDS);
  table.getActiveView.mockResolvedValue({ getSelectedRecordIdList: vi.fn(async () => opts.selected ?? []) });
  const setValue = vi.fn(async (_recordId: string, _file: File | File[]) => {});
  table.getField.mockImplementation(async (id: string) => {
    if (id === 'img') {
      // 排版取图走 getAttachmentUrls；写回确认读现有附件走 getValue
      return {
        getAttachmentUrls: vi.fn(async (rid: string) => [`https://example.test/${rid}.png`]),
        getValue: vi.fn(async (rid: string) => opts.existing?.[rid] ?? []),
        setValue,
      };
    }
    return { getValue: vi.fn(async (rid: string) => `${id}-${rid}`) };
  });
  return { setValue };
}

const bodyText = () => document.body.textContent ?? '';
const buttonNamed = (text: string) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === text)!;

/** 渲染 → 选图片字段 → 执行，等到排版区出现 label 格 */
async function renderWithLabels(opts: Parameters<typeof setup>[0] & { selected: string[] }) {
  const spies = setup(opts);
  render(<LabelPrint baseId="b" tableId="t" />);
  await waitFor(() => expect(document.querySelectorAll('select')[0].options).toHaveLength(2));
  fireEvent.change(document.querySelectorAll('select')[0], { target: { value: 'img' } });
  fireEvent.click(buttonNamed('执行'));
  await waitFor(() => expect(document.querySelectorAll('[data-cell-record]')).toHaveLength(opts.selected.length));
  return spies;
}

describe('LabelPrint 组件：写回附件列', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(html2canvas).mockReset();
    vi.mocked(html2canvas).mockImplementation(async () => fakeCanvas());
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('图片字段里已有非本插件文件时先弹确认；取消则一格都不截、不写', async () => {
    const { setValue } = await renderWithLabels({ selected: ['rec1', 'rec2'], existing: { rec1: [{ name: '商品原图.jpg' }] } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0][0]).toContain('商品图'); // 文案里点名是哪个字段
    await waitFor(() => expect(bodyText()).toContain('已取消写回'));
    expect(setValue).not.toHaveBeenCalled();
    expect(html2canvas).not.toHaveBeenCalled();
  });

  it('确认后逐格截图并写入，每条记录一张标签图', async () => {
    const { setValue } = await renderWithLabels({ selected: ['rec1', 'rec2'], existing: { rec1: [{ name: '商品原图.jpg' }] } });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(setValue).toHaveBeenCalledTimes(2));
    expect(setValue.mock.calls.map((c) => c[0])).toEqual(['rec1', 'rec2']);
    expect((setValue.mock.calls[0][1] as File).name).toMatch(/-label\.png$/);
    await waitFor(() => expect(bodyText()).toContain('完成 (2)'));
  });

  it('某一格截图失败只影响这一条：其余照写，失败项列出来', async () => {
    const { setValue } = await renderWithLabels({ selected: ['rec1', 'rec2'], existing: {} });
    let calls = 0;
    vi.mocked(html2canvas).mockImplementation(async () => {
      if (++calls === 1) throw new Error('canvas failed');
      return fakeCanvas();
    });
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(bodyText()).toContain('失败项'));
    expect(setValue).toHaveBeenCalledTimes(1);
    expect(setValue.mock.calls[0][0]).toBe('rec2');
  });

  it('某一格出不来图片时同样记为该条失败，不悄悄跳过', async () => {
    const { setValue } = await renderWithLabels({ selected: ['rec1', 'rec2'], existing: {} });
    let calls = 0;
    vi.mocked(html2canvas).mockImplementation(
      async () => ({ toBlob: (cb: (b: Blob | null) => void) => cb(++calls === 1 ? null : new Blob(['png'])) }) as unknown as HTMLCanvasElement,
    );
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(bodyText()).toContain('失败项'));
    expect(setValue.mock.calls.map((c) => c[0])).toEqual(['rec2']);
  });

  it('写回途中排版被改动：每一张图仍然截自对应记录的那一格', async () => {
    const { setValue } = await renderWithLabels({ selected: ['rec1', 'rec2', 'rec3'], existing: { rec1: [{ name: '原图.png' }] } });
    // 数字输入框依次是：行、列、边距、间距。先改成每页 1 格（三页），再在确认弹窗出现时改成每页 2 格——
    // 这时页面上的第 2 个节点会从 rec2 变成 rec3
    const [rows, cols] = document.querySelectorAll('input[type=number]');
    fireEvent.change(rows, { target: { value: '1' } });
    fireEvent.change(cols, { target: { value: '1' } });
    await waitFor(() => expect(document.querySelectorAll('[data-page]')).toHaveLength(3));
    const captured: string[] = [];
    vi.mocked(html2canvas).mockImplementation(async (el: HTMLElement) => {
      captured.push(el.dataset.cellRecord ?? '');
      return fakeCanvas();
    });
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      fireEvent.change(cols, { target: { value: '2' } });
      return true;
    });
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(setValue).toHaveBeenCalledTimes(3));
    expect(captured).toEqual(['rec1', 'rec2', 'rec3']);
    // 文件名：没选标题字段，标题留空 -> record
    expect(setValue.mock.calls.map((c) => (c[1] as File).name)).toEqual(['record-label.png', 'record-label.png', 'record-label.png']);
  });

  it('写回期间会改变排版的输入全部禁用，结束后恢复', async () => {
    await renderWithLabels({ selected: ['rec1'], existing: { rec1: [{ name: '原图.png' }] } });
    // 下拉框依次是：图片字段、标题字段、标签纸预设
    const layoutControls = () => [
      ...Array.from(document.querySelectorAll('input[type=number]')), // 行、列、边距、间距
      document.querySelectorAll('select')[2],
      document.querySelector('input[type=checkbox]'), // 边框
    ];
    const disabledWhileBusy: boolean[][] = [];
    vi.spyOn(window, 'confirm').mockImplementation(() => {
      disabledWhileBusy.push(layoutControls().map((el) => (el as HTMLInputElement).disabled));
      return true;
    });
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(bodyText()).toContain('完成 (1)'));
    expect(disabledWhileBusy).toHaveLength(1);
    expect(disabledWhileBusy[0]).toHaveLength(6);
    expect(disabledWhileBusy[0].every(Boolean)).toBe(true);
    expect(layoutControls().some((el) => (el as HTMLInputElement).disabled)).toBe(false);
  });

  it('现有附件都是本插件产物时不打扰，直接写', async () => {
    // expectedName 语义（2026-12-02）：不打扰 = 现有附件名与本次将写入的完全同名（未选标题字段 -> record-label.png）
    const { setValue } = await renderWithLabels({ selected: ['rec1'], existing: { rec1: [{ name: 'record-label.png' }] } });
    const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => {
      throw new Error('不应弹确认');
    });
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(setValue).toHaveBeenCalledTimes(1));
    expect(confirm).not.toHaveBeenCalled();
  });

  it('读取现有附件失败时同样先确认（拿不准就多问一次）；没人确认就不写', async () => {
    await renderWithLabels({ selected: ['rec1'], existing: {} });
    table.getField.mockImplementation(async (id: string) => {
      if (id === 'img') {
        return {
          getAttachmentUrls: vi.fn(async () => ['https://example.test/a.png']),
          getValue: vi.fn(async () => {
            throw new Error('no permission');
          }),
          setValue: vi.fn(async () => {}),
        };
      }
      return { getValue: vi.fn(async () => 'v') };
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(buttonNamed('写回附件列'));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(bodyText()).toContain('已取消写回'));
    expect(html2canvas).not.toHaveBeenCalled();
  });
});

// 占位 id 守卫（2026-12-02 baseId 竞态修复）：宿主 id 没就绪（'unknown'）时不读不写持久化——
// 旧代码会把布局配置写进 unknown:unknown 的垃圾键（实测 localStorage 里留有这份脏数据）
describe('占位 id 守卫', () => {
  it('baseId=unknown：改布局配置不写任何存储键，排版本身照常可用', async () => {
    setup();
    // 前面用例的异步 saveConfig 尾巴会落在本用例里：先清掉再取基线（断言仍要求全程零写入）
    localStorage.clear();
    await new Promise((r) => setTimeout(r, 20));
    render(<LabelPrint baseId="unknown" tableId="unknown" />);
    await waitFor(() => expect(document.querySelectorAll('select')[0].options).toHaveLength(2));
    fireEvent.change(document.querySelectorAll('select')[0], { target: { value: 'img' } });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith('print-dock'));
    expect(keys).toEqual([]);
    // 功能不受影响：选择记录后排版照常出格
    table.getActiveView.mockResolvedValue({ getSelectedRecordIdList: vi.fn(async () => ['rec1']) });
    fireEvent.click(buttonNamed('执行'));
    await waitFor(() => expect(document.querySelectorAll('[data-cell-record]')).toHaveLength(1));
  });
});
