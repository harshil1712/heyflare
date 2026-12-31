import type { Mailbox } from "@shared/types";

/** Fixed domain hues, assigned by creation order, cycling. The only colour in the UI. */
export const DOMAIN_PALETTE = ["#2F6FDE", "#0F8A6D", "#B4540A", "#8B45C9", "#C0315E", "#0B7C93", "#6B6F1A", "#7A5230"];

export interface DomainGroup {
  id: string;
  name: string;
  mailboxes: Mailbox[];
}

/** Group mailboxes under their domain (in creation order); domainless mailboxes go last. */
export function groupMailboxes(domains: { id: string; name: string }[], mailboxes: Mailbox[]): DomainGroup[] {
  const byDomain = new Map<string, Mailbox[]>();
  for (const m of mailboxes) {
    const k = m.domain_id ?? "";
    byDomain.set(k, [...(byDomain.get(k) ?? []), m]);
  }
  const out: DomainGroup[] = domains.map((d) => ({ id: d.id, name: d.name, mailboxes: byDomain.get(d.id) ?? [] }));
  const loose = byDomain.get("") ?? [];
  const extra = [...byDomain.keys()].filter((k) => k && !domains.some((d) => d.id === k));
  for (const k of extra) {
    const mbx = byDomain.get(k) ?? [];
    if (mbx.length) out.push({ id: k, name: mbx[0]!.email.split("@")[1] ?? "Other", mailboxes: mbx });
  }
  if (loose.length) out.push({ id: "", name: "Other", mailboxes: loose });
  return out;
}

export function domainIndex(groups: DomainGroup[], domainId: string | null | undefined): number {
  const i = groups.findIndex((g) => g.id === (domainId ?? ""));
  return i < 0 ? 0 : i;
}
export function domainColor(groups: DomainGroup[], domainId: string | null | undefined): string {
  return DOMAIN_PALETTE[domainIndex(groups, domainId) % DOMAIN_PALETTE.length];
}
export function domainName(groups: DomainGroup[], domainId: string | null | undefined): string {
  return groups.find((g) => g.id === domainId)?.name ?? "";
}
export function mailboxDomain(groups: DomainGroup[], mailboxId: string | null | undefined): DomainGroup | undefined {
  return groups.find((g) => g.mailboxes.some((m) => m.id === mailboxId));
}
export function mailboxById(groups: DomainGroup[], mailboxId: string | null | undefined): Mailbox | undefined {
  for (const g of groups) for (const m of g.mailboxes) if (m.id === mailboxId) return m;
  return undefined;
}
