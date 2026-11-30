import { Link } from 'react-router-dom';
import { ArrowRight, Award, Dices, Flame, Share2, Trophy, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ComplianceNote } from '@/components/marketing/ComplianceNote';
import { useDocumentTitle } from '@/components/marketing/useDocumentTitle';
import { track } from '@/lib/analytics';

// Illustration only: weekly deposits compounding at a steady 8% a year (no volatility).
function futureValue(weekly: number, years: number, rate = 0.08) {
  const annual = weekly * 52;
  return annual * (((1 + rate) ** years - 1) / rate) * (1 + rate);
}
const usd = (v: number) => `$${Math.round(v).toLocaleString()}`;

const STEPS = [
  {
    icon: Dices,
    title: 'See what small money becomes',
    body: 'Put in $10 or $25 a week and the Portfolio Simulator shows the bad case, the typical case and the great case across 45,000 simulated futures.',
  },
  {
    icon: Trophy,
    title: 'Compete with your friends',
    body: 'Start a Campus League for your dorm, club or class. Everyone picks stocks with $10,000 of virtual money and the leaderboard updates with real prices.',
  },
  {
    icon: Flame,
    title: 'Build the habit',
    body: 'Streaks, levels and badges track everything you do, so a few minutes a day turns into real knowledge before real money.',
  },
];

const PERKS = [
  { icon: Award, title: 'Badges and levels', body: 'From your first simulation to a podium finish in your league.' },
  { icon: Share2, title: 'Story-ready cards', body: 'One tap turns your league rank or simulation into an image for TikTok, Instagram or Snapchat.' },
  { icon: Users, title: 'Invite your squad', body: 'Your invite link is on every card. Friends who join count toward your Recruiter and Squad badges.' },
];

export default function StudentsPage() {
  useDocumentTitle('3x Hunter for students · Start investing with $0');
  const cta = (where: string) => () => track('students_cta', { where });

  return (
    <div className="mx-auto max-w-6xl space-y-20 px-4 py-12 sm:px-8 sm:py-16">
      <section className="grid items-center gap-10 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <p className="text-[12px] font-semibold uppercase tracking-[0.2em] text-neutral-500">For students · free to start</p>
          <h1 className="text-4xl font-semibold tracking-tight text-neutral-900 sm:text-5xl" style={{ lineHeight: 1.1 }}>
            Start investing at 19.
            <br />
            With $0.
          </h1>
          <p className="max-w-xl text-[17px] leading-relaxed text-neutral-600">
            Learn how the market really works with virtual money, compete against your friends, and see exactly what $25 a week could turn into before you put in a single real dollar.
          </p>
          <div className="flex flex-wrap gap-3">
            <Button asChild size="lg" onClick={cta('hero_signup')}>
              <Link to="/signup?next=/app/leagues">
                Start free <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
              </Link>
            </Button>
            <Button asChild size="lg" variant="outline" onClick={cta('hero_login')}>
              <Link to="/login?next=/app/leagues">I have an account</Link>
            </Button>
          </div>
          <p className="text-[13px] text-neutral-500">18+ only. No card needed. Virtual money; nothing is bought for you.</p>
        </div>

        <Card className="space-y-5 p-6 sm:p-8">
          <p className="text-[12px] font-semibold uppercase tracking-wider text-neutral-500">$25 a week, starting at 19</p>
          <ul className="space-y-4">
            {[
              [25, 6],
              [30, 11],
              [40, 21],
            ].map(([age, years]) => {
              const put = 25 * 52 * years;
              const fv = futureValue(25, years);
              return (
                <li key={age} className="flex items-baseline justify-between gap-4 border-b border-border pb-3 last:border-0">
                  <span className="text-[14px] text-neutral-600">At {age}</span>
                  <span className="text-right">
                    <span className="block text-2xl font-semibold tabular-nums text-neutral-900">{usd(fv)}</span>
                    <span className="text-[12px] text-neutral-500">from {usd(put)} put in</span>
                  </span>
                </li>
              );
            })}
          </ul>
          <p className="text-[12px] text-neutral-500">
            Illustration: steady 8% a year, which real markets never deliver smoothly. The simulator inside shows the full range, including the years it goes down.
          </p>
        </Card>
      </section>

      <section className="space-y-8">
        <h2 className="text-2xl font-semibold tracking-tight text-neutral-900 sm:text-3xl">How it works</h2>
        <div className="grid gap-4 md:grid-cols-3">
          {STEPS.map((s, i) => (
            <Card key={s.title} className="space-y-3 p-6">
              <div className="flex items-center gap-3">
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-neutral-900 text-[13px] font-semibold text-white">{i + 1}</span>
                <s.icon className="h-5 w-5 text-neutral-700" aria-hidden="true" />
              </div>
              <h3 className="text-[17px] font-semibold text-neutral-900">{s.title}</h3>
              <p className="text-[14px] leading-relaxed text-neutral-600">{s.body}</p>
            </Card>
          ))}
        </div>
      </section>

      <section className="grid gap-8 rounded-3xl bg-neutral-900 p-8 text-white sm:p-12 lg:grid-cols-[1fr_1.2fr]">
        <div className="space-y-4">
          <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">Run your campus league</h2>
          <p className="text-[15px] leading-relaxed text-neutral-300">
            Create a league in a minute, drop the link in your group chat, and settle who actually knows the market. Weekly bragging rights, no real money on the line.
          </p>
          <Button asChild size="lg" variant="secondary" onClick={cta('league')}>
            <Link to="/signup?next=/app/leagues">Start a league</Link>
          </Button>
        </div>
        <div className="space-y-3">
          {PERKS.map((p) => (
            <div key={p.title} className="flex gap-4 rounded-2xl bg-white/5 p-4">
              <p.icon className="mt-0.5 h-5 w-5 shrink-0 text-neutral-300" aria-hidden="true" />
              <div>
                <p className="text-[15px] font-semibold">{p.title}</p>
                <p className="text-[14px] text-neutral-400">{p.body}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-4 text-center">
        <h2 className="text-2xl font-semibold tracking-tight text-neutral-900 sm:text-3xl">Your friends are already picking stocks.</h2>
        <p className="mx-auto max-w-xl text-[15px] text-neutral-600">Join free, take the simulator for a spin, and challenge them.</p>
        <Button asChild size="lg" onClick={cta('footer_signup')}>
          <Link to="/signup?next=/app/leagues">
            Start free <ArrowRight className="ml-2 h-4 w-4" aria-hidden="true" />
          </Link>
        </Button>
      </section>

      <ComplianceNote />
    </div>
  );
}
