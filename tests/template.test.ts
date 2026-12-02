// template.ts 单测：占位解析（跨 run/页眉页脚/表格单元格/重复/相邻/转义/非法）+ zip 防线 + 外部关系检查 + 填充 + 错误写法提示
// 2026-12-02 补齐：页眉页脚占位、带空格占位、缺失值输出、超链接放行、错误码、提示检测
// 根因证据见 docs/evidence/2026-12-02-print-dock-word-merge-fixes.md
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import PizZip from 'pizzip';
import {
  extractTags,
  fillTemplate,
  precheckZip,
  checkExternalRels,
  detectSyntaxHints,
  verifyInflateBudget,
  TEMPLATE_ERROR_CODES,
  TEMPLATE_ERROR_PARAMS,
  SYNTAX_HINTS,
  ZIP_LIMITS,
} from '../src/engine/template';
import zh from '../locales/zh.json';
import en from '../locales/en.json';
import jp from '../locales/jp.json';
import {
  PKG,
  DOC,
  makeDocx,
  rel,
  relsOf,
  hyperlink,
  RUN_SPLIT_XML,
  PARA,
  partText,
  damageEntry,
  MAIN_DOTX_CT,
  MAIN_DOCM_CT,
  coreXmlWithTitle,
  appXmlWithCompany,
} from './helpers/docx';

