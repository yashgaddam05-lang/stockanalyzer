import { useEffect } from 'react';
import { useAuth } from '@/components/auth/AuthProvider';
import { claimReferral, logActivity } from '@/lib/api';
import { REF_KEY } from '@/components/growth/referral';

/**
 * Mounted once in the signed-in app: records one visit per day (drives streaks) and, for a new
 * account that arrived through an invite link, credits the friend who sent it.
 */
export function GrowthTracker() {
  const { user } = useAuth();
  useEffect(() => {
    if (!user) return;
    const today = new Date().toISOString().slice(0, 10);
    const key = `tx_visit_${user.id}`;
    try {
      if (localStorage.getItem(key) !== today) {
        logActivity('visit');
        localStorage.setItem(key, today);
      }
    } catch {
      logActivity('visit');
    }
    let code: string | null = null;
    try {
      code = localStorage.getItem(REF_KEY);
    } catch {
      code = null;
    }
    if (code) {
      claimReferral(code)
        .catch(() => undefined)
        .finally(() => {
          try {
            localStorage.removeItem(REF_KEY);
          } catch {
            /* ignore */
          }
        });
    }
  }, [user]);
  return null;
}
