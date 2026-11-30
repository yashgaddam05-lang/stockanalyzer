import { evaluate, optimize } from '@/lib/portfolio-sim';
import type { SimMode, Weights } from '@/lib/portfolio-sim';

export type SimRequest =
  | { id: number; type: 'evaluate'; weights: Weights; years: number; amount: number; weekly: number }
  | { id: number; type: 'optimize'; maxStocks: number; floor: number; years: number; mode: SimMode; starts: Weights[]; allowed?: string[]; amount: number; weekly: number };

const both = (weights: Weights, years: number, amount: number, weekly: number) => ({
  optimistic: evaluate(weights, years, 'optimistic', amount, weekly * 52),
  stress: evaluate(weights, years, 'stress', amount, weekly * 52),
});

const ctx = self as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<SimRequest>) => void) | null };

ctx.onmessage = (e) => {
  const req = e.data;
  try {
    if (req.type === 'evaluate') {
      ctx.postMessage({ id: req.id, type: 'result', weights: req.weights, ...both(req.weights, req.years, req.amount, req.weekly) });
      return;
    }
    const weights = optimize({
      maxStocks: req.maxStocks,
      floor: req.floor,
      years: req.years,
      mode: req.mode,
      starts: req.starts,
      allowed: req.allowed,
      onProgress: (done, total) => ctx.postMessage({ id: req.id, type: 'progress', done, total }),
    });
    if (!weights) {
      ctx.postMessage({ id: req.id, type: 'nofit' });
      return;
    }
    ctx.postMessage({ id: req.id, type: 'result', weights, ...both(weights, req.years, req.amount, req.weekly) });
  } catch (err) {
    ctx.postMessage({ id: req.id, type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
