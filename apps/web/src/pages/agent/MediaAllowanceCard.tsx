import { useUpdateAgent } from "@talos/client";
import { managesAgent } from "@talos/client/lib/audience";
import { Card, Select, SettingRow } from "@talos/ui";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { usePaidMediaOn } from "@/components/sidebar-setup-hooks";
import { useToast } from "@/lib/toast";
import { CardHead, useAgentEdit } from "./context";

const MONTHLY = [0, 1000, 2000, 5000, 10_000, 20_000, 50_000];
const ASK_ABOVE = ["never", "100", "300", "500", "1000", "2000", "5000"];

type ImageVia = "wallet" | "codex" | "antigravity";

/**
 * Configurações → Imagens e vídeos (ADR doug-0011): where the agent's `generate_image` draws (the wallet's credits, or a
 * ChatGPT or Gemini subscription signed in on a connected computer, docs/adr/doug-0159-images-from-a-plan.md), how many
 * credits its `generate_image` and `generate_video` may spend a month, and from which price a generation waits for a
 * person's approval. Saved at once by who manages agents; everyone else reads it. The credit rows only on a server
 * with media generation; the subscription choice on every server.
 */
export function MediaAllowanceCard() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const { agent } = useAgentEdit();
  const update = useUpdateAgent(org.id, agent.id);
  const toast = useToast();
  const on = usePaidMediaOn();
  if (agent.mediaMonthlyCredits === undefined) return null;
  const editable = managesAgent(agent);
  const fmt = (n: number) => n.toLocaleString(i18n.language);
  const pending = update.isPending ? update.variables : undefined;
  const monthly = pending?.mediaMonthlyCredits ?? agent.mediaMonthlyCredits;
  const askAbove = pending && "mediaAskAbove" in pending ? pending.mediaAskAbove : agent.mediaAskAbove;
  const via: ImageVia = pending?.mediaImageVia ?? agent.mediaImageVia ?? "wallet";
  const viaOptions: ImageVia[] = on || via === "wallet" ? ["wallet", "codex", "antigravity"] : ["codex", "antigravity"];
  const viaLabel: Record<ImageVia, string> = {
    wallet: t("mediaGen.agent.viaWallet"),
    codex: t("mediaGen.agent.viaCodex"),
    antigravity: t("mediaGen.agent.viaGemini"),
  };
  const monthlyOptions = [...new Set([...MONTHLY, monthly])].sort((a, b) => a - b);
  const askOptions = [...new Set([...ASK_ABOVE, askAbove == null ? "never" : String(askAbove)])];
  const save = (patch: { mediaMonthlyCredits?: number; mediaAskAbove?: number | null; mediaImageVia?: ImageVia }) => {
    if (!editable) return;
    update.mutate(patch, { onError: () => toast.show(t("brakes.failed"), "error") });
  };
  return (
    <Card as="section" className="agp-card" aria-labelledby="agp-media">
      <CardHead id="agp-media" icon="image" title={t("mediaGen.agent.title")} />
      <SettingRow
        title={t("mediaGen.agent.via")}
        hint={{
          name: t("common.about", { label: t("mediaGen.agent.via") }),
          text: t("mediaGen.agent.viaHint"),
        }}
        htmlFor="agp-media-via"
      >
        <Select
          id="agp-media-via"
          size="sm"
          value={via}
          disabled={!editable}
          onValueChange={(v) => save({ mediaImageVia: v as ImageVia })}
          options={viaOptions.map((v) => ({ value: v, label: viaLabel[v] }))}
        />
      </SettingRow>
      {on ? (
        <>
          <SettingRow
            title={t("mediaGen.agent.monthly")}
            hint={{
              name: t("common.about", { label: t("mediaGen.agent.monthly") }),
              text: t("mediaGen.agent.monthlyHint"),
            }}
            htmlFor="agp-media-monthly"
          >
            <Select
              id="agp-media-monthly"
              size="sm"
              value={String(monthly)}
              disabled={!editable}
              onValueChange={(v) => save({ mediaMonthlyCredits: Number(v) })}
              options={monthlyOptions.map((n) => ({ value: String(n), label: fmt(n) }))}
            />
          </SettingRow>
          <SettingRow
            title={t("mediaGen.agent.askAbove")}
            hint={{
              name: t("common.about", { label: t("mediaGen.agent.askAbove") }),
              text: t("mediaGen.agent.askAboveHint"),
            }}
            htmlFor="agp-media-ask"
          >
            <Select
              id="agp-media-ask"
              size="sm"
              value={askAbove == null ? "never" : String(askAbove)}
              disabled={!editable || monthly === 0}
              onValueChange={(v) => save({ mediaAskAbove: v === "never" ? null : Number(v) })}
              options={askOptions.map((v) => ({
                value: v,
                label: v === "never" ? t("mediaGen.agent.never") : fmt(Number(v)),
              }))}
            />
          </SettingRow>
        </>
      ) : null}
    </Card>
  );
}
