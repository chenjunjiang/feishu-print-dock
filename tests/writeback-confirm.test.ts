// 回归守卫：写附件只能经由 writeBackBatch（覆盖确认在它内部，绕过它就等于绕过确认）
// 背景（2026-12-02）：SPEC Task 0.2 决策表要求「现有附件含非本插件文件时弹窗确认」，但两个页签此前都直接 setValue 覆盖。
// 确认现在放在 writeBackBatch 内部（行为由 writeback.test.ts 和两个视图的组件测试覆盖）；
// 这里扫源码守住另一半：除了 writeback.ts，任何地方都不得出现写回表格的 SDK 方法名。
/// <reference types="vite/client" />
import { describe, it, expect } from 'vitest';

const SOURCES = import.meta.glob('../src/**/*.{js,jsx,mjs,cjs,ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/**
 * js-sdk 里能把数据写回表格的全部方法名：字段级 setValue、记录级 setRecord / addRecord / addField、
 * 表级 setCellValue / addRecordByCell / addRecordsByCell、附件上传。
 * 按整词匹配，不要求前面有点、后面紧跟括号——field['setValue'](...)、先赋给变量再调用这些写法同样会被发现
 */
const WRITE_METHOD = /\b(setValue|setCellValue|setRecords?|addRecords?(?:ByCell)?|addField|batchUploadFile|uploadFile)\b/;

const CORE = '../src/writeback.ts';

describe('写回确认回归守卫', () => {
  it('src 下除 writeback.ts 外，任何文件都不出现写回表格的 SDK 方法名（注释里也不行）', () => {
    const offenders: string[] = [];
    for (const [file, code] of Object.entries(SOURCES)) {
      if (file === CORE) continue;
      const hit = WRITE_METHOD.exec(code)?.[0];
      if (hit) offenders.push(`${file}: ${hit}`);
    }
    expect(offenders).toEqual([]);
  });

  it('守卫自身有效：writeback.ts 确实在写入，且扫描范围里确实有它的源码', () => {
    expect(Object.keys(SOURCES)).toContain(CORE);
    expect(SOURCES[CORE]).toMatch(/\bsetValue\b/);
  });

  it('扫描规则能认出各种绕开写法', () => {
    const sneaky = [
      "table.setCellValue('f', 'r', [])",
      'table.addRecordByCell(cells)',
      "field['setValue'](rec, file)",
      'const w = field.setValue; w(rec, file)',
      'await bitable.base.batchUploadFile(files)',
    ];
    for (const code of sneaky) expect(code, code).toMatch(WRITE_METHOD);
  });
});
