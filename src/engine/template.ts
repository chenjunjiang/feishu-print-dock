// ZIP 炸弹防线 + docx 占位解析与填充（docxtemplater 官方 API，禁自写正则解析占位）
// SPEC v1.3 顺序锁：先读 ZIP central directory 预检 -> .rels 外部资源检查 -> docxtemplater 解析
// 2026-12-02 修复：占位清单直接取引擎编译结果里被接管的全部部件（与填充同一真源，引擎会替换的占位一个不漏）；
// 缺失值输出空串；超链接按「关系类型 + 协议白名单」放行；解析错误映射为错误码；常见错误写法提示
// 根因证据：docs/evidence/2026-12-02-print-dock-word-merge-fixes.md

import PizZip from 'pizzip';
import Docxtemplater from 'docxtemplater';

/**
 * 「不是有效的 Word 文档」的中文兜底文案（界面用 merge.err.not_docx 三语文案）
 * 四种情况共用：文件打不开、压缩包里没有 word/document.xml、引擎识别不出文件类型、不是 docx 的其它 Office 格式
 */
const NOT_DOCX_REASON = '这不是有效的 .docx 文件（可能是旧版 .doc，或文件已损坏）。请用 Word 或 WPS 另存为 .docx 后重新上传';

/** ZIP 预检预算（声明值，不可信——解压时仍按实际字节限流） */
export const ZIP_LIMITS = {
  maxEntries: 1000,
  maxDeclaredTotal: 100 * 1024 * 1024,
  maxDeclaredSingle: 50 * 1024 * 1024,
  maxRatio: 100,
  /** 解压实时限流（实际输出字节） */
  maxRealTotal: 100 * 1024 * 1024,
};

export interface ZipCheckResult {
  ok: boolean;
  reason?: string;
  /** not_docx = 文件根本打不开（旧版 .doc、改了扩展名的其它文件、没下载完整）；超限类拒绝没有 code，直接显示 reason */
  code?: TemplateErrorCode;
}

/**
 * ZIP central directory 预检（不进入解压）：
 * PizZip 解析目录结构即得文件清单与声明尺寸；声明超限直接拒绝
 */
export function precheckZip(data: Uint8Array): ZipCheckResult {
  let zip: PizZip;
  try {
    zip = new PizZip(data);
  } catch {
    // 旧版 .doc、改了扩展名的其它文件、没下载完整的文件都走到这里：给人话，不给解压库的原始报错
    return { ok: false, code: 'not_docx', reason: NOT_DOCX_REASON };
  }
  const files = Object.values(zip.files);
  if (files.length > ZIP_LIMITS.maxEntries) {
    return { ok: false, reason: `文件数 ${files.length} 超过上限 ${ZIP_LIMITS.maxEntries}` };
  }
  let declaredTotal = 0;
  for (const f of files) {
    // PizZip 的 unsafeOriginalSize 为声明解压尺寸（可能为负/缺失，视为未知交给实时限流）
    const declared = (f as unknown as { unsafeOriginalSize?: number }).unsafeOriginalSize ?? 0;
    if (declared > ZIP_LIMITS.maxDeclaredSingle) {
      return { ok: false, reason: `单文件声明大小超限: ${f.name}` };
    }
    declaredTotal += Math.max(0, declared);
    const compressed = (f as unknown as { _data?: { length?: number } })._data?.length ?? 0;
    if (compressed > 0 && declared / compressed > ZIP_LIMITS.maxRatio && declared > 1024) {
      return { ok: false, reason: `压缩比异常（>${ZIP_LIMITS.maxRatio}:1）: ${f.name}` };
    }
  }
  if (declaredTotal > ZIP_LIMITS.maxDeclaredTotal) {
    return { ok: false, reason: `声明解压总大小 ${Math.round(declaredTotal / 1048576)}MB 超限` };
  }
  return { ok: true };
}

// ---- 解压实时字节限流（SPEC v1.3 的「按实际输出字节硬限流」，2026-12-02 落地） ----

/** pizzip 条目内部结构（私有 API，只读这几个字段；升级 pizzip 时这里要复查） */
interface PizZipEntryData {
  /** 压缩方式：'\x08\x00' = DEFLATE，'\x00\x00' = STORE */
  compressionMethod?: string;
  /** zip 元数据里声明的解压后尺寸（可伪造，仅作预算基线，实际字节另数） */
  uncompressedSize?: number;
  /** 原始压缩字节（未 deflate 的条目上不存在） */
  getCompressedContent?: () => Uint8Array;
}

