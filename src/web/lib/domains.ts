import type { Mailbox } from "@shared/types";

/** Fixed domain hues, assigned by creation order, cycling. The only colour in the UI. */
export const DOMAIN_PALETTE = ["#2F6FDE", "#0F8A6D", "#B4540A", "#8B45C9", "#C0315E", "#0B7C93", "#6B6F1A", "#7A5230"];

export interface DomainGroup {
  id: string;
  name: string;
  mailboxes: Mailbox[];
}

export function groupMailboxes(domains: { id: string; name: string }[], mailboxes: Mailbox[]): DomainGroup[] {
  return domains.map((d) => ({ ...d, mailboxes: mailboxes.filter((m) => m.domain_id === d.id) }));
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