describe('extractTags 占位解析', () => {
  it('基本占位提取（按出现顺序）', () => {
    const docx = makeDocx({ documentXml: PARA('姓名：{姓名}，订单：{订单编号}') });
    const r = extractTags(docx);
    expect(r.ok).toBe(true);
    expect(r.tags).toEqual(['姓名', '订单编号']);
  });

  it('跨 run 拆分占位（{姓 + 名}）合并识别', () => {
    const docx = makeDocx({ documentXml: RUN_SPLIT_XML });
    const r = extractTags(docx);
    expect(r.ok).toBe(true);
    expect(r.tags).toContain('姓名');
  });

  it('表格单元格内占位', () => {
    const tbl = `<w:tbl><w:tr><w:tc>${PARA('{商品}')}</w:tc><w:tc>${PARA('{数量}')}</w:tc></w:tr></w:tbl>`;
    const r = extractTags(makeDocx({ documentXml: tbl }));
    expect(r.tags.sort()).toEqual(['商品', '数量'].sort());
  });

  it('重复占位去重', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{姓名}和{姓名}') }));
    expect(r.tags).toEqual(['姓名']);
  });

  it('相邻占位分别识别', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{姓}{名}') }));
    expect(r.tags.sort()).toEqual(['名', '姓'].sort());
  });

  it('页眉、页脚里的占位进入清单（正文 → 页眉 → 页脚）', () => {
    const r = extractTags(
      makeDocx({ documentXml: PARA('正文：{姓名}'), headerXml: PARA('页眉：{公司}'), footerXml: PARA('页脚：{备注}') }),
    );
    expect(r).toEqual({ ok: true, tags: ['姓名', '公司', '备注'] });
  });

  it('只有页眉有占位、正文没有占位时也能识别', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('正文没有占位'), headerXml: PARA('{公司}') }));
    expect(r).toEqual({ ok: true, tags: ['公司'] });
  });

  it('同一个占位同时出现在正文和页眉时只列一次', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{姓名}'), headerXml: PARA('{姓名}') }));
    expect(r.tags).toEqual(['姓名']);
  });

  // 以下三条锁住「引擎会替换的占位必须全部列出」。引擎自带的 getTags() 在这三种情况下漏列，
  // 漏列的占位界面上没有字段映射，填充时被静默置空
  it('.dotx / .docm / .dotm 模板的正文占位照常列出（正文 ContentType 不是 .docx 那一种时引擎照样填充）', () => {
    for (const mainContentType of [MAIN_DOTX_CT, MAIN_DOCM_CT, 'application/vnd.ms-word.template.macroEnabledTemplate.main+xml']) {
      const r = extractTags(makeDocx({ documentXml: PARA('{姓名}{订单编号}'), mainContentType }));
      expect(r, mainContentType).toEqual({ ok: true, tags: ['姓名', '订单编号'] });
    }
  });

  it('脚注、批注、文档属性里的占位也进清单', () => {
    const r = extractTags(
      makeDocx({
        documentXml: PARA('正文：{姓名}'),
        footnotesXml: PARA('脚注：{备注}'),
        commentsXml: PARA('批注：{批注人}'),
        coreXml: coreXmlWithTitle('{文档标题}'),
        appXml: appXmlWithCompany('{公司}'),
      }),
    );
    expect(r.ok).toBe(true);
    expect(r.tags[0]).toBe('姓名'); // 正文排最前
    expect([...r.tags].sort()).toEqual(['公司', '备注', '姓名', '批注人', '文档标题'].sort());
  });

  it('与 Object 原型方法同名的占位（constructor、toString…）不会被吞掉', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{constructor}|{toString}|{hasOwnProperty}|{__proto__}|{valueOf}') }));
    expect(r).toEqual({
      ok: true,
      tags: ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'],
    });
  });

  it('占位首尾带空格 → 拒绝并指出是哪个占位（半角、全角空格，首、尾、两端）', () => {
    for (const body of ['{ 姓名 }', '{姓名 }', '{ 姓名}', '{姓名　}']) {
      const r = extractTags(makeDocx({ documentXml: PARA(body) }));
      expect(r.ok).toBe(false);
      expect(r.code).toBe('whitespace_in_tag');
      expect(r.params?.tag).toBe(body); // 带花括号原样返回，供文案直接展示
    }
  });

  it('页眉里的带空格占位同样被拒绝', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{姓名}'), headerXml: PARA('{ 公司 }') }));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('whitespace_in_tag');
    expect(r.params?.tag).toBe('{ 公司 }');
  });

  it('循环类复杂占位显式拒绝，并原样指出写法（否则同名字段会让引擎按字符逐个循环）', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{#明细}') + PARA('一行') + PARA('{/明细}') }));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('complex_tag');
    expect(r.params?.tag).toBe('{#明细}');
  });

  it('条件、原始 XML 写法同样拒绝；名字与表字段相同的也不能放行', () => {
    // 引擎给的名字已经去掉前缀只剩「明细」：表里若有同名字段就会被当成普通占位
    const inverted = extractTags(makeDocx({ documentXml: PARA('{^明细}') + PARA('一行') + PARA('{/明细}') }));
    expect(inverted.code).toBe('complex_tag');
    expect(inverted.params?.tag).toBe('{^明细}');
    const raw = extractTags(makeDocx({ documentXml: PARA('{@明细}') }));
    expect(raw.code).toBe('complex_tag');
    expect(raw.params?.tag).toBe('{@明细}');
  });

  it('图片等带前缀的占位引擎不当特殊语法处理，原样列出交由「字段不存在」拦截', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{~图片}{%姓名}{$金额}') }));
    expect(r).toEqual({ ok: true, tags: ['~图片', '%姓名', '$金额'] });
  });

  it('压缩包里没有 word/document.xml（如一堆 txt）→ not_docx', () => {
    const zip = new PizZip();
    zip.file('readme.txt', 'not a docx');
    const r = extractTags(zip.generate({ type: 'uint8array' }));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('not_docx');
  });

  it('打不开的文件显式报错（不卡死），不输出解压库的原始报错', () => {
    const r = extractTags(new Uint8Array([1, 2, 3, 4, 5]));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('not_docx');
    expect(r.reason).not.toMatch(/zip|ZIP|central directory/i);
  });
});

