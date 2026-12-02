// 引擎错误 → 错误码的映射表：用假的 docxtemplater 构造函数直接抛出各种形态的错误，
// 覆盖那些用真实 docx 难以稳定触发的错误 id（能真实触发的几条在 template.test.ts 里用真引擎测过）
import { describe, it, expect, vi } from 'vitest';

const { thrown } = vi.hoisted(() => ({ thrown: { error: undefined as unknown } }));

vi.mock('docxtemplater', () => ({
  default: class {
    constructor() {
      throw thrown.error;
    }
  },
}));

import { extractTags } from '../src/engine/template';
import { makeDocx, PARA } from './helpers/docx';

/** 引擎一条错误的形态：name + message + properties.{id,…}（形态照 node_modules/docxtemplater/js/errors.js） */
const err = (message: string, properties: Record<string, unknown>) =>
  Object.assign(new Error(message), { name: 'TemplateError', properties });
/** 引擎把多个错误包成的 multi_error */
const multi = (...errors: unknown[]) => err('Multi error', { id: 'multi_error', errors });

function classify(error: unknown) {
  thrown.error = error;
  return extractTags(makeDocx({ documentXml: PARA('{姓名}') }));
}

describe('引擎错误 → 错误码映射', () => {
  it('循环位置不合法（如表内开始、表外结束）→ complex_tag，指出是哪个循环', () => {
    const r = classify(multi(err('The position of the loop tags "users" would produce invalid XML', { id: 'loop_position_invalid', xtag: 'users' })));
    expect(r).toMatchObject({ ok: false, code: 'complex_tag', params: { tag: '{users}' } });
  });

  it('表格里两个循环交叉 → complex_tag，两个名字都指出', () => {
    const r = classify(
      multi(err('Unbalanced loop tag', { id: 'unbalanced_loop_tags', pair: { left: '甲', right: '甲' }, lastPair: { left: '乙', right: '乙' } })),
    );
    expect(r).toMatchObject({ ok: false, code: 'complex_tag', params: { tag: '{#甲} … {/甲}' } });
  });

  it('占位找不到外层段落 → complex_tag，用出错片段里的原始写法', () => {
    const r = classify(
      multi(err('No tag "w:p" was found at the left', { id: 'no_xml_tag_found_at_left', element: 'w:p', part: { type: 'placeholder', value: 'x', raw: '@x' } })),
    );
    expect(r).toMatchObject({ ok: false, code: 'complex_tag', params: { tag: '{@x}' } });
  });

  it('类型识别不出、不是 docx 的其它 Office 格式、XML 损坏 → not_docx', () => {
    for (const id of [
      'filetype_not_identified',
      'filetype_not_handled',
      'filetype_not_supported',
      'xlsx_filetype_needs_xlsx_module',
      'file_has_invalid_xml',
      'malformed_xml',
    ]) {
      const r = classify(err('internal words', { id, explanation: 'some english' }));
      expect(r, id).toMatchObject({ ok: false, code: 'not_docx' });
      expect(r.params, id).toEqual({});
    }
  });

  it('没见过的引擎错误 → parse_failed 兜底：取引擎的解释，不带类名', () => {
    const r = classify(multi(err('Unimplemented tag type "x"', { id: 'unimplemented_tag_type', explanation: 'Unimplemented tag type "x"' })));
    expect(r).toMatchObject({ ok: false, code: 'parse_failed', params: { detail: 'Unimplemented tag type "x"' } });
    expect(JSON.stringify(r)).not.toMatch(/TemplateError|InternalError|Multi error/);
  });

  it('抛出的不是引擎的模板错误（解压库的裸字符串、解析库的普通 Error）→ not_docx：是文件读不出来，不是写法问题', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // 解压库抛的是裸字符串
    expect(classify('invalid block type')).toMatchObject({ ok: false, code: 'not_docx' });
    // XML 解析库抛的普通 Error，没有 properties
    expect(classify(new Error('unclosed xml tag(s): Types'))).toMatchObject({ ok: false, code: 'not_docx' });
    // 没有解释文字的错误：不会出现「模板解析失败：。」这种空文案
    expect(classify(new TypeError("Cannot read properties of null (reading 'substr')")).code).toBe('not_docx');
    vi.restoreAllMocks();
  });

  it('一批错误里只要有一条带 id 的引擎错误，就按引擎错误翻译；夹在里面的普通错误不进文案', () => {
    const r = classify(multi(new Error('boom'), err('x', { id: 'unimplemented_tag_type', explanation: 'Unimplemented tag type "x"' })));
    expect(r).toMatchObject({ ok: false, code: 'parse_failed', params: { detail: 'Unimplemented tag type "x"' } });
  });

  it('兜底文案一条文字都没有时给固定占位，不出现「模板解析失败：。」', () => {
    const r = classify(err('', { id: 'never_seen_before' }));
    expect(r).toMatchObject({ ok: false, code: 'parse_failed', params: { detail: 'unknown parse error' } });
  });

  it('多条兜底错误的解释用分号拼接', () => {
    const r = classify(multi(err('a', { id: 'x1', explanation: 'first' }), err('b', { id: 'x2', explanation: 'second' })));
    expect(r.params?.detail).toBe('first; second');
  });
});
