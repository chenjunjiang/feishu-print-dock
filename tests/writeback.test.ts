// writeback.ts 单测：覆盖确认 / 幂等 / 断点 / 取消 / 决策表判定
import { describe, it, expect, vi } from 'vitest';
import {
  writeBackBatch,
  retryItems,
  hasUserAttachments,
  needsOverwriteConfirm,
  AttachmentFieldLike,
  WriteBackItem,
} from '../src/writeback';

/** 现有附件默认是本插件产物（不需要确认）；existing 传用户文件时才触发确认 */
function makeField(opts: { failFor?: string[]; existing?: Array<{ name: string }> } = {}): AttachmentFieldLike & {
  calls: string[][];
} {
  const calls: string[][] = [];
  const existing = opts.existing ?? [{ name: 'x-label.png' }];
  return {
    calls,
    async getValue() {
      return existing;
    },
    async setValue(recordId: string) {
      if (opts.failFor?.includes(recordId)) throw new Error('network down');
      calls.push([recordId]);
    },
  };
}

const png = (name: string) => ({ name, blob: new Blob(['x'], { type: 'image/png' }) });
const item = (id: string, name = 'x-label.png'): WriteBackItem => ({ recordId: id, files: async () => [png(name)] });
const USER_FILE = [{ name: '合同扫描件.pdf' }];
const always = () => true;

describe('writeBackBatch 流水线', () => {
  it('10 条全部成功 + 结果清单', async () => {
    const field = makeField();
    const items = Array.from({ length: 10 }, (_, i) => item(`rec${i}`));
    const r = await writeBackBatch(field, items);
    expect(r).toEqual({ ok: true, succeeded: items.map((i) => i.recordId), failed: [], cancelled: false });
    expect(field.calls).toHaveLength(10);
  });

  it('中途失败：失败项列入清单，其余继续（串行不中断）', async () => {
    const field = makeField({ failFor: ['rec2'] });
    const r = await writeBackBatch(field, [item('rec1'), item('rec2'), item('rec3')]);
    expect(r.ok).toBe(false);
    expect(r.succeeded).toEqual(['rec1', 'rec3']);
    expect(r.failed).toEqual([{ recordId: 'rec2', error: 'Error: network down' }]);
  });

  it('取消：isCancelled 触发后停止，之前写完的保留在结果里', async () => {
    const field = makeField();
    let calls = 0;
    // 第 1 次是进批次时的检查（未取消），第 2 次在第 1 条之前（未取消，写 rec1），第 3 次在第 2 条之前（取消）
    const r = await writeBackBatch(field, [item('rec1'), item('rec2'), item('rec3')], {
      isCancelled: () => ++calls > 2,
    });
    expect(r).toEqual({ ok: true, succeeded: ['rec1'], failed: [], cancelled: true });
    expect(field.calls).toEqual([['rec1']]);
  });

  it('进批次时已经取消：不弹确认、不读附件、不写', async () => {
    const field = makeField({ existing: USER_FILE });
    const getValue = vi.spyOn(field, 'getValue');
    const confirm = vi.fn(always);
    const r = await writeBackBatch(field, [item('rec1')], { isCancelled: () => true, confirmOverwrite: confirm });
    expect(r.cancelled).toBe(true);
    expect(getValue).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(field.calls).toEqual([]);
  });

  it('断点续传：completedRecordIds 中的记录跳过（不重复写），也不改动调用方传入的集合', async () => {
    const field = makeField();
    const done = new Set(['rec1', 'rec2']);
    const r = await writeBackBatch(field, [item('rec1'), item('rec2'), item('rec3')], { completedRecordIds: done });
    expect(r.succeeded).toEqual(['rec1', 'rec2', 'rec3']);
    expect(field.calls).toEqual([['rec3']]); // 只有 rec3 实际写
    expect([...done]).toEqual(['rec1', 'rec2']);
  });

  it('某条记录没有可写内容（files 返回 null 或空）时跳过，不计失败', async () => {
    const field = makeField();
    const r = await writeBackBatch(field, [item('rec1'), { recordId: 'rec2', files: async () => null }, { recordId: 'rec3', files: async () => [] }, item('rec4')]);
    expect(r).toEqual({ ok: true, succeeded: ['rec1', 'rec4'], failed: [], cancelled: false });
    expect(field.calls).toEqual([['rec1'], ['rec4']]);
  });

  it('retryItems：只返回失败项（重试无重复文件）', () => {
    const items = [item('a'), item('b'), item('c')];
    const retried = retryItems(items, { ok: false, succeeded: ['a', 'c'], failed: [{ recordId: 'b', error: 'x' }], cancelled: false });
    expect(retried.map((i) => i.recordId)).toEqual(['b']);
  });

  it('多文件一组原子写入（File[] 一次 setValue）', async () => {
    const field = makeField();
    const setValueSpy = vi.spyOn(field, 'setValue');
    await writeBackBatch(field, [
      { recordId: 'rec1', files: async () => [png('a-套打-p1.png'), png('a-套打-p2.png')] },
    ]);
    expect(setValueSpy).toHaveBeenCalledTimes(1);
    const args = setValueSpy.mock.calls[0][1];
    expect(Array.isArray(args)).toBe(true);
    expect((args as File[]).map((f) => f.name)).toEqual(['a-套打-p1.png', 'a-套打-p2.png']);
  });

  it('进度回调按序触发：每条记录之前一次，收尾一次', async () => {
    const field = makeField();
    const events: number[] = [];
    await writeBackBatch(field, [item('r1'), item('r2')], { onProgress: (p) => events.push(p.done) });
    expect(events).toEqual([0, 1, 2]);
  });
});

