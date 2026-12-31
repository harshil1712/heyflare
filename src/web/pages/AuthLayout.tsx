import type { ReactNode } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import { useMe } from "../api";

/** Wordmark top-left, a 360px form centered, no card — no auth redirect of its own. */
export function AuthFrame({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <div className="min-h-screen bg-kumo-canvas flex flex-col">
      <div className="shrink-0 pt-safe min-h-6" />
      <div className="flex-1 flex items-start sm:items-center justify-center px-5 pb-16">
        <div className="w-full max-w-[360px] pt-6 sm:pt-0">
          <div className="flex items-center gap-2 mb-6 text-sm font-semibold">
            <span className="size-5 rounded-[5px] bg-kumo-contrast text-kumo-base inline-flex items-center justify-center text-xs">h</span>
            heyflare
          </div>
          <h1 className="text-2xl leading-7 font-semibold">{title}</h1>
          {subtitle && <p className="text-sm text-kumo-subtle mt-1.5">{subtitle}</p>}
          <div className="mt-7">{children}</div>
        </div>
      </div>
    </div>
  );
}

/** Plain auth page: AuthFrame plus "already signed in → next (or home)". */
export function AuthLayout({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  const me = useMe();
  const [sp] = useSearchParams();
  if (me.data?.user) {
    const next = sp.get("next") || "/";
    // /authorize is a Worker route, so the consent page needs a real navigation.
    if (next.startsWith("/authorize")) {
      location.assign(next);
      return null;
    }
    return <Navigate to={next} replace />;
  }
  return <AuthFrame title={title} subtitle={subtitle}>{children}</AuthFrame>;
}
