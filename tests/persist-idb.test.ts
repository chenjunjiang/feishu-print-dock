// persist.ts IndexedDB 层单测（fake-indexeddb 走真 IDB API）：存取回环 / 缺表自愈 / 占位 id 闸
// 2026-12-02 实测故障形态：库存在、版本 1、templates 表缺失——同版本号重开不触发升级回调，
// 旧代码静默失败且被吞掉，表现就是模板永远不恢复。自愈 = 发现缺表就关掉重开、升一版把表建回来
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { saveTemplate, loadTemplate, isPlaceholderId, contentHash } from '../src/persist';

const DATA = new Uint8Array([1, 2, 3, 4, 5]);

describe('saveTemplate / loadTemplate 回环', () => {
  it('存进去的模板按哈希原样读回（含名字与时间戳）', async () => {
    const hash = contentHash(DATA);
    expect(await saveTemplate(hash, '模板.docx', DATA)).toBe(true);
    const stored = await loadTemplate(hash);
    expect(stored).not.toBeNull();
    expect(stored!.name).toBe('模板.docx');
    expect(Array.from(stored!.data)).toEqual(Array.from(DATA));
    expect(stored!.savedAt).toBeGreaterThan(0);
  });

  it('读不存在的哈希返回 null（不抛错）', async () => {
    expect(await loadTemplate('nope')).toBeNull();
  });
});

describe('缺表自愈（2026-12-02 真飞书实测故障形态）', () => {
  it('自愈升版后（库已到 v2）再次读写仍正常——硬编码版本 1 的旧实现在这里 VersionError（真飞书复现过）', async () => {
    // 直接建 v2（带表），模拟「自愈已经发生过一次」的现场（persist 用完即关，这里不会有遗留连接挡道）
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('print-dock', 2);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('templates')) req.result.createObjectStore('templates');
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    const hash = contentHash(DATA);
    expect(await saveTemplate(hash, 'v2库.docx', DATA)).toBe(true);
    const stored = await loadTemplate(hash);
    expect(stored?.name).toBe('v2库.docx');
  });

  it('库降回无表形态再自愈：删库重建 v1（不建表）后 save/load 仍工作', async () => {
    // 用例间无遗留连接，删库可落定；重建真 storeless v1 现场后走完整自愈链
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase('print-dock');
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('print-dock', 1);
      req.onupgradeneeded = () => {}; // 故意不建表
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    const hash = contentHash(DATA);
    expect(await saveTemplate(hash, '自愈.docx', DATA)).toBe(true);
    const stored = await loadTemplate(hash);
    expect(stored?.name).toBe('自愈.docx');
  });
});

describe('isPlaceholderId 占位闸', () => {
  it('unknown / 空串算占位，真实 id 放行', () => {
    expect(isPlaceholderId('unknown', 'tbl1')).toBe(true);
    expect(isPlaceholderId('base1', 'unknown')).toBe(true);
    expect(isPlaceholderId('', 'tbl1')).toBe(true);
    expect(isPlaceholderId('base1', 'tbl1')).toBe(false);
  });
});
