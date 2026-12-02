import { Link } from 'react-router-dom';
import { Separator } from '@/components/ui/separator';
import { CONTACT_LIST } from '@/lib/contact';

export function Footer() {
  return (
    <footer className="w-full mx-auto max-w-6xl px-4 sm:px-8 pt-8 pb-16">
      <Separator className="mb-6" />
      <div className="flex flex-col sm:flex-row items-start justify-between gap-4">
        <div className="space-y-2 max-w-2xl">
          <p className="text-[12px] font-medium text-neutral-700">Educational research tool. Not investment advice. Scores are model outputs and may be wrong.</p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            Market data: Yahoo Finance (unofficial endpoints), refreshed on demand. Rows marked Seed are approximate
            placeholders.
          </p>
          <nav className="flex flex-wrap gap-x-4 gap-y-1" aria-label="Legal">
            <Link to="/legal/disclaimer" className="text-[11px] text-neutral-700 underline underline-offset-2 hover:text-neutral-900">
              Read the full disclaimer
            </Link>
            <Link to="/legal/terms" className="text-[11px] text-neutral-700 underline underline-offset-2 hover:text-neutral-900">
              Terms
            </Link>
            <Link to="/legal/privacy" className="text-[11px] text-neutral-700 underline underline-offset-2 hover:text-neutral-900">
              Privacy
            </Link>
          </nav>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground" aria-label="Contact">
            <span className="font-medium text-neutral-700">Contact</span>
            {CONTACT_LIST.map((c) => (
              <span key={c.email}>
                {c.label}:{' '}
                <a href={`mailto:${c.email}`} className="text-neutral-700 underline underline-offset-2 hover:text-neutral-900">
                  {c.email}
                </a>
              </span>
            ))}
          </div>
        </div>
        <span className="text-[11px] text-muted-foreground/60 font-medium">3x Hunter</span>
      </div>
    </footer>
  );
}