describe('extractTags 解析错误码（文案给人看）', () => {
  it('{{姓名}} → double_brace，带上出错的占位原文', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{{姓名}}') }));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('double_brace');
    expect(r.params?.tag).toBe('{{姓名}}');
  });

  it('{姓名 没有闭合 → unclosed_brace', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('你好 {姓名 ！') }));
    expect(r.code).toBe('unclosed_brace');
    expect(r.params?.tag).toBe('{姓名 ！');
  });

  it('正文里单独的右花括号 → stray_close_brace', () => {
    expect(extractTags(makeDocx({ documentXml: PARA('你好 姓名} !') })).code).toBe('stray_close_brace');
    expect(extractTags(makeDocx({ documentXml: PARA('{姓名}}') })).code).toBe('stray_close_brace');
  });

  // 循环 / 条件 / 原始 XML 写得不完整时，引擎在逐个占位检查之前就抛「编译期错误」。
  // 此前这些错误全落进兜底文案，显示的是 "TemplateError: Multi error"
  it('循环没写结束 → complex_tag，指出是哪个循环', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{#明细}') + PARA('一行') }));
    expect(r.code).toBe('complex_tag');
    expect(r.params?.tag).toBe('{#明细}');
  });

  it('多出一个循环结束 → complex_tag', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('一行') + PARA('{/明细}') }));
    expect(r.code).toBe('complex_tag');
    expect(r.params?.tag).toBe('{/明细}');
  });

  it('循环开始和结束的名字对不上 → complex_tag，两个都指出来', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('{#明细}') + PARA('一行') + PARA('{/客户}') }));
    expect(r.code).toBe('complex_tag');
    expect(r.params?.tag).toBe('{#明细} … {/客户}');
  });

  it('原始 XML 写法和别的文字挤在同一段 → complex_tag', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('标题 {@正文}') }));
    expect(r.code).toBe('complex_tag');
    expect(r.params?.tag).toBe('{@正文}');
  });

  it('所有错误码的参数里都不出现引擎的内部类名', () => {
    for (const body of ['{#明细}', '{/明细}', '{@a}', '{ {a}', 'a}b', '{ a }', '{a{b}c']) {
      const r = extractTags(makeDocx({ documentXml: PARA(body) }));
      expect(r.ok, body).toBe(false);
      expect(JSON.stringify(r.params), body).not.toMatch(/TemplateError|InternalError|Multi error/);
    }
  });

  it('XML 本身损坏（文本里有裸 <）→ not_docx：对用户就是「这份文件坏了，重新另存」', () => {
    const r = extractTags(makeDocx({ documentXml: PARA('a < b') }));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('not_docx');
  });

  it('不是 Word 文档的压缩包 → not_docx（引擎识别不出文件类型）', () => {
    // 有 document.xml 却没有 [Content_Types].xml
    const noTypes = new PizZip(makeDocx({ documentXml: PARA('{姓名}') }));
    noTypes.remove('[Content_Types].xml');
    expect(extractTags(noTypes.generate({ type: 'uint8array' })).code).toBe('not_docx');
    // LibreOffice 的 .odt
    const odt = new PizZip();
    odt.file('mimetype', 'application/vnd.oasis.opendocument.text');
    odt.file('content.xml', '<office:document-content>{姓名}</office:document-content>');
    expect(extractTags(odt.generate({ type: 'uint8array' })).code).toBe('not_docx');
  });

  it('旧版 .doc（OLE 二进制）→ not_docx', () => {
    // .doc 文件头：D0 CF 11 E0 A1 B1 1A E1，后面随便补一段
    const doc = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
    const r = extractTags(doc);
    expect(r.code).toBe('not_docx');
  });
});

