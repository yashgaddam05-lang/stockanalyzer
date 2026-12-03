import { VoiceCallButton } from '@/components/assistant/VoiceCallButton';
import { lazy, Suspense } from 'react';
import type { ReactNode } from 'react';
import { Outlet } from 'react-router-dom';
import { NavBar } from '@/components/layout/NavBar';
import { AppSidebar } from '@/components/layout/AppSidebar';
import { Footer } from '@/components/layout/Footer';
import { Skeleton } from '@/components/ui/skeleton';
import { OnboardingGate } from '@/components/auth/OnboardingGate';
import { AssistantProvider } from '@/components/assistant/AssistantProvider';
import { GrowthTracker } from '@/components/growth/GrowthTracker';

// Loaded after the page so chat code never delays first paint or sign-in.
const AssistantWidget = lazy(() => import('@/components/assistant/AssistantWidget').then((m) => ({ default: m.AssistantWidget })));

export function PageFallback() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading page">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-4 w-72" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

/**
 * Signed-in app chrome. Used as a layout route (renders <Outlet/>) or with explicit children.
 * Must render inside <PreferencesProvider> (the onboarding gate reads preferences).
 */
export function AppShell({ children }: { children?: ReactNode }) {
  return (
    <AssistantProvider>
    <div className="min-h-screen flex flex-col bg-background text-foreground">
      <NavBar />
      <GrowthTracker />
      <div className="mx-auto flex w-full max-w-[1440px] flex-1">
        <aside className="hidden w-60 shrink-0 border-r border-border lg:block">
          <AppSidebar className="sticky top-24 max-h-[calc(100vh-6rem)] overflow-y-auto px-3 py-6" />
        </aside>
        <main className="min-w-0 flex-1 px-4 py-8 sm:px-8">
          <div className="mx-auto max-w-6xl">
            <OnboardingGate fallback={<PageFallback />}>
              <Suspense fallback={<PageFallback />}>{children ?? <Outlet />}</Suspense>
            </OnboardingGate>
          </div>
        </main>
      </div>
      <Footer />
      <Suspense fallback={null}>
        <AssistantWidget />
        <VoiceCallButton />
      </Suspense>
    </div>
    </AssistantProvider>
  );
}
