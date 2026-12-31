import type { ReactNode } from "react";

export function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="mb-8">
      <h2 className="text-base font-medium">{title}</h2>
      {hint && <p className="text-sm text-kumo-subtle">{hint}</p>}
      <div className="mt-2">{children}</div>
    </section>
  );
}
