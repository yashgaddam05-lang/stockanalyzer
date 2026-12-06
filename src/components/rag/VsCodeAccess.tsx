import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, KeyRound, Loader2 } from 'lucide-react';
import { ApiError, createRagKey, listRagKeys, revokeRagKey } from '@/lib/api';
import type { RagKey } from '@/lib/api';
import { Button } from '@/components/ui/button';

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');

/** Makes the personal key the VS Code MCP server (mcp/3xhunter-rag.mjs) uses to search the RAG. Shown once. */
export function VsCodeAccess() {
  const [keys, setKeys] = useState<RagKey[]>([]);
  const [fresh, setFresh] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    listRagKeys()
      .then((r) => setKeys(r.keys))
      .catch((e) => setError(message(e)));
  }, []);
  useEffect(load, [load]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await createRagKey('VS Code');
      setFresh(r.key);
      setCopied(false);
      load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!fresh) return;
    await navigator.clipboard.writeText(fresh);
    setCopied(true);
  };

  const active = keys.filter((k) => !k.revoked_at);

  return (
    <details className="rounded-md border p-4 text-sm">
      <summary className="flex cursor-pointer items-center gap-2 font-semibold">
        <KeyRound className="h-4 w-4" aria-hidden="true" /> VS Code access {active.length ? `(${active.length} key${active.length > 1 ? 's' : ''})` : ''}
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-neutral-600">
          Search these filings from VS Code. The repo ships an MCP server (<code>mcp/3xhunter-rag.mjs</code>) and its config (<code>.vscode/mcp.json</code>), so
          Copilot agent mode or the Claude Code extension can call <b>search_filings</b>, <b>ask_filings</b>, <b>inspect_chunk</b> and <b>stock_signals</b>.
        </p>
        <ol className="list-decimal space-y-1 pl-5 text-neutral-700">
          <li>Make a key below and copy it. It is shown once; only a fingerprint is stored.</li>
          <li>
            Open the stockanalyzer folder in VS Code, open <code>.vscode/mcp.json</code> and click <b>Start</b> above <code>3xhunter-rag</code>.
          </li>
          <li>Paste the key when VS Code asks. It keeps it in its secret storage.</li>
          <li>In chat (agent mode), ask: “Use search_filings: what dilution risks does RXRX disclose?”</li>
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" onClick={create} disabled={busy}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
            Make a VS Code key
          </Button>
          {fresh && (
            <>
              <code className="rounded bg-neutral-100 px-2 py-1 font-mono text-xs">{fresh}</code>
              <Button type="button" variant="outline" onClick={copy}>
                {copied ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </>
          )}
        </div>
        {error && <p className="rounded-md bg-red-50 p-3 text-red-800">{error}</p>}
        {keys.length > 0 && (
          <ul className="space-y-1 text-xs text-neutral-600">
            {keys.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-2">
                <span className={k.revoked_at ? 'line-through' : ''}>
                  {k.label} ····{k.key_hint} · made {new Date(k.created_at).toLocaleDateString()} · {k.last_used_at ? `last used ${new Date(k.last_used_at).toLocaleString()}` : 'never used'}
                </span>
                {!k.revoked_at && (
                  <button type="button" className="underline" onClick={() => void revokeRagKey(k.id).then(load).catch((e) => setError(message(e)))}>
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}