describe('覆盖确认（SPEC Task 0.2 决策表；确认在 writeBackBatch 内部，绕不过）', () => {
  it('现有附件含非本插件文件，且调用方没有提供确认 -> 整批不写', async () => {
    const field = makeField({ existing: USER_FILE });
    const r = await writeBackBatch(field, [item('rec1'), item('rec2')]);
    expect(r).toEqual({ ok: false, succeeded: [], failed: [], cancelled: true, unconfirmed: true });
    expect(field.calls).toEqual([]);
  });

  it('用户在确认里选了取消 -> 不写，且一次都不渲染', async () => {
    const field = makeField({ existing: USER_FILE });
    const files = vi.fn(async () => [png('x-label.png')]);
    const confirm = vi.fn(() => false);
    const r = await writeBackBatch(field, [{ recordId: 'rec1', files }], { confirmOverwrite: confirm });
    expect(r.unconfirmed).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(files).not.toHaveBeenCalled();
    expect(field.calls).toEqual([]);
  });

  it('用户确认 -> 写入', async () => {
    const field = makeField({ existing: USER_FILE });
    const confirm = vi.fn(always);
    const r = await writeBackBatch(field, [item('rec1'), item('rec2')], { confirmOverwrite: confirm });
    expect(r.ok).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1); // 整批只问一次
    expect(field.calls).toEqual([['rec1'], ['rec2']]);
  });

  it('确认回调可以是异步的', async () => {
    const field = makeField({ existing: USER_FILE });
    const r = await writeBackBatch(field, [item('rec1')], { confirmOverwrite: async () => true });
    expect(r.succeeded).toEqual(['rec1']);
  });

  it('确认回调只认明确的 true：返回别的东西、或者自己抛错，都当作没有确认，不写', async () => {
    const wrongAnswers = [() => 'yes', () => 1, () => undefined];
    for (const wrongAnswer of wrongAnswers) {
      const field = makeField({ existing: USER_FILE });
      const r = await writeBackBatch(field, [item('rec1')], { confirmOverwrite: wrongAnswer as unknown as () => boolean });
      expect(r.unconfirmed, String(wrongAnswer())).toBe(true);
      expect(field.calls).toEqual([]);
    }
    const field = makeField({ existing: USER_FILE });
    await expect(
      writeBackBatch(field, [item('rec1')], {
        confirmOverwrite: () => {
          throw new Error('dialog failed');
        },
      }),
    ).rejects.toThrow('dialog failed');
    expect(field.calls).toEqual([]);
  });

  it('现有附件全是本插件产物 -> 不问，直接写', async () => {
    const field = makeField({ existing: [{ name: 'a-label.png' }, { name: 'b-套打-p1.png' }] });
    const confirm = vi.fn(() => {
      throw new Error('不应弹确认');
    });
    const r = await writeBackBatch(field, [item('rec1')], { confirmOverwrite: confirm });
    expect(r.succeeded).toEqual(['rec1']);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('读取现有附件失败 -> 视为需要确认；没人确认就不写', async () => {
    const field: AttachmentFieldLike = {
      async getValue() {
        throw new Error('no permission');
      },
      setValue: vi.fn(async () => {}),
    };
    expect((await writeBackBatch(field, [item('rec1')])).unconfirmed).toBe(true);
    expect((await writeBackBatch(field, [item('rec1')], { confirmOverwrite: always })).succeeded).toEqual(['rec1']);
  });

  it('确认只对待写记录做：断点续传里已完成的记录不读、不问', async () => {
    const read: string[] = [];
    const field: AttachmentFieldLike = {
      async getValue(recordId: string) {
        read.push(recordId);
        return recordId === 'done1' ? USER_FILE : [{ name: 'x-label.png' }];
      },
      setValue: vi.fn(async () => {}),
    };
    const confirm = vi.fn(always);
    const r = await writeBackBatch(field, [{ recordId: 'done1', files: async () => null }, item('rec2')], {
      completedRecordIds: new Set(['done1']),
      confirmOverwrite: confirm,
    });
    expect(read).toEqual(['rec2']);
    expect(confirm).not.toHaveBeenCalled();
    expect(r.succeeded).toEqual(['done1', 'rec2']);
  });

  it('没有待写记录时不读现有附件', async () => {
    const field = makeField({ existing: USER_FILE });
    const spy = vi.spyOn(field, 'getValue');
    await writeBackBatch(field, []);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('hasUserAttachments（决策表判定）', () => {
  it('含非本插件附件 -> true（需确认）', () => {
    expect(hasUserAttachments([{ name: '身份证照片.jpg' }])).toBe(true);
    expect(hasUserAttachments([{ name: 'a-label.png' }, { name: '用户文件.pdf' }])).toBe(true);
  });

  it('纯本插件产物 -> false（直接覆盖）', () => {
    expect(hasUserAttachments([{ name: 'a-label.png' }, { name: 'b-套打-p1.png' }, { name: '张三-套打-p3.png' }])).toBe(false);
    expect(hasUserAttachments([])).toBe(false);
  });

  it('文件名里碰巧带有相同字样、但不是本插件产物形态的，算用户文件（只认两种完整形态）', () => {
    // 插件的产物只有 `${标题}-label.png` 和 `${标题}-套打-p{N}.png`；不带页码的「-套打.png」插件从不会生成
    for (const name of [
      '报价单-套打.docx',
      '发票-套打模板.pdf',
      'product-label.jpg',
      'photo-wm.png',
      'x-label.png.bak',
      'label.png',
      '套打.png',
      '张三-套打.png',
      '合同-套打.png',
    ]) {
      expect(hasUserAttachments([{ name }]), name).toBe(true);
    }
  });

  it('已知局限（决策表规定按文件名辨认）：用户自己的文件恰好也叫 xxx-label.png 时认不出来', () => {
    expect(hasUserAttachments([{ name: 'shipping-label.png' }])).toBe(false);
  });

  it('附件缺 name 字段不抛错，按用户文件处理', () => {
    expect(hasUserAttachments([{}] as Array<{ name: string }>)).toBe(true);
    expect(hasUserAttachments([{ name: '' }])).toBe(true);
  });
});

describe('needsOverwriteConfirm（写回前确认判定）', () => {
  /** 按记录返回指定现有附件；值为 Error 表示读取抛错 */
  function fieldWith(existing: Record<string, Array<{ name: string }> | Error>) {
    const read: string[] = [];
    const field: AttachmentFieldLike = {
      async getValue(recordId: string) {
        read.push(recordId);
        const v = existing[recordId];
        if (v instanceof Error) throw v;
        return v ?? [];
      },
      async setValue() {
        /* 本组测试不写入 */
      },
    };
    return { field, read };
  }

  it('所有记录都是本插件产物或没有附件 -> 不需要确认', async () => {
    const { field } = fieldWith({ a: [], b: [{ name: 'x-套打-p1.png' }], c: [{ name: 'y-label.png' }] });
    expect(await needsOverwriteConfirm(field, ['a', 'b', 'c'])).toBe(false);
  });

  it('任一记录含非本插件附件 -> 需要确认', async () => {
    const { field } = fieldWith({ a: [], b: [{ name: 'x-套打-p1.png' }], c: [{ name: '合同扫描件.pdf' }] });
    expect(await needsOverwriteConfirm(field, ['a', 'b', 'c'])).toBe(true);
  });

  it('插件产物和用户文件混在一条记录里 -> 需要确认', async () => {
    const { field } = fieldWith({ a: [{ name: 'x-套打-p1.png' }, { name: '客户照片.jpg' }] });
    expect(await needsOverwriteConfirm(field, ['a'])).toBe(true);
  });

  it('读取现有附件失败 -> 同样需要确认（拿不准就多问一次，不做无确认的覆盖）', async () => {
    const { field } = fieldWith({ a: new Error('network down') });
    expect(await needsOverwriteConfirm(field, ['a'])).toBe(true);
  });

  it('没有待写记录 -> 不需要确认，也不读取', async () => {
    const { field, read } = fieldWith({ a: [{ name: '用户文件.pdf' }] });
    expect(await needsOverwriteConfirm(field, [])).toBe(false);
    expect(read).toEqual([]);
  });

  it('遇到第一条含用户附件的记录即返回，不再读后面的记录', async () => {
    const { field, read } = fieldWith({ a: [], b: [{ name: '用户文件.pdf' }], c: [{ name: '用户文件2.pdf' }] });
    expect(await needsOverwriteConfirm(field, ['a', 'b', 'c'])).toBe(true);
    expect(read).toEqual(['a', 'b']);
  });
});

// expectedName 判定（2026-12-02 盲区收窄）：提供「本条将写入的文件名」后按完全一致判定，
// 比文件名模式匹配盲区小——旧产物名（改标题前的）、用户碰巧同后缀的文件都会触发确认
describe('expectedName 覆盖判定', () => {
  const expected = '订单A-套打-p1.png';

  it('现有附件全部等于本条将写入的文件名 -> 不需要确认（幂等重写）', () => {
    expect(hasUserAttachments([{ name: expected }], expected)).toBe(false);
    expect(hasUserAttachments([], expected)).toBe(false);
  });

  it('混着别的名字 -> 需要确认', () => {
    expect(hasUserAttachments([{ name: expected }, { name: '照片.jpg' }], expected)).toBe(true);
    expect(hasUserAttachments([{ name: '合同扫描件.pdf' }], expected)).toBe(true);
  });

  it('旧产物名（模式匹配会放过）在 expectedName 下也触发确认', () => {
    // 旧模式只看后缀，会放过改标题之前的旧产物；expectedName 只认与本次写入完全相同的名字
    expect(hasUserAttachments([{ name: '旧标题-套打-p1.png' }], expected)).toBe(true);
    // 对照：不提供 expectedName 时旧行为还在（守卫回归）
    expect(hasUserAttachments([{ name: '旧标题-套打-p1.png' }])).toBe(false);
  });

  it('名字恰好相同的用户文件仍是残余盲区（已知局限，SPEC 决策表登记）', () => {
    expect(hasUserAttachments([{ name: expected }], expected)).toBe(false);
  });

  it('needsOverwriteConfirm 按 recordId 对应的 expectedName 判定', async () => {
    const field = {
      async getValue(rid: string) {
        return rid === 'rec1' ? [{ name: 'new-label.png' }] : [{ name: '用户文件.pdf' }];
      },
      async setValue() {},
    } as unknown as AttachmentFieldLike;
    const names = new Map([
      ['rec1', 'new-label.png'],
      ['rec2', 'other.png'],
    ]);
    expect(await needsOverwriteConfirm(field, ['rec1'], names)).toBe(false);
    expect(await needsOverwriteConfirm(field, ['rec2'], names)).toBe(true);
  });

  it('writeBackBatch：expectedName 判定通过时不弹确认直接覆盖', async () => {
    const field = makeField({ existing: [{ name: expected }] });
    const confirm = vi.fn(() => true);
    const r = await writeBackBatch(
      field,
      [{ recordId: 'rec1', expectedName: expected, files: async () => [png(expected)] }],
      { confirmOverwrite: confirm },
    );
    expect(r.ok).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(field.calls).toHaveLength(1);
  });
});