/** 每个条目允许的实际解压字节数 = 声明值 + 这份余量（头部写小了、实际超大即在这里被掐断） */
const ENTRY_SIZE_SLACK = 64 * 1024;

/** 把字节包成一个 ReadableStream（不经过 Blob：jsdom 的 Blob 没有 stream()，单测跑不了） */
function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * 流式解压一个条目，实时统计输出字节；超过 budget 立即中止（不会把超大内容整个解出来）
 * @returns 实际解压字节数；超限返回 null
 */
async function inflateWithBudget(raw: Uint8Array, budget: number): Promise<number | null> {
  // DOM 类型把 DecompressionStream 标成 BufferSource 通道，实际收发都是 Uint8Array，按运行时行为断言
  const ds = new DecompressionStream('deflate-raw') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
  const stream = bytesStream(raw).pipeThrough(ds);
  const reader = stream.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return total;
      total += value.length;
      if (total > budget) {
        await reader.cancel();
        return null;
      }
    }
  } catch {
    // 解压中途报错（如条目数据已损坏）：与超限同样按「读不出真实尺寸」处理，调用方给 not_docx
    return null;
  }
}

/**
 * 解压实时字节限流：把包内每个条目真实解压一遍核对尺寸，总计不超过 maxRealTotal。
 * 此前的防线只看「声明值」（zip 目录里写的数字，攻击者可任意伪造：声明 1MB、
 * 实际解出几 GB 的零会把标签页撑爆）；这里按实际输出字节掐断，声明再骗也没用。
 * 解压两遍（这里一遍、引擎一遍）的成本对 ≤10MB 的模板可忽略。
 * 必须在 precheckZip 之后、解析/填充之前调用。
 */
export async function verifyInflateBudget(
  data: Uint8Array,
  limits: { maxRealTotal: number } = ZIP_LIMITS,
): Promise<ZipCheckResult> {
  let zip: PizZip;
  try {
    zip = new PizZip(data);
  } catch {
    return { ok: false, code: 'not_docx', reason: NOT_DOCX_REASON };
  }
  let totalReal = 0;
  for (const f of Object.values(zip.files)) {
    if (f.dir) continue;
    const entry = (f as unknown as { _data?: PizZipEntryData })._data;
    // 声明值从 pizzip 条目元数据取。注意 pizzip 没有 JSZip 的 unsafeOriginalSize（读到的一直是 undefined），
    // 2026-12-02 实测踩过：用它做预算基线等于基线恒 0，正常 docx 的 document.xml 一超 64KB 余量就被误杀
    const declared = entry?.uncompressedSize ?? 0;
    // pizzip 升级后内部结构变了：限流层缺席，退回声明值预检（不拦上传，但要留痕便于发现）
    if (!entry || typeof entry.getCompressedContent !== 'function') {
      // eslint-disable-next-line no-console
      console.warn(`[print-dock] 无法读取条目 ${f.name} 的压缩数据，实时限流跳过该条目`);
      continue;
    }
    if (entry.compressionMethod === '\u0000\u0000') {
      // STORE：无压缩，实际尺寸 = 压缩尺寸
      const size = entry.getCompressedContent().length;
      totalReal += size;
      if (totalReal > limits.maxRealTotal) {
        return { ok: false, code: 'not_docx', reason: NOT_DOCX_REASON };
      }
      continue;
    }
    let raw: Uint8Array;
    try {
      raw = entry.getCompressedContent();
    } catch {
      // 解不出来 = 文件损坏，统一按「不是有效 docx」处理
      return { ok: false, code: 'not_docx', reason: NOT_DOCX_REASON };
    }
    const actual = await inflateWithBudget(raw, declared + ENTRY_SIZE_SLACK);
    if (actual === null) {
      // 头部把尺寸写小、实际解出远超声明：zip bomb 形态，拒绝
      return { ok: false, code: 'not_docx', reason: NOT_DOCX_REASON };
    }
    totalReal += actual;
    if (totalReal > limits.maxRealTotal) {
      return { ok: false, code: 'not_docx', reason: NOT_DOCX_REASON };
    }
  }
  return { ok: true };
}