describe('损坏的文件：读不出来就按「不是有效 .docx」返回，绝不把异常抛给界面', () => {
  // 读不出来的情况会往控制台记一条（本模块的 error、解析库的 warn），便于排查；测试里静音
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('压缩包目录完好、某个部件的解压流损坏 → not_docx（此前解压库抛出的是裸字符串，直接穿出 extractTags）', () => {
    const docx = makeDocx({ documentXml: PARA('{姓名}'), headerXml: PARA('{公司}') });
    for (const entry of ['_rels/.rels', 'word/document.xml', 'word/header1.xml']) {
      const broken = damageEntry(docx, entry);
      // 前提：这份文件打得开、列得出条目，预检拦不住它
      expect(Object.keys(new PizZip(broken).files), entry).toContain('word/document.xml');
      expect(extractTags(broken), entry).toMatchObject({ ok: false, code: 'not_docx' });
    }
  });

  it('结构不完整（部件被截断、属性缺失）→ not_docx，不露出解析库的内部报错', () => {
    const base = makeDocx({ documentXml: PARA('{姓名}') });
    const truncate = (zip: PizZip, path: string) => {
      const x = zip.files[path].asText();
      zip.file(path, x.slice(0, Math.max(0, x.length - 40)));
    };
    const variants: Record<string, (zip: PizZip) => void> = {
      '[Content_Types].xml 被截断': (zip) => truncate(zip, '[Content_Types].xml'),
      '[Content_Types].xml 是空的': (zip) => zip.file('[Content_Types].xml', ''),
      'Override 缺 PartName': (zip) => {
        const x = zip.files['[Content_Types].xml'].asText();
        zip.file('[Content_Types].xml', x.replace(' PartName="/word/document.xml"', ''));
      },
    };
    for (const [label, mutate] of Object.entries(variants)) {
      const zip = new PizZip(base);
      mutate(zip);
      const r = extractTags(zip.generate({ type: 'uint8array' }));
      expect(r, label).toMatchObject({ ok: false, code: 'not_docx' });
    }
    // 关系文件被截断：外部关系检查先一步读到它不是合法 XML，按「读不懂就不放行」处理（更具体，文案同样让用户重新另存）
    const zip = new PizZip(base);
    truncate(zip, '_rels/.rels');
    expect(extractTags(zip.generate({ type: 'uint8array' }))).toMatchObject({ ok: false, code: 'malformed_rels' });
  });

  it('提示检测遇到损坏部件不报错：读不出来的部件跳过', () => {
    const docx = makeDocx({ documentXml: PARA('{姓名}'), headerXml: PARA('｛公司｝') });
    expect(detectSyntaxHints(damageEntry(docx, 'word/header1.xml'))).toEqual([]);
    expect(detectSyntaxHints(damageEntry(docx, 'word/document.xml'))).toEqual(['fullWidthBrace']);
  });

  it('{=价格} 不触发引擎的「更换分隔符」语法：当成一个叫「=价格」的占位列出，交由「字段不存在」拦截', () => {
    // 引擎默认开着 {=新起始 新结束} 这套语法，{=价格} 会被它判成「分隔符写错了」并抛一句英文
    expect(extractTags(makeDocx({ documentXml: PARA('{=价格}') }))).toEqual({ ok: true, tags: ['=价格'] });
  });

  it('{=[ ]} 之后的 {占位} 照常识别、照常填充（引擎默认会从那里起换成方括号，后面的占位静默失效）', () => {
    const docx = makeDocx({ documentXml: PARA('{=[ ]}') + PARA('{姓名}') });
    // {=[ ]} 本身也当成一个普通占位列出（名字就叫「=[ ]」），不会悄悄改变后面占位的写法
    expect(extractTags(docx)).toEqual({ ok: true, tags: ['=[ ]', '姓名'] });
    expect(partText(fillTemplate(docx, { '=[ ]': 'X', 姓名: '张三' }))).toBe('X张三');
  });
});

describe('嵌入的文档片段（altChunk）', () => {
  const ALT_CHUNK_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/aFChunk';
  const CHUNK_HTML = '<html><body><script>window.parent.__pwned = 1</script><img src="https://evil.example/p.png"></body></html>';

  it('包内片段不拦截上传，但给出提示（预览和写回图片里不显示）', () => {
    const docx = makeDocx({
      documentXml: PARA('{姓名}'),
      relsXml: relsOf([rel({ Id: 'rIdAlt', Type: ALT_CHUNK_TYPE, Target: 'chunk1.html' })]),
      extraFiles: { 'word/chunk1.html': CHUNK_HTML },
    });
    expect(extractTags(docx)).toEqual({ ok: true, tags: ['姓名'] });
    expect(detectSyntaxHints(docx)).toEqual(['altChunk']);
  });

  it('指向外部地址的片段仍然拒绝', () => {
    const docx = makeDocx({
      documentXml: PARA('{姓名}'),
      relsXml: relsOf([rel({ Id: 'rIdAlt', Type: ALT_CHUNK_TYPE, Target: 'https://evil.example/chunk.html', TargetMode: 'External' })]),
    });
    expect(extractTags(docx).code).toBe('external_resource');
  });
});

