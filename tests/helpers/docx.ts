// 测试辅助：现场构造最小 docx（PizZip），供解析引擎单测与 Word 套打组件测试共用
import PizZip from 'pizzip';

export const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
export const DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
/** 正文部件的 ContentType：.docx 用前者；.dotx 模板、.docm 启用宏的文档用后者（引擎照样填充，清单必须照样列出） */
export const MAIN_DOCX_CT = `${CT}.document.main+xml`;
export const MAIN_DOTX_CT = `${CT}.template.main+xml`;
export const MAIN_DOCM_CT = 'application/vnd.ms-word.document.macroEnabled.main+xml';

export interface DocxParts {
  documentXml: string;
  /** word/header1.xml 的内容；同时在 Content_Types、rels、sectPr 三处挂接 */
  headerXml?: string;
  /** word/footer1.xml 的内容；同上 */
  footerXml?: string;
  /** word/footnotes.xml 里的 <w:footnote> 节点；Content_Types 与关系自动挂接 */
  footnotesXml?: string;
  /** word/comments.xml 里的 <w:comment> 节点；同上 */
  commentsXml?: string;
  /** docProps/core.xml（文档属性）整份内容；根关系与 Content_Types 自动挂接 */
  coreXml?: string;
  /** docProps/app.xml（扩展属性）整份内容；同上 */
  appXml?: string;
  /** 覆写正文部件的 ContentType（默认 .docx） */
  mainContentType?: string;
  /** 覆写 word/_rels/document.xml.rels */
  relsXml?: string;
  /** 额外部件（如 word/_rels/header1.xml.rels） */
  extraFiles?: Record<string, string>;
}

const OVERRIDE = (part: string, contentType: string) => `<Override PartName="/${part}" ContentType="${contentType}"/>`;

/** 现场构造最小 docx（PizZip）：正文 + 可选页眉/页脚/脚注/批注/文档属性 */
export function makeDocx(parts: DocxParts): Uint8Array {
  const hasHeader = !!parts.headerXml;
  const hasFooter = !!parts.footerXml;
  const hasFootnotes = !!parts.footnotesXml;
  const hasComments = !!parts.commentsXml;
  const zip = new PizZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
${OVERRIDE('word/document.xml', parts.mainContentType ?? MAIN_DOCX_CT)}
${hasHeader ? OVERRIDE('word/header1.xml', `${CT}.header+xml`) : ''}
${hasFooter ? OVERRIDE('word/footer1.xml', `${CT}.footer+xml`) : ''}
${hasFootnotes ? OVERRIDE('word/footnotes.xml', `${CT}.footnotes+xml`) : ''}
${hasComments ? OVERRIDE('word/comments.xml', `${CT}.comments+xml`) : ''}
${parts.coreXml ? OVERRIDE('docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml') : ''}
${parts.appXml ? OVERRIDE('docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml') : ''}
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${DOC}/officeDocument" Target="word/document.xml"/>${
      parts.coreXml
        ? '<Relationship Id="rIdCore" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
        : ''
    }${parts.appXml ? `<Relationship Id="rIdApp" Type="${DOC}/extended-properties" Target="docProps/app.xml"/>` : ''}</Relationships>`,
  );
  const sect =
    hasHeader || hasFooter
      ? `<w:sectPr>${hasHeader ? '<w:headerReference w:type="default" r:id="rIdH"/>' : ''}${
          hasFooter ? '<w:footerReference w:type="default" r:id="rIdF"/>' : ''
        }</w:sectPr>`
      : '';
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${DOC}"><w:body>${parts.documentXml}${sect}</w:body></w:document>`,
  );
  if (parts.footnotesXml) {
    zip.file('word/footnotes.xml', `<?xml version="1.0" encoding="UTF-8"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1">${parts.footnotesXml}</w:footnote></w:footnotes>`);
  }
  if (parts.commentsXml) {
    zip.file('word/comments.xml', `<?xml version="1.0" encoding="UTF-8"?><w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="1" w:author="a">${parts.commentsXml}</w:comment></w:comments>`);
  }
  if (parts.coreXml) zip.file('docProps/core.xml', parts.coreXml);
  if (parts.appXml) zip.file('docProps/app.xml', parts.appXml);
  zip.file(
    'word/_rels/document.xml.rels',
    parts.relsXml ??
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PKG}">${hasHeader ? `<Relationship Id="rIdH" Type="${DOC}/header" Target="header1.xml"/>` : ''}${
        hasFooter ? `<Relationship Id="rIdF" Type="${DOC}/footer" Target="footer1.xml"/>` : ''
      }${hasFootnotes ? `<Relationship Id="rIdN" Type="${DOC}/footnotes" Target="footnotes.xml"/>` : ''}${
        hasComments ? `<Relationship Id="rIdC" Type="${DOC}/comments" Target="comments.xml"/>` : ''
      }</Relationships>`,
  );
  if (hasHeader) {
    zip.file(
      'word/header1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${parts.headerXml}</w:hdr>`,
    );
  }
  if (hasFooter) {
    zip.file(
      'word/footer1.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${parts.footerXml}</w:ftr>`,
    );
  }
  for (const [path, content] of Object.entries(parts.extraFiles ?? {})) zip.file(path, content);
  return zip.generate({ type: 'uint8array', compression: 'DEFLATE' });
}

