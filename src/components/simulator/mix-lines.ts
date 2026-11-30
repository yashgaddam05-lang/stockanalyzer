import { useMemo } from 'react';
import { useStocks } from '@/components/data/StocksProvider';
import type { Weights } from '@/lib/portfolio-sim';

export interface MixLine {
  ticker: string;
  pct: number;
  dollars: number;
  price: number | null;
  shares: number | null;
}

/** Turns weights into dollar amounts and fractional shares at the last refreshed price. */
export function useMixLines(weights: Weights, amount: number): MixLine[] {
  const { getStock } = useStocks();
  return useMemo(
    () =>
      Object.entries(weights)
        .sort((a, b) => b[1] - a[1])
        .map(([ticker, pct]) => {
          const dollars = (amount * pct) / 100;
          const p = getStock(ticker)?.current_price;
          const price = typeof p === 'number' && p > 0 ? p : null;
          return { ticker, pct, dollars, price, shares: price ? Math.round((dollars / price) * 10000) / 10000 : null };
        }),
    [weights, amount, getStock]
  );
}
