import { isLocalWhatsAppMessage, useWhatsAppChats, type WhatsAppMessage, whatsappPhotoUrl } from "@talos/client";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text as RNText, ScrollView, StyleSheet, View } from "react-native";
import { GROUPED_ROW, Sheet } from "@/ui";
import { useOrgId } from "../shared/hooks";
import { chatTitle, ownFile } from "./logic";
import { useWa, WA_FONT, WaGlyph, type WaGlyphName, WaPhoto } from "./look";
import { actionsOf, type MessageAction, QUICK_REACTIONS, quoteText } from "./media-rules";
import { useWhatsAppWords } from "./words";

const ICONS: Record<MessageAction, WaGlyphName> = {
  reply: "reply",
  copy: "copy",
  forward: "forward",
  delete: "trash",
};

/**
 * A message's long press, as WhatsApp's: the reactions row first (the one already given marked; tapping it again
 * takes it back), then Reply, Copy, Forward and, on the number's own within two days, Delete for everyone, which asks
 * once more before it goes.
 */
export function MessageMenu({
  message,
  onClose,
  onReact,
  onAction,
  allowDelete = true,
}: {
  message: WhatsAppMessage | null;
  onClose: () => void;
  onReact: (message: WhatsAppMessage, emoji: string) => void;
  onAction: (message: WhatsAppMessage, action: MessageAction) => void;
  allowDelete?: boolean;
}) {
  const wa = useWa();
  const w = useWhatsAppWords();
  const [confirm, setConfirm] = useState(false);
  const [kept, setKept] = useState<WhatsAppMessage | null>(message);
  // The sheet slides out with what it showed, not empty.
  if (message && message !== kept) {
    setKept(message);
    setConfirm(false);
  }
  const m = message ?? kept;
  const mine = m?.reactions?.find((r) => r.mine)?.emoji ?? null;
  const actions = m ? actionsOf(m, undefined, { allowDelete }) : [];
  const labels: Record<MessageAction, string> = {
    reply: w.menu.reply,
    copy: w.menu.copy,
    forward: w.menu.forward,
    delete: w.menu.delete,
  };
  return (
    <Sheet open={message !== null} onClose={onClose}>
      {m && confirm ? (
        <View style={styles.body}>
          <RNText style={[styles.title, { color: wa.ink }]}>{w.menu.deleteTitle}</RNText>
          <RNText style={[styles.text, { color: wa.sub }]}>{w.menu.deleteText}</RNText>
          <Pressable
            onPress={() => onAction(m, "delete")}
            accessibilityRole="button"
            style={({ pressed }) => [styles.danger, { backgroundColor: wa.danger, opacity: pressed ? 0.85 : 1 }]}
          >
            <RNText style={styles.dangerText}>{w.menu.delete}</RNText>
          </Pressable>
          <Pressable onPress={() => setConfirm(false)} accessibilityRole="button" style={styles.cancel}>
            <RNText style={[styles.cancelText, { color: wa.ink }]}>{w.attach.close}</RNText>
          </Pressable>
        </View>
      ) : m ? (
        <View style={styles.body}>
          <RNText numberOfLines={2} style={[styles.preview, { color: wa.sub }]}>
            {quoteText(m, w)}
          </RNText>
          {!isLocalWhatsAppMessage(m) ? (
            <View style={[styles.reactions, { backgroundColor: wa.field }]}>
              {QUICK_REACTIONS.map((emoji) => (
                <Pressable
                  key={emoji}
                  onPress={() => onReact(m, mine === emoji ? "" : emoji)}
                  accessibilityRole="button"
                  accessibilityLabel={
                    mine === emoji ? `${w.menu.react(emoji)}. ${w.menu.takeBack}` : w.menu.react(emoji)
                  }
                  accessibilityState={{ selected: mine === emoji }}
                  style={({ pressed }) => [
                    styles.emoji,
                    mine === emoji ? { backgroundColor: wa.chosen } : null,
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <RNText style={styles.emojiText}>{emoji}</RNText>
                </Pressable>
              ))}
            </View>
          ) : null}
          {actions.map((action) => (
            <Pressable
              key={action}
              onPress={() => (action === "delete" ? setConfirm(true) : onAction(m, action))}
              accessibilityRole="button"
              style={({ pressed }) => [styles.row, { borderColor: wa.line }, pressed ? styles.pressed : null]}
            >
              <WaGlyph name={ICONS[action]} size={21} color={action === "delete" ? wa.danger : wa.soft} />
              <RNText style={[styles.rowText, { color: action === "delete" ? wa.danger : wa.ink }]}>
                {labels[action]}
              </RNText>
            </Pressable>
          ))}
        </View>
      ) : null}
    </Sheet>
  );
}

/** Forwarding a message: the number's conversations to tick (up to five, as WhatsApp), then one send. */
export function ForwardSheet({
  accountId,
  message,
  busy,
  onClose,
  onSend,
}: {
  accountId: string;
  message: WhatsAppMessage | null;
  busy: boolean;
  onClose: () => void;
  onSend: (chatIds: string[]) => void;
}) {
  const wa = useWa();
  const w = useWhatsAppWords();
  const orgId = useOrgId();
  const chats = useWhatsAppChats(orgId, message ? accountId : null);
  const list = useMemo(() => chats.data?.pages.flatMap((p) => p.chats) ?? [], [chats.data]);
  const [picked, setPicked] = useState<string[]>([]);
  const [kept, setKept] = useState<WhatsAppMessage | null>(message);
  if (message && message !== kept) {
    setKept(message);
    setPicked([]);
  }
  const toggle = (id: string) =>
    setPicked((now) => (now.includes(id) ? now.filter((x) => x !== id) : now.length >= 5 ? now : [...now, id]));
  return (
    <Sheet open={message !== null} onClose={onClose}>
      <View style={styles.body}>
        <RNText style={[styles.title, { color: wa.ink }]}>{w.forward.title}</RNText>
        <RNText style={[styles.text, { color: wa.sub }]}>{w.forward.max}</RNText>
        {chats.isLoading ? <ActivityIndicator color={wa.sub} style={styles.wait} /> : null}
        <ScrollView style={styles.list} contentContainerStyle={styles.listIn}>
          {list.map((chat) => {
            const on = picked.includes(chat.id);
            const title = chatTitle(chat, w);
            const photo =
              chat.photo === true ? ownFile((base) => whatsappPhotoUrl(orgId, accountId, chat, base) ?? "") : null;
            return (
              <Pressable
                key={chat.id}
                onPress={() => toggle(chat.id)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                style={({ pressed }) => [styles.chat, pressed ? styles.pressed : null]}
              >
                <WaPhoto id={chat.id} title={title} size={40} photo={photo} />
                <RNText numberOfLines={1} style={[styles.chatName, { color: wa.ink }]}>
                  {title}
                </RNText>
                <View
                  style={[
                    styles.tick,
                    { borderColor: on ? wa.green : wa.sub, backgroundColor: on ? wa.green : "transparent" },
                  ]}
                >
                  {on ? <WaGlyph name="check" size={14} color={wa.onGreen} weight={2.6} /> : null}
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
        <Pressable
          onPress={() => onSend(picked)}
          disabled={picked.length === 0 || busy}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.send,
            { backgroundColor: wa.green, opacity: picked.length === 0 || busy ? 0.5 : pressed ? 0.85 : 1 },
          ]}
        >
          {busy ? (
            <ActivityIndicator color={wa.onGreen} />
          ) : (
            <RNText style={[styles.sendText, { color: wa.onGreen }]}>{w.forward.send(picked.length)}</RNText>
          )}
        </Pressable>
      </View>
    </Sheet>
  );
}

/** What the attach button offers, as WhatsApp's sheet: the camera, photos and videos, a document, an audio file. */
export type AttachChoice = "camera" | "gallery" | "document" | "audio";

const ATTACH: { choice: AttachChoice; icon: WaGlyphName }[] = [
  { choice: "camera", icon: "camera" },
  { choice: "gallery", icon: "gallery" },
  { choice: "document", icon: "file" },
  { choice: "audio", icon: "headphones" },
];

/**
 * The attach sheet. The choice runs once the sheet is gone (`onGone`): a picker presented over a sheet still
 * leaving is dismissed with it on iOS.
 */
export function AttachSheet({
  open,
  onClose,
  onChoose,
}: {
  open: boolean;
  onClose: () => void;
  onChoose: (choice: AttachChoice) => void;
}) {
  const wa = useWa();
  const w = useWhatsAppWords();
  const [chosen, setChosen] = useState<AttachChoice | null>(null);
  return (
    <Sheet
      open={open}
      onClose={onClose}
      onGone={() => {
        if (chosen) onChoose(chosen);
        setChosen(null);
      }}
    >
      <View style={styles.attach}>
        {ATTACH.map(({ choice, icon }) => (
          <Pressable
            key={choice}
            onPress={() => {
              setChosen(choice);
              onClose();
            }}
            accessibilityRole="button"
            style={({ pressed }) => [styles.attachTile, pressed ? styles.pressed : null]}
          >
            <View style={[styles.attachIcon, { backgroundColor: wa.field, borderColor: wa.line }]}>
              <WaGlyph name={icon} size={26} color={wa.ink} weight={1.7} />
            </View>
            <RNText numberOfLines={1} style={[styles.attachText, { color: wa.ink }]}>
              {w.attach[choice]}
            </RNText>
          </Pressable>
        ))}
      </View>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  body: { paddingHorizontal: 16, paddingBottom: 16, gap: 10 },
  title: { fontFamily: WA_FONT.s, fontSize: 18 },
  text: { fontFamily: WA_FONT.r, fontSize: 14.5, lineHeight: 20 },
  preview: { fontFamily: WA_FONT.r, fontSize: 14, lineHeight: 19 },
  reactions: { flexDirection: "row", justifyContent: "space-between", borderRadius: 26, padding: 4 },
  emoji: { width: 46, height: 46, borderRadius: 23, alignItems: "center", justifyContent: "center" },
  emojiText: { fontSize: 26 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    minHeight: GROUPED_ROW.minHeight,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  rowText: { fontFamily: WA_FONT.m, fontSize: 16 },
  pressed: { opacity: 0.6 },
  danger: { height: 50, borderRadius: 12, alignItems: "center", justifyContent: "center", marginTop: 6 },
  dangerText: { fontFamily: WA_FONT.s, fontSize: 16, color: "#FFFFFF" },
  cancel: { height: 46, alignItems: "center", justifyContent: "center" },
  cancelText: { fontFamily: WA_FONT.m, fontSize: 16 },
  wait: { paddingVertical: 16 },
  list: { maxHeight: 360 },
  listIn: { gap: 2 },
  chat: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 56 },
  chatName: { flex: 1, fontFamily: WA_FONT.m, fontSize: 15.5 },
  tick: { width: 24, height: 24, borderRadius: 12, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  send: { height: 50, borderRadius: 12, alignItems: "center", justifyContent: "center", marginTop: 4 },
  sendText: { fontFamily: WA_FONT.s, fontSize: 16 },
  attach: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingHorizontal: 12,
    paddingBottom: 20,
    paddingTop: 4,
  },
  attachTile: { alignItems: "center", gap: 8, width: 76 },
  attachIcon: {
    width: 58,
    height: 58,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  attachText: { fontFamily: WA_FONT.m, fontSize: 12.5 },
});
