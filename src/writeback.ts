// C 写回（排版产物 -> 附件字段）：覆盖确认/幂等/断点/进度/取消
// SPEC v1.3：串行流水线（并发=1），可取消；断点 recordId 集重试只补失败项；
// 决策表唯一规则（Task 0.2 实测定稿）：含非本插件附件 -> 需确认；纯本插件产物 -> 直接覆盖/按名删旧写新
// 2026-12-02：setValue 是覆盖语义，确认此前从未接入调用点。现在确认放在 writeBackBatch 内部——
// 它是全插件唯一写附件的地方（tests/writeback-confirm.test.ts 守着这一点），所以任何写回路径都绕不过确认

export interface WriteBackItem {
  recordId: string;
  /** 该记录要写入的文件。按需生成：覆盖确认通过后才会调用，用户取消时不白做渲染；返回 null 表示这条没有可写的内容 */
  files: () => Promise<{ name: string; blob: Blob }[] | null>;
}

export interface WriteBackProgress {
  done: number;
  total: number;
  currentRecordId?: string;
}

export interface WriteBackFailure {
  recordId: string;
  error: string;
}

export interface WriteBackResult {
  ok: boolean;
  succeeded: string[];
  failed: WriteBackFailure[];
  cancelled: boolean;
  /** 没有取得覆盖确认，整批未写 */
  unconfirmed?: boolean;
}

export interface AttachmentFieldLike {
  getValue(recordOrId: string): Promise<Array<{ name: string }>>;
  setValue(recordOrId: string, file: File | File[]): Promise<void>;
}

/**
 * 本插件写回的文件名形态，与 records.ts 的 safeFileName 生成的名字一一对应：
 * 标签 `${标题}-label.png`、套打结果图 `${标题}-套打-p1.png`（页码必带，见 SPEC 的命名 `${标题}-套打-p{N}.png`）
 * 只认这两种完整形态：`合同-套打.png` 这类插件从不会生成的名字不算本插件产物
 */
const PLUGIN_FILE_PATTERNS = [/-label\.png$/, /-套打-p\d+\.png$/];

/**
 * 判断是否含非本插件附件（决策表：含 -> 需用户确认）
 * 按完整后缀匹配，不用子串：用户自己的「报价单-套打.docx」「product-label.jpg」不能被当成本插件产物。
 * 已知局限：决策表规定按文件名辨认，用户自己的文件若恰好也叫 `xxx-label.png`，这里认不出来
 */
export function hasUserAttachments(existing: Array<{ name: string }>): boolean {
  return existing.some((a) => !PLUGIN_FILE_PATTERNS.some((re) => re.test(a?.name ?? '')));
}

/**
 * 写回前判定是否需要用户确认（决策表唯一规则）：
 * 任一待写记录的现有附件里含非本插件产物 -> true。
 * 读不到现有附件时同样返回 true：拿不准就多问一次，不做无确认的覆盖。
 */
export async function needsOverwriteConfirm(field: AttachmentFieldLike, recordIds: string[]): Promise<boolean> {
  for (const recordId of recordIds) {
    try {
      if (hasUserAttachments(await field.getValue(recordId))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export interface WriteBackOptions {
  /**
   * 覆盖确认：待写记录的现有附件里含非本插件文件时调用。
   * 返回 false（或调用方没有提供）-> 整批不写，返回 unconfirmed
   */
  confirmOverwrite?: () => boolean | Promise<boolean>;
  /** 进度回调 */
  onProgress?: (p: WriteBackProgress) => void;
  /** 取消信号 */
  isCancelled?: () => boolean;
  /** 已完成的 recordId 集（断点续传：跳过） */
  completedRecordIds?: Set<string>;
}

/**
 * 写回一批记录的附件（串行，断点可续）：
 * 先做覆盖确认，再逐条生成文件并写入；每条记录的 files 作为一次 setValue(File[]) 原子写入。
 *
 * 已知局限：现有附件只在整批开始前读一次、只确认一次。确认之后、写到某条记录之前，
 * 这条记录的附件被另一个人改成了用户文件，这里不会再问——SDK 没有带条件的写入，做不到原子。
 * 单人操作插件时不会遇到
 */
export async function writeBackBatch(
  field: AttachmentFieldLike,
  items: WriteBackItem[],
  opts: WriteBackOptions = {},
): Promise<WriteBackResult> {
  const succeeded: string[] = [];
  const failed: WriteBackFailure[] = [];
  // 复制一份：写入过程中会把写完的记录标为完成，不改动调用方传入的集合
  const completed = new Set(opts.completedRecordIds);
  const stopped = (): WriteBackResult => ({ ok: failed.length === 0, succeeded, failed, cancelled: true });

  // 进来时已经取消的，不再弹确认打扰用户
  if (opts.isCancelled?.()) return stopped();

  // 覆盖确认只看待写的记录：断点续传里已完成的不会再写，不需要再问
  const pending = items.filter((it) => !completed.has(it.recordId));
  if (pending.length > 0 && (await needsOverwriteConfirm(field, pending.map((it) => it.recordId)))) {
    // 只认明确的 true：确认回调返回别的一律当作没有确认
    const confirmed = (await opts.confirmOverwrite?.()) === true;
    if (!confirmed) return { ok: false, succeeded: [], failed: [], cancelled: true, unconfirmed: true };
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (opts.isCancelled?.()) return stopped();
    if (completed.has(item.recordId)) {
      succeeded.push(item.recordId); // 断点：已完成直接计成功
      continue;
    }
    opts.onProgress?.({ done: i, total: items.length, currentRecordId: item.recordId });
    try {
      const files = (await item.files()) ?? [];
      if (files.length === 0) continue; // 这条没有可写的内容
      const list = files.map((f) => new File([f.blob], f.name, { type: f.blob.type || 'image/png' }));
      await field.setValue(item.recordId, list.length === 1 ? list[0] : list);
      succeeded.push(item.recordId);
      completed.add(item.recordId);
    } catch (e) {
      failed.push({ recordId: item.recordId, error: String(e).slice(0, 150) });
    }
  }
  opts.onProgress?.({ done: items.length, total: items.length });
  return { ok: failed.length === 0, succeeded, failed, cancelled: false };
}

/** 重试失败项（断点：只补失败，已完成不重复写） */
export function retryItems(items: WriteBackItem[], result: WriteBackResult): WriteBackItem[] {
  const failedIds = new Set(result.failed.map((f) => f.recordId));
  return items.filter((it) => failedIds.has(it.recordId));
}
