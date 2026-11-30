export const REF_KEY = 'tx_ref';

/** Remembers ?ref=CODE from any landing URL so it survives sign-up. */
export function captureReferral(): void {
  try {
    const code = new URLSearchParams(window.location.search).get('ref');
    if (code && /^[A-Za-z0-9]{6,10}$/.test(code)) localStorage.setItem(REF_KEY, code.toUpperCase());
  } catch {
    /* storage blocked: invites just won't be credited */
  }
}

export function inviteUrl(code: string, path = '/students'): string {
  return `${window.location.origin}${path}?ref=${encodeURIComponent(code)}`;
}
