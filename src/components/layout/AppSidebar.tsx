import { NavLink } from 'react-router-dom';
import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  BarChart3,
  Layers,
  Bell,
  Bot,
  Brain,
  CalendarDays,
  CreditCard,
  Flag,
  FlaskConical,
  Gauge,
  History,
  LayoutDashboard,
  LineChart,
  Newspaper,
  PieChart,
  ShieldCheck,
  Sparkles,
  Star,
  Trophy,
  UserCog,
  Wallet,
} from 'lucide-react';
import { usePlan } from '@/components/billing/usePlan';
import { cn } from '@/lib/utils';

type Item = { to: string; label: string; icon: LucideIcon; end?: boolean };
type Section = { title: string; items: Item[]; employeesOnly?: boolean };

/** Every page inside the signed-in dashboard, grouped. The public site has its own nav and never appears here. */
const APP_SECTIONS: Section[] = [
  {
    title: 'Overview',
    items: [
      { to: '/app', label: 'Dashboard', icon: LayoutDashboard, end: true },
      { to: '/app/news', label: 'News', icon: Newspaper },
      { to: '/app/market', label: 'Market regime', icon: Gauge },
    ],
  },
  {
    title: 'Research',
    items: [
      { to: '/app/explore', label: 'Explore', icon: BarChart3 },
      { to: '/app/picks', label: 'Portfolio picks', icon: Layers },
      { to: '/app/catalysts', label: 'Catalysts', icon: CalendarDays },
      { to: '/app/backtest', label: 'Backtest', icon: FlaskConical },
      { to: '/app/track-record', label: 'Track record', icon: History },
      { to: '/app/data-health', label: 'Data health', icon: Activity },
    ],
  },
  {
    title: 'Your money',
    items: [
      { to: '/app/watchlists', label: 'Watchlists', icon: Star },
      { to: '/app/portfolios', label: 'Portfolios', icon: PieChart },
      { to: '/app/paper', label: 'Paper accounts', icon: Wallet },
      { to: '/app/leagues', label: 'Campus Leagues', icon: Trophy },
      { to: '/app/bots', label: '3x Bots', icon: Bot },
      { to: '/app/alerts', label: 'Alerts', icon: Bell },
    ],
  },
  {
    title: 'Plan',
    items: [
      { to: '/app/progress', label: 'My progress', icon: Sparkles },
      { to: '/app/goal', label: '3x Goal Planner', icon: Flag },
      { to: '/app/simulator', label: 'Portfolio Simulator', icon: LineChart },
      { to: '/app/temperament', label: 'Investor temperament', icon: Brain },
    ],
  },
  {
    title: 'Account',
    items: [
      { to: '/app/account', label: 'Account settings', icon: UserCog },
      { to: '/app/billing', label: 'Plan & billing', icon: CreditCard },
    ],
  },
  {
    title: 'Employees',
    employeesOnly: true,
    items: [{ to: '/app/admin', label: 'Admin', icon: ShieldCheck }],
  },
];

/** Left-hand dashboard navigation. Employees (app_admins in the database) also see the Employees section. */
export function AppSidebar({ className, onNavigate }: { className?: string; onNavigate?: () => void }) {
  const { plan } = usePlan();
  const sections = APP_SECTIONS.filter((s) => !s.employeesOnly || plan?.isAdmin);
  return (
    <nav aria-label="Dashboard" className={cn('space-y-6 text-[13px]', className)}>
      {sections.map((s) => (
        <div key={s.title}>
          <p className={cn('mb-1.5 px-3 text-[10px] font-semibold uppercase tracking-[0.18em]', s.employeesOnly ? 'text-[hsl(var(--bronze))]' : 'text-neutral-500')}>
            {s.title}
          </p>
          <ul className="space-y-0.5">
            {s.items.map((item) => (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  end={item.end}
                  onClick={onNavigate}
                  className={({ isActive }) =>
                    cn(
                      'flex items-center gap-2.5 rounded-md px-3 py-1.5 font-medium transition-colors',
                      isActive ? 'bg-[hsl(var(--ink))] text-white' : 'text-neutral-700 hover:bg-neutral-100 hover:text-neutral-900',
                    )
                  }
                >
                  <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {item.label}
                </NavLink>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
}