// ---- .rels 外部资源检查 ----

/** 超链接关系类型：前一种是 Word 默认保存的（Transitional），后一种是「Strict Open XML」格式保存的 */
const HYPERLINK_REL_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  'http://purl.oclc.org/ooxml/officeDocument/2006/relationships/hyperlink',
]);
/** 嵌入的其它文档片段（Word「插入 → 对象 → 文件中的文字」生成）：预览库默认会把它当 HTML 放进 iframe 执行 */
const ALT_CHUNK_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/aFChunk';
/** 放行的超链接协议：只允许不可执行、不内联数据的协议 */
const SAFE_LINK_SCHEMES = ['http', 'https', 'mailto', 'tel'];

interface Relationship {
  Type?: string;
  Target?: string;
  TargetMode?: string;
}

export interface ExternalRelsResult {
  ok: boolean;
  reason?: string;
  code?: 'external_resource' | 'unsafe_link' | 'malformed_rels';
  params?: Record<string, string>;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 用标准 XML 解析器读取 .rels 里的 Relationship 元素属性
 * 不能用正则按 > 截断元素：属性引号里若有裸 <，元素会在半截被截断，后面的 TargetMode 就读不到
 * @returns 解析失败（不是合法 XML）返回 null，调用方按不安全处理
 */
function parseRelationships(xml: string): Relationship[] | null {
  const dom = new DOMParser().parseFromString(xml, 'application/xml');
  if (dom.getElementsByTagName('parsererror').length > 0) return null;
  return Array.from(dom.getElementsByTagName('*'))
    .filter((el) => el.localName === 'Relationship')
    .map((el) => ({
      Type: el.getAttribute('Type') ?? undefined,
      Target: el.getAttribute('Target') ?? undefined,
      TargetMode: el.getAttribute('TargetMode') ?? undefined,
    }));
}

/**
 * .rels 外部资源检查（覆盖包内全部 .rels，含页眉页脚）：
 * - 超链接关系且协议在白名单内 → 放行：超链接在渲染时不发起任何请求，不影响「不主动上传」的隐私承诺
 * - 其余任何 TargetMode="External" 的关系一律拒绝：外链图片、附加模板等会在渲染或打开时拉取外部资源
 * - .rels 不是合法 XML → 拒绝：读不懂就无法判断，不放行
 * 协议用白名单而非黑名单：解析不出来、相对路径、file:、javascript:、data: 等全部落在「拒绝」一侧
 */
export function checkExternalRels(zip: PizZip): ExternalRelsResult {
  const relPaths = Object.keys(zip.files).filter((p) => p.endsWith('.rels'));
  for (const p of relPaths) {
    const parsed = parseRelationships(zip.files[p].asText());
    if (parsed === null) {
      return {
        ok: false,
        code: 'malformed_rels',
        params: { part: p },
        reason: `模板的关系文件无法解析: ${p}。请用 Word 或 WPS 重新另存为 .docx 后再上传`,
      };
    }
    for (const r of parsed) {
      if (!/^external$/i.test((r.TargetMode ?? '').trim())) continue;
      if (r.Type !== undefined && HYPERLINK_REL_TYPES.has(r.Type)) {
        // 协议必须出现在开头且全为 ASCII；带前导空白/控制字符、全角字符的一律匹配失败
        const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(r.Target ?? '')?.[1].toLowerCase();
        if (scheme && SAFE_LINK_SCHEMES.includes(scheme)) continue;
        return {
          ok: false,
          code: 'unsafe_link',
          params: { target: r.Target ?? '', part: p },
          reason: `模板含不安全的超链接: ${r.Target ?? ''}（${p}）`,
        };
      }
      return {
        ok: false,
        code: 'external_resource',
        params: { part: p },
        reason: `模板含外部资源引用（TargetMode=External）: ${p}`,
      };
    }
  }
  return { ok: true };
}

// ---- 占位解析 ----

/** 错误码清单：界面用 merge.err.<code> 的三语文案展示，params 为插值；没有 code 的旧错误直接显示 reason */
export const TEMPLATE_ERROR_CODES = [
  'double_brace',
  'unclosed_brace',
  'stray_close_brace',
  'whitespace_in_tag',
  'complex_tag',
  'unsafe_link',
  'external_resource',
  'malformed_rels',
  'parse_failed',
  'not_docx',
] as const;
export type TemplateErrorCode = (typeof TEMPLATE_ERROR_CODES)[number];

/** 每个错误码文案里必须出现的插值参数（三语文案完整性测试据此校验） */
export const TEMPLATE_ERROR_PARAMS: Record<TemplateErrorCode, string[]> = {
  double_brace: ['tag'],
  unclosed_brace: ['tag'],
  stray_close_brace: ['tag'],
  whitespace_in_tag: ['tag'],
  complex_tag: ['tag'],
  unsafe_link: ['target'],
  external_resource: ['part'],
  malformed_rels: ['part'],
  parse_failed: ['detail'],
  not_docx: [],
};

/**
 * 模板里的可疑写法（语言包键 merge.hint.<值>）。只提示、不拦截
 * 前四种解释「为什么一个占位都没识别到」；后两种在有占位的情况下也要单独提示
 */
export const SYNTAX_HINTS = ['angleBracket', 'fullWidthBrace', 'mergeField', 'dollarBrace', 'altChunk'] as const;
export type SyntaxHint = (typeof SYNTAX_HINTS)[number];
/** 有占位时仍然要逐条显示的提示 */
export const HINTS_WITH_TAGS: SyntaxHint[] = ['dollarBrace', 'altChunk'];

/**
 * 引擎选项。解析和填充两处必须用同一份（清单和填充才是同一个解析结果）
 * - syntax.changeDelimiterPrefix 置空：关掉引擎「{=[ ]} 更换分隔符」的语法。本插件只认 {字段名}，
 *   不关的话 {=价格} 会报一句英文错；{=[ ]} 之后的 {占位} 会被引擎当成普通文字，既不列出也不填充
 * - nullGetter 返回空串：缺失的占位留空，不输出字面量 undefined
 * - paragraphLoop / linebreaks 关：引擎的默认解析范围，改动会改变「哪些写法算占位」
 * - errorLogging 关：不往控制台倾倒错误的 JSON
 */
const ENGINE_OPTIONS = {
  paragraphLoop: false,
  linebreaks: false,
  errorLogging: false,
  nullGetter: () => '',
  syntax: { changeDelimiterPrefix: null },
} as const;

/** 占位符提取结果 */
export interface TemplateTags {
  ok: boolean;
  tags: string[];
  /** 失败原因（中文兜底文案） */
  reason?: string;
  code?: TemplateErrorCode;
  params?: Record<string, string>;
}

/** docxtemplater 抛出的模板错误：id 在 properties 里；多个错误时包成 multi_error，子错误在 properties.errors */
interface TemplatedError {
  properties?: { id?: string; errors?: unknown[] };
}

type ErrorProps = Record<string, unknown>;

const text = (v: unknown) => String(v ?? '').trim();
/** 花括号里的内容还原成占位写法：`#明细` -> `{#明细}` */
const asTag = (inner: string) => (inner ? `{${inner}}` : '');

/**
 * 文件本身不是一份能用的 Word 文档：类型识别不出、不是 docx 的其它 Office 格式、内部 XML 已损坏。
 * 引擎在构造函数里就抛出，还没走到占位解析——对用户来说是同一件事：重新另存一份 .docx
 */
const NOT_DOCX_IDS = new Set([
  'filetype_not_identified',
  'filetype_not_handled',
  'filetype_not_supported',
  'xlsx_filetype_needs_xlsx_module',
  'file_has_invalid_xml',
  'malformed_xml',
]);

/**
 * 循环 / 条件 / 原始 XML 写法在引擎里属于编译期错误：逐个占位检查之前就抛出。
 * 所以在这里把它们的错误 id 归到 complex_tag，并还原用户写下的原样——
 * 引擎给的 xtag 已经去掉前缀只剩名字，前缀要按错误类型补回去
 */
const COMPLEX_TAG_IDS = new Set([
  'unclosed_loop',
  'unopened_loop',
  'closing_tag_does_not_match_opening_tag',
  'unbalanced_loop_tags',
  'loop_position_invalid',
  'raw_tag_outerxml_invalid',
  'raw_xml_tag_should_be_only_text_in_paragraph',
  'no_xml_tag_found_at_left',
  'no_xml_tag_found_at_right',
]);

function complexTagOf(p: ErrorProps): string {
  const name = text(p.xtag);
  switch (p.id) {
    case 'unclosed_loop':
      return asTag(`#${name}`);
    case 'unopened_loop':
      return asTag(`/${name}`);
    case 'closing_tag_does_not_match_opening_tag':
      return `${asTag(`#${text(p.openingtag)}`)} … ${asTag(`/${text(p.closingtag)}`)}`;
    case 'unbalanced_loop_tags': {
      const pair = p.pair as { left?: string; right?: string } | undefined;
      return `${asTag(`#${text(pair?.left)}`)} … ${asTag(`/${text(pair?.right)}`)}`;
    }
    case 'raw_tag_outerxml_invalid':
    case 'raw_xml_tag_should_be_only_text_in_paragraph':
      return asTag(`@${name}`);
    default:
      // 其余（循环位置不合法、找不到外层段落）的错误带着出错的片段，片段里有原始写法就用它
      return asTag(text((p.part as { raw?: string } | undefined)?.raw) || name);
  }
}

/**
 * 把解析模板时抛出的错误翻译成错误码
 * 引擎的模板错误带 properties.id；多个错误时包成 multi_error，子错误在 properties.errors
 * 兜底只取引擎的解释文字（explanation），不带内部类名和堆栈
 */
function classifyTemplateError(e: unknown): { code: TemplateErrorCode; params: Record<string, string>; reason: string } {
  const err = e as TemplatedError;
  const subs = (err?.properties?.id === 'multi_error' ? err.properties.errors : [e]) as TemplatedError[];
  const props = (s: TemplatedError) => (s?.properties ?? {}) as ErrorProps;
  const hasId = (s: TemplatedError) => typeof props(s).id === 'string';
  // 判定顺序：先看有没有「多了一个左花括号」，它同时会伴随一个多余的右花括号
  for (const s of subs) {
    const p = props(s);
    if (p.id === 'duplicate_open_tag') {
      return {
        code: 'double_brace',
        params: { tag: text(p.context ?? p.xtag) },
        reason: `占位 ${text(p.context ?? p.xtag)} 用了两层花括号，请改成一层，例如 {客户名称}`,
      };
    }
  }
  for (const s of subs) {
    const p = props(s);
    if (p.id === 'unclosed_tag') {
      return {
        code: 'unclosed_brace',
        params: { tag: text(p.context ?? p.xtag) },
        reason: `花括号没有闭合: ${text(p.context ?? p.xtag)}。占位必须用 { 和 } 成对包住字段名`,
      };
    }
  }
  for (const s of subs) {
    const p = props(s);
    if (p.id === 'duplicate_close_tag') {
      return {
        code: 'stray_close_brace',
        params: { tag: text(p.context ?? p.xtag) },
        reason: `有多余的右花括号: ${text(p.context ?? p.xtag)}。单独出现的 } 会干扰占位识别，请删除`,
      };
    }
    if (p.id === 'unopened_tag') {
      const tag = `${text(p.xtag)}}`;
      return {
        code: 'stray_close_brace',
        params: { tag },
        reason: `有多余的右花括号: ${tag}。单独出现的 } 会干扰占位识别，请删除`,
      };
    }
  }
  for (const s of subs) {
    const p = props(s);
    if (hasId(s) && NOT_DOCX_IDS.has(p.id as string)) {
      return { code: 'not_docx', params: {}, reason: NOT_DOCX_REASON };
    }
    if (hasId(s) && COMPLEX_TAG_IDS.has(p.id as string)) {
      const tag = complexTagOf(p);
      return {
        code: 'complex_tag',
        params: { tag },
        reason: `暂不支持 ${tag} 这类循环/条件占位，当前版本只能把字段值作为文字填入`,
      };
    }
  }
  // 一条带 id 的引擎错误都没有：不是模板写法的问题，是文件本身读不出来
  // （压缩包目录完好但某个部件的解压流损坏、结构不完整）。这类异常没有可读的文字，统一按「文件坏了」处理
  if (!subs.some(hasId)) {
    console.error('[print-dock] 模板读取失败', e);
    return { code: 'not_docx', params: {}, reason: NOT_DOCX_REASON };
  }
  // 兜底：没见过的引擎错误。只取引擎错误的解释文字（没有解释时取它的消息），不带类名和堆栈；
  // 一条文字都没有时给个固定占位，界面上不会出现「模板解析失败：。」
  const explanations = subs
    .filter(hasId)
    .map((s) => text(props(s).explanation) || text((s as { message?: string } | undefined)?.message));
  const detail = explanations.filter(Boolean).join('; ').slice(0, 150) || 'unknown parse error';
  return { code: 'parse_failed', params: { detail }, reason: `模板解析失败: ${detail}` };
}

/** 主文档部件：清单里排在最前 */
const MAIN_PART = 'word/document.xml';

/** 编译后的片段（docxtemplater 的 compiled 结构；官方 InspectModule 读的也是这份字段） */
interface CompiledPart {
  type?: string;
  /** 占位名：引擎填充时按键原样查找，不去空白 */
  value?: string;
  /** 花括号内的原始写法。只有被模块接管的占位才带（循环 #、条件 ^、结束 /、原始 XML @），普通占位没有 */
  raw?: string;
  module?: string;
  subparsed?: unknown;
}

/**
 * 引擎编译过的全部部件，按「主文档在最前、其余保持引擎顺序」返回各自的顶层片段
 * 编译范围 = 引擎渲染时会替换的全部部件：正文、页眉、页脚、脚注、批注、文档属性
 */
function compiledParts(doc: Docxtemplater): CompiledPart[][] {
  const compiled = (doc as unknown as { compiled?: Record<string, { postparsed?: CompiledPart[] }> }).compiled ?? {};
  const files = Object.keys(compiled);
  const ordered = files.includes(MAIN_PART) ? [MAIN_PART, ...files.filter((f) => f !== MAIN_PART)] : files;
  return ordered.map((f) => compiled[f]?.postparsed ?? []);
}

/**
 * 占位清单 = 引擎编译结果里的全部普通占位，按出现顺序去重
 * 不用引擎自带的 getTags()，它有三处漏：
 *  - 只认 .docx 的正文类型：.dotx / .docm 模板的正文占位整段不列，填充时却照样替换
 *  - 不列脚注、批注、文档属性里的占位
 *  - 用普通对象当容器：{constructor}、{toString} 这类与原型方法同名的占位被吞掉
 * 漏列的后果都一样：界面上没有对应的字段映射，填充时被静默置空
 * 不做二次解析、不做 trim：清单里的名字必须和引擎填充时查找的键逐字相同
 */
function collectTags(doc: Docxtemplater): string[] {
  const out: string[] = [];
  for (const parts of compiledParts(doc)) {
    for (const part of parts) {
      if (part.type !== 'placeholder' || part.module) continue;
      const tag = part.value ?? '';
      if (tag && !out.includes(tag)) out.push(tag);
    }
  }
  return out;
}

/**
 * 找出被引擎模块接管的占位（循环、条件、原始 XML）
 * 这类占位的名字会丢掉前缀只剩后半截：若表里恰有同名字段就会被放行，然后按字符逐个循环
 * 返回花括号内的原始写法（含 # ^ / @ 前缀）；没有则返回 null
 */
function findComplexPlaceholder(doc: Docxtemplater): string | null {
  for (const parts of compiledParts(doc)) {
    for (const part of parts) {
      if (part.type === 'placeholder' && (part.module || part.subparsed)) return part.raw ?? part.value ?? '';
    }
  }
  return null;
}

/**
 * 提取 docx 模板的占位清单（引擎会替换的全部部件）
 * 清单、界面校验、填充共用引擎的同一份编译结果：引擎当作占位的必然被列出和校验
 *
 * 这个函数对界面的承诺是**永不抛异常**：压缩包的目录完好、某个部件的解压流却损坏时，
 * 读任何一个部件都可能抛错（解压库抛的是裸字符串）。所以整体兜住，意料之外的情况一律按「这份文件坏了」返回
 */
export function extractTags(data: Uint8Array): TemplateTags {
  try {
    const pre = precheckZip(data);
    if (!pre.ok) return { ok: false, tags: [], reason: pre.reason, code: pre.code };
    return extractTagsFromOpenZip(new PizZip(data));
  } catch (e) {
    const mapped = classifyTemplateError(e);
    return { ok: false, tags: [], reason: mapped.reason, code: mapped.code, params: mapped.params };
  }
}

function extractTagsFromOpenZip(zip: PizZip): TemplateTags {
  // docx 必须包含 word/document.xml（.odt、.txt 压缩包等都没有）
  if (!zip.files['word/document.xml']) {
    return { ok: false, tags: [], code: 'not_docx', reason: NOT_DOCX_REASON };
  }
  const rels = checkExternalRels(zip);
  if (!rels.ok) return { ok: false, tags: [], reason: rels.reason, code: rels.code, params: rels.params };

  // 构造即完成解析；写法上的错误在这里抛出，由外层统一翻译
  const doc = new Docxtemplater(zip, ENGINE_OPTIONS);

  const complex = findComplexPlaceholder(doc);
  if (complex !== null) {
    // 原样展示用户写的占位（含前缀）：引擎清单里只剩去掉前缀的名字，用户对不上是哪一个
    const tag = asTag(complex);
    return {
      ok: false,
      tags: [],
      code: 'complex_tag',
      params: { tag },
      reason: `暂不支持 ${tag} 这类循环/条件占位，当前版本只能把字段值作为文字填入`,
    };
  }

  const tags = collectTags(doc);
  // 引擎按键原样查找、不去空白；带空白的占位永远匹配不上，直接拒绝而不是静默填空
  const spaced = tags.find((tag) => tag !== tag.trim());
  if (spaced !== undefined) {
    // 参数带上花括号原样展示，文案里不再补空格，避免和占位自带的空格叠在一起
    const tag = `{${spaced}}`;
    return {
      ok: false,
      tags: [],
      code: 'whitespace_in_tag',
      params: { tag },
      reason: `占位 ${tag} 的花括号内首尾有空格，请删除后重新上传`,
    };
  }
  return { ok: true, tags };
}

// ---- 可疑写法提示 ----

/**
 * 找出模板里的可疑写法，给用户一句解释
 * 只提示、不拦截，不构成准入守卫；同样承诺不抛异常
 */
export function detectSyntaxHints(data: Uint8Array): SyntaxHint[] {
  let zip: PizZip;
  try {
    zip = new PizZip(data);
  } catch {
    return [];
  }
  // 读不出来的部件直接跳过：提示只是辅助，不能因为它让上传失败
  const readOrEmpty = (path: string) => {
    try {
      return zip.files[path].asText();
    } catch {
      return '';
    }
  };
  const hints: SyntaxHint[] = [];

  const parts = Object.keys(zip.files).filter((p) => /^word\/(document|header\d*|footer\d*)\.xml$/.test(p));
  const xml = parts.map(readOrEmpty).join('\n');
  // 去标签后拼接可见文本（Word 会把一个占位拆进多个 run），再还原实体
  const text = decodeXmlEntities(xml.replace(/<[^>]+>/g, ''));
  if (/<<[^<>]{1,60}>>/.test(text)) hints.push('angleBracket');
  if (/｛[^｛｝]{1,60}｝/.test(text)) hints.push('fullWidthBrace');
  if (/MERGEFIELD/i.test(xml)) hints.push('mergeField');
  if (/\$\{[^{}]{1,60}\}/.test(text)) hints.push('dollarBrace');

  const relPaths = Object.keys(zip.files).filter((p) => p.endsWith('.rels'));
  for (const p of relPaths) {
    const parsed = parseRelationships(readOrEmpty(p));
    if (parsed?.some((r) => r.Type === ALT_CHUNK_REL_TYPE)) {
      hints.push('altChunk');
      break;
    }
  }
  return hints;
}

// ---- 填充 ----

/**
 * 填充模板：每条记录 -> 一份 .docx（Uint8Array）
 * @param data 模板字节
 * @param values 占位 -> 序列化文本
 */
export function fillTemplate(data: Uint8Array, values: Record<string, string>): Uint8Array {
  // 引擎选项与解析时完全相同（见 ENGINE_OPTIONS）
  const doc = new Docxtemplater(new PizZip(data), ENGINE_OPTIONS);
  doc.render(values);
  return doc.getZip().generate({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}
