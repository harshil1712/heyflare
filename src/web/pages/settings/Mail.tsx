import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Select, Switch } from "@cloudflare/kumo";
import { api, keys, useMe } from "../../api";
import type { UserSettings } from "@shared/types";
import { toast } from "../../lib/toast";
import { enableWebPush, disableWebPush, getWebPushState } from "../../lib/push";
import { Section } from "./Section";

export default function MailTab() {
  const me = useMe();
  const qc = useQueryClient();
  const [push, setPush] = useState<string>("loading");
  useEffect(() => { void getWebPushState().then((s) => setPush(s)); }, []);
  const s = me.data?.user?.settings ?? {};

  const save = async (patch: Partial<UserSettings>) => {
    try {
      await api.patch("/api/me", { settings: patch });
      qc.invalidateQueries({ queryKey: keys.me });
    } catch (e) { toast.error(e); }
  };

  return (
    <>
      <Section title="Sort incoming mail automatically" hint="Spam, labels, and “needs attention” are decided by the mail filter for new mail.">
        <Switch checked={s.triage !== false} onCheckedChange={(v) => void save({ triage: v })} label="Sort new mail automatically" />
      </Section>
      <Section title="Undo send" hint="After you hit send, you have a few seconds to take it back.">
        <Select
          className="w-40"
          value={String(s.undoSendSeconds ?? 10)}
          onValueChange={(v) => void save({ undoSendSeconds: Number(v) })}
          items={{ "0": "Off", "5": "5 seconds", "10": "10 seconds", "20": "20 seconds", "30": "30 seconds" }}
        />
      </Section>
      <Section title="Delete trash and spam" hint="Conversations in trash and spam are permanently removed after this long.">
        <Select
          className="w-40"
          value={String(s.deleteAfterDays ?? 0)}
          onValueChange={(v) => void save({ deleteAfterDays: Number(v) })}
          items={{ "0": "Never", "30": "After 30 days", "90": "After 90 days" }}
        />
      </Section>
      <Section title="Notifications" hint="Push notifications for new inbox mail on this device.">
        {push === "on" ? (
          <Button variant="outline" onClick={async () => { await disableWebPush(); setPush("off"); }}>Turn off notifications</Button>
        ) : push === "needs_install" ? (
          <p className="text-xs text-kumo-subtle">On iPhone, install heyflare to your Home Screen first, then turn notifications on here.</p>
        ) : push === "unsupported" ? (
          <p className="text-xs text-kumo-subtle">This browser doesn't support push notifications.</p>
        ) : push === "unconfigured" ? (
          <p className="text-xs text-kumo-subtle">Push isn't configured on this instance.</p>
        ) : push === "denied" ? (
          <p className="text-xs text-kumo-subtle">Notifications are blocked for heyflare. Allow them in your browser settings to turn them on.</p>
        ) : (
          <Button variant="outline" onClick={async () => { await enableWebPush().catch((e) => toast.error(e)); setPush(await getWebPushState()); }}>Turn on notifications</Button>
        )}
      </Section>
    </>
  );
}