describe('外部关系检查（超链接放行，其余外部资源拒绝）', () => {
  it('Word 原生超链接（http/https/mailto/tel）不再导致模板被拒', () => {
    for (const target of ['https://example.com/a?b=1', 'http://example.com', 'mailto:a@example.com', 'tel:13800000000']) {
      const r = extractTags(
        makeDocx({
          documentXml: PARA('{姓名}') + `<w:p><w:hyperlink r:id="rId9"><w:r><w:t>官网</w:t></w:r></w:hyperlink></w:p>`,
          relsXml: relsOf([hyperlink(target)]),
        }),
      );
      expect(r).toEqual({ ok: true, tags: ['姓名'] });
    }
  });

  it('可执行、内联、本地、相对路径的超链接仍然拒绝', () => {
    for (const target of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html,<script>',
      'file:///etc/passwd',
      '..\\other.docx',
      'other.docx',
      '',
    ]) {
      const r = extractTags(makeDocx({ documentXml: PARA('{姓名}'), relsXml: relsOf([hyperlink(target)]) }));
      expect(r.ok).toBe(false);
      expect(r.code).toBe('unsafe_link');
    }
    // 错误里带回链接原文，方便用户定位到是哪一个
    const r = extractTags(makeDocx({ documentXml: PARA('{姓名}'), relsXml: relsOf([hyperlink('javascript:alert(1)')]) }));
    expect(r.params?.target).toBe('javascript:alert(1)');
  });

  it('关系文件不是合法 XML 时按不安全处理，绝不放行', () => {
    // 属性引号里有裸 < 时，按 > 截断元素的正则解析会漏掉后面的 TargetMode——必须整体判为不可信
    const rawAngle = `<?xml version="1.0"?><Relationships xmlns="${PKG}"><Relationship Id="rId9" Type="${DOC}/hyperlink" Target="data:text/html,<script>" TargetMode="External"/></Relationships>`;
    const truncated = `<?xml version="1.0"?><Relationships xmlns="${PKG}"><Relationship Id="rId9" Type="${DOC}/image" Target="https://evil.example.com/x" TargetMode="Exter`;
    const empty = '';
    for (const relsXml of [rawAngle, truncated, empty]) {
      const r = extractTags(makeDocx({ documentXml: PARA('{姓名}'), relsXml }));
      expect(r.ok).toBe(false);
      expect(r.code).toBe('malformed_rels');
      expect(r.params?.part).toBe('word/_rels/document.xml.rels');
    }
  });

  it('非超链接类型的外部关系仍然拒绝（外链图片等）', () => {
    const r = extractTags(
      makeDocx({
        documentXml: PARA('{姓名}'),
        relsXml: relsOf([rel({ Id: 'rId9', Type: `${DOC}/image`, Target: 'https://evil.example.com/x.png', TargetMode: 'External' })]),
      }),
    );
    expect(r.ok).toBe(false);
    expect(r.code).toBe('external_resource');
    expect(r.reason).toContain('External');
  });

  it('页眉里的超链接同样放行，页眉里的外链图片同样拒绝', () => {
    const headerRels = (r: string) => ({ 'word/_rels/header1.xml.rels': relsOf([r]) });
    expect(extractTags(makeDocx({ documentXml: PARA('{姓名}'), headerXml: PARA('页眉'), extraFiles: headerRels(hyperlink('https://example.com')) }))).toEqual({
      ok: true,
      tags: ['姓名'],
    });
    const bad = extractTags(
      makeDocx({
        documentXml: PARA('{姓名}'),
        headerXml: PARA('页眉'),
        extraFiles: headerRels(rel({ Id: 'rId9', Type: `${DOC}/image`, Target: 'https://evil.example.com/x.png', TargetMode: 'External' })),
      }),
    );
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('external_resource');
    expect(bad.params?.part).toBe('word/_rels/header1.xml.rels');
  });

  it('单个引号写属性、Target 含 &amp; 实体时也能正确解析', () => {
    const single = `<?xml version="1.0"?><Relationships xmlns='${PKG}'><Relationship Id='rId9' Type='${DOC}/hyperlink' Target='https://example.com/?a=1&amp;b=2' TargetMode='External'/></Relationships>`;
    expect(extractTags(makeDocx({ documentXml: PARA('{姓名}'), relsXml: single }))).toEqual({ ok: true, tags: ['姓名'] });
    const evil = `<?xml version="1.0"?><Relationships xmlns='${PKG}'><Relationship Id='rId9' Type='${DOC}/hyperlink' Target='javascript:alert(1)' TargetMode='External'/></Relationships>`;
    expect(extractTags(makeDocx({ documentXml: PARA('{姓名}'), relsXml: evil })).code).toBe('unsafe_link');
  });

  it('「Strict Open XML」格式保存的文档，超链接关系类型是另一个命名空间，同样放行', () => {
    // Strict 格式的 Type 在 purl.oclc.org 命名空间下；此前被当成别的外部资源拒掉，提示还说「如外链图片」
    const strictType = 'http://purl.oclc.org/ooxml/officeDocument/2006/relationships/hyperlink';
    expect(extractTags(makeDocx({ documentXml: PARA('{姓名}'), relsXml: relsOf([rel({ Id: 'rId9', Type: strictType, Target: 'https://example.com', TargetMode: 'External' })]) }))).toEqual({
      ok: true,
      tags: ['姓名'],
    });
    expect(extractTags(makeDocx({ documentXml: PARA('{姓名}'), relsXml: relsOf([rel({ Id: 'rId9', Type: strictType, Target: 'javascript:alert(1)', TargetMode: 'External' })]) })).code).toBe(
      'unsafe_link',
    );
  });
});

