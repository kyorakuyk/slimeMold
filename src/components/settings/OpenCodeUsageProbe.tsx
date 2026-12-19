import { useEffect, useState } from 'react';
import { useT } from '../../i18n/useT';
import type { ApiVault } from '../../types/agent';

const BASE = 'https://opencode.ai/inference/go/openai/v1';
export const supportsGoUsage = (vault: Pick<ApiVault, 'id' | 'baseUrl' | 'protocol'>) =>
  /^vault-[A-Za-z0-9-]{1,90}$/.test(vault.id) && vault.protocol === 'openai' && (vault.baseUrl === BASE || vault.baseUrl === BASE + '/');
type Reading = {
  status: 'ok';
  source: 'opencode-go-official-usage';
  observedAtMs: number;
  validUntilMs: number;
  windows: { window: 'rolling' | 'weekly' | 'monthly'; status: 'ok' | 'rate-limited';
    usedPercent: number; remainingPercent: number; resetsAtMs: number }[];
};
type ProbeResult = Reading | { status: 'rate-limited'; retryAfterSeconds?: number | null } | {
  status: 'ineligible' | 'busy' | 'cooldown' | 'canceled' | 'binding-changed' | 'missing-key' |
    'unauthorized' | 'unentitled' | 'forbidden' | 'redirect-blocked' | 'invalid-reading' | 'unavailable';
};

export function OpenCodeUsageProbe({ vaultId }: { vaultId: string }) {
  const t = useT('opencodeUsage');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProbeResult>();
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (result?.status !== 'ok') return;
    const remaining = result.validUntilMs - Date.now();
    if (remaining <= 0) { setExpired(true); return; }
    const timer = window.setTimeout(() => setExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [result]);
  async function probe() {
    setBusy(true);
    setResult(undefined);
    setExpired(false);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      // Only ID crosses IPC. Native host authenticates the card and requests explicit confirmation.
      setResult(await invoke<ProbeResult>('probe_opencode_go_usage', { vaultId }));
    } catch {
      setResult({ status: 'unavailable' });
    } finally {
      setBusy(false);
    }
  }
  return <div className="mt-1 text-[11px]">
    <button type="button" className="text-ink-faint hover:text-accent" onClick={() => void probe()} disabled={busy}>
      {t(busy ? 'busyLocal' : 'probe')}
    </button>
    {result && <div role="status">
      {result.status === 'ok' ? (expired ? <p>{t('stale')}</p> : <>
        <p>{t('notice')}</p>
        <p>{t('observed', { time: new Date(result.observedAtMs).toLocaleString() })}</p>
        <ul>{result.windows.map(m => <li key={m.window}>
          {t(m.window)} · {t('remaining', { value: m.remainingPercent })} · {t('reset', { time: new Date(m.resetsAtMs).toLocaleString() })}
          {m.status === 'rate-limited' && <> · {t('windowLimited')}</>}
        </li>)}</ul>
      </>) : <p>{t(result.status)}
        {result.status === 'rate-limited' && result.retryAfterSeconds != null &&
          <> {t('retryAfter', { seconds: result.retryAfterSeconds })}</>}
      </p>}
    </div>}
  </div>;
}
