import { useEffect } from 'react';
import { Layers } from 'lucide-react';
import { ProGate } from '@/components/billing/ProGate';
import { TreePicks } from '@/components/rag/TreePicks';

/** Pro: describe a goal, get sized picks backed by SEC filing excerpts (hierarchical RAG). */
export default function PicksPage() {
  useEffect(() => {
    const previous = document.title;
    document.title = 'Portfolio picks · 3x Hunter';
    return () => {
      document.title = previous;
    };
  }, []);

  return (
    <div className="space-y-6">
      <div className="space-y-2 pt-2">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-neutral-900 sm:text-3xl">
          <Layers className="h-6 w-6" aria-hidden="true" /> Portfolio picks
        </h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Say what you want the money to do. We read a profile of every stock we cover, then the filing sections and excerpts
          behind the best fits, and suggest positions with weights. Every claim links to the SEC filing it came from. Choose
          one of your portfolios and we skip what you already hold and avoid piling into the same sectors. Each run uses 4 AI
          credits. Educational research, not investment advice.
        </p>
      </div>
      <ProGate feature="Portfolio picks">
        <TreePicks />
      </ProGate>
    </div>
  );
}