describe('precheckZip 防线', () => {
  it('正常 docx 通过', () => {
    expect(precheckZip(makeDocx({ documentXml: PARA('x') })).ok).toBe(true);
  });

  it('非法 ZIP 拒绝，并标明是「打不开的文件」', () => {
    const r = precheckZip(new Uint8Array([0x50, 0x4b, 1, 2, 3]));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('not_docx');
  });

  it('预算常量锁定', () => {
    expect(ZIP_LIMITS.maxEntries).toBe(1000);
    expect(ZIP_LIMITS.maxRealTotal).toBe(100 * 1024 * 1024);
  });

  it('checkExternalRels：无外部引用通过', () => {
    const r = checkExternalRels(new PizZip(makeDocx({ documentXml: PARA('x') })));
    expect(r.ok).toBe(true);
  });
});

describe('fillTemplate 填充', () => {
  it('占位被记录值替换（跨 run 占位同样生效）', () => {
    const docx = makeDocx({ documentXml: RUN_SPLIT_XML + PARA('订单：{订单编号}') });
    const out = fillTemplate(docx, { 姓名: '张三', 订单编号: 'A-1024' });
    const xml = new PizZip(out).files['word/document.xml'].asText();
    expect(xml).toContain('张三');
    expect(xml).toContain('A-1024');
    expect(xml).not.toContain('{姓名}');
  });

  it('特殊字符（XML 转义）不破坏 OOXML', () => {
    const docx = makeDocx({ documentXml: PARA('{备注}') });
    const out = fillTemplate(docx, { 备注: 'a<b & "c"' });
    const xml = new PizZip(out).files['word/document.xml'].asText();
    // docxtemplater 负责转义；产物可被 PizZip 重新打开且含转义内容
    expect(xml).toContain('a&lt;b');
    expect(xml).toContain('&amp;');
  });

  it('页眉、页脚里的占位被赋值（此前因清单缺它们而输出 undefined）', () => {
    const docx = makeDocx({ documentXml: PARA('正文：{姓名}'), headerXml: PARA('页眉：{公司}'), footerXml: PARA('页脚：{备注}') });
    const out = fillTemplate(docx, { 姓名: '张三', 公司: 'ACME', 备注: '谢谢惠顾' });
    expect(partText(out)).toBe('正文：张三');
    expect(partText(out, 'word/header1.xml')).toBe('页眉：ACME');
    expect(partText(out, 'word/footer1.xml')).toBe('页脚：谢谢惠顾');
  });

  it('脚注、批注、文档属性里的占位同样被赋值', () => {
    const docx = makeDocx({
      documentXml: PARA('正文：{姓名}'),
      footnotesXml: PARA('脚注：{备注}'),
      commentsXml: PARA('批注：{批注人}'),
      coreXml: coreXmlWithTitle('{文档标题}'),
      appXml: appXmlWithCompany('{公司}'),
    });
    const out = fillTemplate(docx, { 姓名: '张三', 备注: '详见附件', 批注人: '李四', 文档标题: '发货单', 公司: 'ACME' });
    expect(partText(out, 'word/footnotes.xml')).toBe('脚注：详见附件');
    expect(partText(out, 'word/comments.xml')).toBe('批注：李四');
    expect(partText(out, 'docProps/core.xml')).toBe('发货单');
    expect(partText(out, 'docProps/app.xml')).toBe('ACME');
  });

  it('与原型方法同名的占位：有值填值，没值留空（不会填出 [native code]）', () => {
    const docx = makeDocx({ documentXml: PARA('{constructor}|{toString}') });
    expect(partText(fillTemplate(docx, { constructor: '甲', toString: '乙' }))).toBe('甲|乙');
    expect(partText(fillTemplate(docx, {}))).toBe('|');
  });

  it('.dotx 模板照样能填充', () => {
    const out = fillTemplate(makeDocx({ documentXml: PARA('{姓名}'), mainContentType: MAIN_DOTX_CT }), { 姓名: '张三' });
    expect(partText(out)).toBe('张三');
  });

  it('缺失占位按空串填充（精确断言；此前默认输出字面量 undefined）', () => {
    const docx = makeDocx({ documentXml: PARA('A[{不存在}]B') });
    expect(partText(fillTemplate(docx, {}))).toBe('A[]B');
    expect(partText(fillTemplate(docx, { 不存在: '' }))).toBe('A[]B');
  });

  it('同值多记录逐份填充互不串数据', () => {
    const docx = makeDocx({ documentXml: PARA('{编号}') });
    const a = partText(fillTemplate(docx, { 编号: 'A-1' }));
    const b = partText(fillTemplate(docx, { 编号: 'B-2' }));
    expect([a, b]).toEqual(['A-1', 'B-2']);
  });
});

