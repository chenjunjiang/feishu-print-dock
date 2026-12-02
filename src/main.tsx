// 入口：主题 + i18n + 存储健康横幅 + Tab（无路由，状态切换——hash 路由契约对单页适用默认）
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useTranslation } from 'react-i18next';
import { bitable } from '@lark-base-open/js-sdk';
import { useTheme } from './theme';
import { initI18n } from './i18n';
import { detectStorageHealth, StorageHealth } from './persist';
import { resolveBaseSelection } from './records';
import LabelPrint from './views/LabelPrint';
import WordMerge from './views/WordMerge';
import ReceiptPrint from './views/ReceiptPrint';

initI18n('zh');

// 打印前滚动归零：Safari 按 iframe 当前滚动位置裁剪打印内容（滚到底打印 → 只剩末行入纸）。
// Chrome 不受滚动影响，但加了无害且防回归。
window.addEventListener('beforeprint', () => window.scrollTo(0, 0));

function App() {
  const { t } = useTranslation();
  useTheme();
  const [tab, setTab] = useState<'label' | 'merge' | 'receipt'>('label');
  const [baseId, setBaseId] = useState('');
  const [tableId, setTableId] = useState('');
  const [storageHealth, setStorageHealth] = useState<StorageHealth>('ok');

  useEffect(() => {
    setStorageHealth(detectStorageHealth());
    (async () => {
      // 带重试解析宿主 id；解析不出（如独立打开调试）保持空串，视图内各功能有显式提示。
      // SDK 的 getSelection 返回可空字段，归一成非空串（空串会被 resolveBaseSelection 当作未就绪继续重试）
      const sel = await resolveBaseSelection(async () => {
        const s = await bitable.base.getSelection();
        return { baseId: s.baseId ?? '', tableId: s.tableId ?? '' };
      });
      if (sel) {
        setBaseId(sel.baseId);
        setTableId(sel.tableId);
      }
    })();
  }, []);

  const tabStyle = (active: boolean): React.CSSProperties => ({
    padding: '6px 12px',
    border: 'none',
    borderBottom: active ? '2px solid var(--pd-primary)' : '2px solid transparent',
    background: 'none',
    color: active ? 'var(--pd-primary)' : 'var(--pd-text-secondary)',
    cursor: 'pointer',
    fontWeight: active ? 600 : 400,
  });

  return (
    <div style={{ background: 'var(--pd-bg)', color: 'var(--pd-text)', minHeight: '100vh', fontSize: 13 }}>
      {storageHealth === 'degraded' && (
        <div style={{ background: 'var(--pd-warn-bg)', padding: '6px 10px', fontSize: 12 }}>
          {t('common.storageDegraded')}
        </div>
      )}
      <div style={{ display: 'flex', borderBottom: '1px solid var(--pd-border)' }}>
        <button style={tabStyle(tab === 'label')} onClick={() => setTab('label')}>
          {t('tab.label')}
        </button>
        <button style={tabStyle(tab === 'merge')} onClick={() => setTab('merge')}>
          {t('tab.merge')}
        </button>
        <button style={tabStyle(tab === 'receipt')} onClick={() => setTab('receipt')}>
          {t('tab.receipt')}
        </button>
      </div>
      {tab === 'label' ? (
        <LabelPrint baseId={baseId || 'unknown'} tableId={tableId || 'unknown'} />
      ) : tab === 'merge' ? (
        <WordMerge baseId={baseId || 'unknown'} tableId={tableId || 'unknown'} />
      ) : (
        <ReceiptPrint baseId={baseId || 'unknown'} tableId={tableId || 'unknown'} />
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
