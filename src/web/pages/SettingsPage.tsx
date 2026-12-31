import { useNavigate, useParams } from "react-router-dom";
import { Tabs } from "@cloudflare/kumo";
import DomainsTab from "./settings/Domains";
import LabelsTab from "./settings/Labels";
import AssistantTab from "./settings/Assistant";
import MailTab from "./settings/Mail";
import AccountTab from "./settings/Account";

const TABS = [
  { value: "domains", label: "Domains" },
  { value: "labels", label: "Labels" },
  { value: "assistant", label: "Assistant" },
  { value: "mail", label: "Mail" },
  { value: "account", label: "Account" },
] as const;

export default function SettingsPage() {
  const { tab } = useParams();
  const nav = useNavigate();
  const t = TABS.some((x) => x.value === tab) ? (tab as string) : "domains";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-kumo-line px-6 pt-5">
        <h1 className="mb-3 text-xl font-semibold">Settings</h1>
        <Tabs variant="underline" value={t} tabs={TABS.map((x) => ({ value: x.value, label: x.label }))} onValueChange={(v) => nav(`/settings/${v}`)} />
      </div>
      <div className="max-w-2xl flex-1 overflow-y-auto px-6 py-5">
        {t === "domains" && <DomainsTab />}
        {t === "labels" && <LabelsTab />}
        {t === "assistant" && <AssistantTab />}
        {t === "mail" && <MailTab />}
        {t === "account" && <AccountTab />}
      </div>
    </div>
  );
}