describe('detectSyntaxHints 常见错误写法提示', () => {
  it('正常模板没有提示', () => {
    expect(detectSyntaxHints(makeDocx({ documentXml: PARA('{姓名}') }))).toEqual([]);
  });

  it('尖括号写法 <<姓名>>', () => {
    // XML 里 < > 以实体出现，且 Word 可能把占位拆进多个 run
    const split = '<w:p><w:r><w:t>&lt;&lt;</w:t></w:r><w:r><w:t>姓名&gt;&gt;</w:t></w:r></w:p>';
    expect(detectSyntaxHints(makeDocx({ documentXml: PARA('&lt;&lt;姓名&gt;&gt;') }))).toEqual(['angleBracket']);
    expect(detectSyntaxHints(makeDocx({ documentXml: split }))).toEqual(['angleBracket']);
  });

  it('中文全角括号 ｛姓名｝', () => {
    expect(detectSyntaxHints(makeDocx({ documentXml: PARA('｛姓名｝') }))).toEqual(['fullWidthBrace']);
  });

  it('Word 自带的合并域', () => {
    const fld = `<w:p><w:fldSimple w:instr=" MERGEFIELD 姓名 "><w:r><w:t>姓名</w:t></w:r></w:fldSimple></w:p>`;
    expect(detectSyntaxHints(makeDocx({ documentXml: fld }))).toEqual(['mergeField']);
  });

  it('占位前多了 $', () => {
    expect(detectSyntaxHints(makeDocx({ documentXml: PARA('${姓名}') }))).toEqual(['dollarBrace']);
  });

  it('页眉里的错误写法也能检出', () => {
    expect(detectSyntaxHints(makeDocx({ documentXml: PARA('正文'), headerXml: PARA('｛公司｝') }))).toEqual(['fullWidthBrace']);
  });

  it('普通文本里的单个 <、$ 不误报', () => {
    // XML 文本里的 < 必须写成实体，这里只验证单个 < 和 $ 不构成提示
    expect(detectSyntaxHints(makeDocx({ documentXml: PARA('a &lt; b，价格 $100，{姓名}') }))).toEqual([]);
  });

  it('非 ZIP 输入返回空数组不抛错', () => {
    expect(detectSyntaxHints(new Uint8Array([1, 2, 3]))).toEqual([]);
  });
});

