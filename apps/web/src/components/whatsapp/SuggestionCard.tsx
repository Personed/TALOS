import {
  ApiError,
  keys,
  useApi,
  useDismissWhatsAppSuggestion,
  useSendWhatsAppSuggestion,
  useSuggestWhatsAppReply,
  useWhatsAppVoices,
  type WhatsAppAccount,
  type WhatsAppChat,
} from "@talos/client";
import { Button, Chip, Icon } from "@talos/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useWhatsAppError } from "@/components/whatsapp/whatsapp-errors";
import type { WhatsAppWords } from "@/components/whatsapp/words";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

export interface SuggestionCardProps {
  account: WhatsAppAccount;
  chat: WhatsAppChat;
  chatId: string;
  latestInboundId: string | null;
  connected: boolean;
  canRetry: boolean;
  onEdit: (text: string) => void;
  w: WhatsAppWords;
}

/**
 * Inline reply suggestion prepared by an agent (docs/adr/doug-0141-whatsapp-suggest-mode.md) above the composer so a
 * person can send in one click, edit in the composer, send as AI voice, regenerate, or dismiss.
 */
export function SuggestionCard({
  account,
  chat,
  chatId,
  latestInboundId,
  connected,
  canRetry,
  onEdit,
  w,
}: SuggestionCardProps) {
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const dir = useDirectory(org.id);
  const toast = useToast();
  const say = useWhatsAppError();

  const suggestion = chat.suggestion;
  const canSend = Boolean(api.whatsapp?.sendSuggestion);
  const canDismiss = Boolean(api.whatsapp?.dismissSuggestion);
  const canRegenerate = Boolean(api.whatsapp?.suggestReply);
  const canVoice = Boolean(api.whatsapp?.sendVoiceText && api.whatsapp?.voices);

  const voices = useWhatsAppVoices(org.id, connected && canVoice);
  const sendSuggestion = useSendWhatsAppSuggestion(org.id, account.id);
  const dismiss = useDismissWhatsAppSuggestion(org.id, account.id);
  const regenerate = useSuggestWhatsAppReply(org.id, account.id);
  const [sendMode, setSendMode] = useState<"text" | "voice" | null>(null);

  if (!suggestion) return null;

  const agentName = suggestion.agentId ? dir.anyAgent(suggestion.agentId)?.name : undefined;
  const stale = Boolean(suggestion.forMessageId && latestInboundId && latestInboundId !== suggestion.forMessageId);
  const busy = sendSuggestion.isPending || dismiss.isPending || regenerate.isPending;

  const handleSendError = (error: unknown) => {
    toast.show(say(error), "error");
    if (error instanceof ApiError && error.code === "whatsapp.suggestion_stale") {
      void qc.invalidateQueries({ queryKey: keys.whatsapp(org.id) });
    }
  };

  const handleSendText = () => {
    if (!connected || busy || !canSend) return;
    setSendMode("text");
    sendSuggestion.mutate(
      { chatId, suggestionId: suggestion.id, ...(canRetry ? { keepFailed: true } : {}) },
      {
        onSuccess: (res) => {
          if (res.failed) toast.show(res.uncertain ? w.tick.uncertain : res.error || w.message.failed, "error");
        },
        onError: handleSendError,
        onSettled: () => setSendMode(null),
      },
    );
  };

  const handleSendVoice = () => {
    if (!connected || busy || !canSend || !canVoice) return;
    setSendMode("voice");
    sendSuggestion.mutate(
      { chatId, suggestionId: suggestion.id, asVoice: true, voice: account.agentStyle?.voice ?? null },
      {
        onError: handleSendError,
        onSettled: () => setSendMode(null),
      },
    );
  };

  const handleEdit = () => {
    if (busy) return;
    onEdit(suggestion.messages.join("\n\n"));
    if (canDismiss) {
      dismiss.mutate(chatId, { onError: (error) => toast.show(say(error), "error") });
    }
  };

  const handleRegenerate = () => {
    if (!connected || busy || !canRegenerate) return;
    regenerate.mutate({ chatId, kind: "reply", save: true }, { onError: (error) => toast.show(say(error), "error") });
  };

  const handleDismiss = () => {
    if (busy || !canDismiss) return;
    dismiss.mutate(chatId, { onError: (error) => toast.show(say(error), "error") });
  };

  return (
    <section className="wa-suggestion" aria-label={w.suggestion.title}>
      <div className="wa-suggestion__head">
        <div className="wa-suggestion__who">
          {suggestion.agentId ? (
            <AgentAvatar agentId={suggestion.agentId} name={agentName ?? w.suggestion.title} size="xs" />
          ) : (
            <Icon name="sparkle" size={16} />
          )}
          <strong className="wa-suggestion__title">
            {agentName ? w.suggestion.titleFrom(agentName) : w.suggestion.title}
          </strong>
          {stale && <Chip tone="waiting">{w.suggestion.stale}</Chip>}
        </div>
        {canDismiss && (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="close"
            aria-label={w.suggestion.dismiss}
            loading={dismiss.isPending}
            disabled={busy}
            onClick={handleDismiss}
          />
        )}
      </div>

      <div className="wa-suggestion__body">
        {suggestion.messages.map((msg, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: ordered message drafts inside one suggestion
          <p key={index} className="wa-suggestion__msg">
            {msg}
          </p>
        ))}
        {suggestion.note.trim() && (
          <p className="wa-suggestion__note">
            <strong>{w.suggestion.noteLabel}:</strong> {suggestion.note}
          </p>
        )}
      </div>

      <div className="wa-suggestion__actions ac-acts">
        <Button
          variant="primary"
          size="sm"
          icon="send"
          disabled={!connected || busy || !canSend}
          loading={sendSuggestion.isPending && sendMode === "text"}
          onClick={handleSendText}
        >
          {sendSuggestion.isPending && sendMode === "text" ? w.suggestion.sending : w.suggestion.send}
        </Button>
        <Button variant="default" size="sm" icon="edit" disabled={busy} onClick={handleEdit}>
          {w.suggestion.edit}
        </Button>
        {canSend && canVoice && Boolean(voices.data?.on) && Boolean(suggestion.voice) && (
          <Button
            variant="agent"
            size="sm"
            icon="waveform"
            disabled={!connected || busy}
            loading={sendSuggestion.isPending && sendMode === "voice"}
            onClick={handleSendVoice}
          >
            {w.suggestion.voice}
          </Button>
        )}
        {canRegenerate && (
          <Button
            variant="ghost"
            size="sm"
            icon="refresh"
            disabled={!connected || busy}
            loading={regenerate.isPending}
            onClick={handleRegenerate}
          >
            {w.suggestion.regenerate}
          </Button>
        )}
      </div>
    </section>
  );
}