/** 属性值一律转义：真实 docx 的 .rels 是合法 XML，属性里的 < > & 都是实体 */
export const xmlAttr = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 一条 OOXML 关系 */
export const rel = (attrs: Record<string, string>) =>
  `<Relationship ${Object.entries(attrs)
    .map(([k, v]) => `${k}="${xmlAttr(v)}"`)
    .join(' ')}/>`;

/** 整个 .rels 部件 */
export const relsOf = (rels: string[]) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}">${rels.join('')}</Relationships>`;

/** 一条外部超链接关系（Word 原生超链接在 .rels 里的形态） */
export const hyperlink = (target: string, id = 'rId9') =>
  rel({ Id: id, Type: `${DOC}/hyperlink`, Target: target, TargetMode: 'External' });

/** 跨 run 拆分的占位（Word 真实行为：{姓名} 拆成多个 <w:t>） */
export const RUN_SPLIT_XML = `<w:p><w:r><w:t>{姓</w:t></w:r><w:r><w:t>名}</w:t></w:r></w:p>`;

/** 一个段落一个 run（text 会原样进入 XML，需要写 < 时请用实体） */
export const PARA = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** 部件可见文本（去标签、还原实体、去首尾空白） */
export const partText = (docx: Uint8Array, path = 'word/document.xml') =>
  new PizZip(docx)
    .files[path].asText()
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();

/** 文档属性 core.xml，标题栏写的是传入内容（Word「文档属性 → 标题」） */
export const coreXmlWithTitle = (title: string) =>
  `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title></cp:coreProperties>`;

/** 扩展属性 app.xml，公司栏写的是传入内容 */
export const appXmlWithCompany = (company: string) =>
  `<?xml version="1.0"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Company>${company}</Company></Properties>`;

/**
 * 弄坏 zip 里某个条目的压缩数据（把 deflate 流的第一个字节改成「非法块类型」），其余字节原样保留。
 * 模拟「下载或磁盘出错导致一个部件损坏」：压缩包目录完好，所以能打开、能列出文件，但读这个条目会失败
 */
export function damageEntry(bytes: Uint8Array, entryName: string): Uint8Array {
  const out = new Uint8Array(bytes);
  const name = new TextEncoder().encode(entryName);
  for (let i = 0; i + 30 + name.length <= out.length; i++) {
    // 本地文件头签名 PK\x03\x04
    if (out[i] !== 0x50 || out[i + 1] !== 0x4b || out[i + 2] !== 0x03 || out[i + 3] !== 0x04) continue;
    const nameLen = out[i + 26] | (out[i + 27] << 8);
    const extraLen = out[i + 28] | (out[i + 29] << 8);
    if (nameLen !== name.length) continue;
    if (name.some((b, k) => b !== out[i + 30 + k])) continue;
    out[i + 30 + nameLen + extraLen] = 0x07;
    return out;
  }
  throw new Error(`zip 里找不到条目: ${entryName}`);
}