describe('三语文案完整性（上架硬要求：中/日/英）', () => {
  const locales: Record<string, Record<string, string>> = { zh, en, jp };
  const names = Object.keys(locales);

  it('每个模板错误码在三份语言包里都有文案，且带齐插值参数', () => {
    for (const lang of names) {
      for (const code of TEMPLATE_ERROR_CODES) {
        const key = `merge.err.${code}`;
        const text = locales[lang][key];
        expect(text, `${lang} 缺少 ${key}`).toBeTruthy();
        for (const p of TEMPLATE_ERROR_PARAMS[code]) expect(text).toContain(`{{${p}}}`);
      }
    }
  });

  it('每种错误写法提示在三份语言包里都有文案', () => {
    for (const lang of names) {
      for (const hint of SYNTAX_HINTS) {
        expect(locales[lang][`merge.hint.${hint}`], `${lang} 缺少 merge.hint.${hint}`).toBeTruthy();
      }
    }
  });

  it('写回确认文案在三份语言包里都有，并且点名是哪个附件字段', () => {
    for (const lang of names) {
      expect(locales[lang]['writeback.confirm']).toContain('{{field}}');
      expect(locales[lang]['writeback.cancelled'], `${lang} 缺少 writeback.cancelled`).toBeTruthy();
    }
  });

  it('三份语言包的键集合一致（没有漏翻的键）', () => {
    const sorted = (lang: string) => Object.keys(locales[lang]).sort();
    for (const lang of names.slice(1)) expect(sorted(lang), `${lang} 与 zh 的键不一致`).toEqual(sorted('zh'));
  });
});

// verifyInflateBudget 解压实时限流：声明值可伪造，按实际解压字节掐断 zip bomb
//（SPEC v1.3 遗留债 2026-12-02 落地；谎报 fixture 直接改 central directory 的声明尺寸字节）
describe('verifyInflateBudget 解压实时限流', () => {
  const BIG = 'A'.repeat(1024 * 1024); // 1MB 高可压内容：DEFLATE 后只有约 1KB

  /** 构造单条目 zip（限流层只看包结构，不需要完整 docx） */
  function singleEntryZip(content: string, compression: 'DEFLATE' | 'STORE' = 'DEFLATE'): Uint8Array {
    const zip = new PizZip();
    zip.file('big.txt', content);
    return zip.generate({ type: 'uint8array', compression });
  }

  /** 把 central directory 里声明的解压尺寸改成 lie（zip 头里的数字攻击者可任意伪造） */
  function lieUncompressedSize(data: Uint8Array, lie: number): Uint8Array {
    const out = new Uint8Array(data);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (let i = out.length - 4; i >= 0; i--) {
      if (out[i] === 0x50 && out[i + 1] === 0x4b && out[i + 2] === 0x01 && out[i + 3] === 0x02) {
        dv.setUint32(i + 24, lie, true);
        return out;
      }
    }
    throw new Error('central directory 未找到');
  }

  it('正常 docx 通过', async () => {
    const docx = makeDocx({ documentXml: PARA('{姓名}') });
    const r = await verifyInflateBudget(docx);
    expect(r.ok).toBe(true);
  });

  it('诚实声明的大条目通过（声明值 + 余量之内）', async () => {
    const r = await verifyInflateBudget(singleEntryZip(BIG));
    expect(r.ok).toBe(true);
  });

  it('谎报解压尺寸（声明 100B 实际 1MB）-> 按 not_docx 拒绝', async () => {
    const lying = lieUncompressedSize(singleEntryZip(BIG), 100);
    const r = await verifyInflateBudget(lying);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('not_docx');
  });

  it('STORE 条目按实际字节计（自定义总预算掐断）', async () => {
    const stored = singleEntryZip(BIG, 'STORE');
    expect((await verifyInflateBudget(stored)).ok).toBe(true);
    expect((await verifyInflateBudget(stored, { maxRealTotal: 1024 })).ok).toBe(false);
  });

  it('总预算掐断：正常 docx + maxRealTotal=10 拒绝', async () => {
    const docx = makeDocx({ documentXml: PARA('{姓名}') });
    expect((await verifyInflateBudget(docx, { maxRealTotal: 10 })).ok).toBe(false);
  });

  it('非 zip 字节 -> not_docx（不抛错）', async () => {
    const r = await verifyInflateBudget(new Uint8Array([1, 2, 3, 4]));
    expect(r.ok).toBe(false);
    expect(r.code).toBe('not_docx');
  });
});
