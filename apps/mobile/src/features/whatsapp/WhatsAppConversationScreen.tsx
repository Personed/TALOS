import {
  ApiError,
  isLocalWhatsAppMessage,
  keys,
  useApi,
  useDeleteWhatsAppMessage,
  useDismissWhatsAppSuggestion,
  useForwardWhatsApp,
  useMe,
  useReactWhatsApp,
  useReadWhatsAppChat,
  useRetryLocalWhatsAppMessage,
  useRetryWhatsAppMessage,
  useSendWhatsApp,
  useSendWhatsAppSuggestion,
  useWhatsApp,
  useWhatsAppChatAgent,
  useWhatsAppMessages,
  useWhatsAppOlderHistory,
  useWhatsAppTyping,
  useWhatsAppUpload,
  type WhatsAppChat,
  type WhatsAppFileSent,
  type WhatsAppMessage,
  type WhatsAppQuote,
  whatsappFileUrl,
  whatsappMessageKey,
  whatsappPhotoUrl,
} from "@talos/client";
import { formatClock } from "@talos/client/lib/format";
import { mediaKindOf } from "@talos/client/lib/whatsapp-media-kind";
import { useQueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import * as DocumentPicker from "expo-document-picker";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { Stack } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  FlatList,
  type FlatListInstance,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  Text as RNText,
  type StyleProp,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  type TextStyle,
  View,
} from "react-native";
import { KeyboardAvoidingView, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openLink } from "@/lib/open-link";
import { Button, Glass, Icon, IconButton, type IconName, Text, useTheme, useToast } from "@/ui";
import { spokenActions } from "@/ui/a11y";
import { GlassFill } from "@/ui/GlassFill";
import { glassBox, glassLook } from "@/ui/glass-look";
import { haptics } from "@/ui/haptics";
import { goBack } from "@/ui/navigation";
import { bubbleGlass } from "../chat/bubble-glass";
import { ChatBackdrop } from "../chat/ChatBackdrop";
import { streamedPart } from "../review/media";
import { Face } from "../shared/Face";
import { useDirectory, useOrgId, useWhen } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { LiveWave, RecordingDot, SlideHint } from "../voice/LiveWave";
import { GlassRound, LockPill } from "../voice/useDictation";
import { JumpButton, QuoteBlock, ReactionPill, ReplyBar, SwipeToReply, UploadBubble } from "./ChatParts";
import { ExpressionPanel } from "./ExpressionPanel";
import { GroupAutopilotButton } from "./GroupAutopilot";
import {
  agentStoppable,
  chatTitle,
  clockOf,
  fileShape,
  handedLine,
  linkParts,
  openWhatsAppMedia,
  ownFile,
  runPlace,
  runSender,
  showPhone,
  startsDay,
  useWhatsAppKeepFresh,
  useWhatsAppSay,
  withoutLast,
  writerOf,
} from "./logic";
import { useWa, WA_FONT, type WaColors, WaGlyph, WaPhoto, WaTicks } from "./look";
import { AlbumGrid, PictureBubble, VideoBubble } from "./MediaBubbles";
import { MediaPreview } from "./MediaPreview";
import { type AttachChoice, AttachSheet, ForwardSheet, MessageMenu } from "./MessageSheets";
import { MicButton } from "./MicButton";
import {
  type ChatRow,
  type MessageAction,
  newBelow,
  type OutgoingFile,
  outgoingNote,
  outgoingOf,
  PICK_MAX,
  quoteOf,
  rowMessage,
  rowsOf,
} from "./media-rules";
import { useWhatsAppTake } from "./recorder";
import { cancelUpload, retryUpload, startUpload, subscribeUploads, type UploadSend, uploadsIn } from "./uploads";
import { VoiceNote } from "./VoiceNote";
import { useWhatsAppWords, type WhatsAppWords } from "./words";

/** How often the open conversation is asked again while it is in front (see `useWhatsAppKeepFresh`). */
const CHAT_FRESH_MS = 6_000;
const STICKER = 130;
/**
 * The redesign's bubble (docs/adr/doug-0057-redesign-vidro-celular.md): 20 round, the last of a run cut at the bottom on
 * the speaker's side, as the app's own conversations; no tail.
 */
const RADIUS = 20;
const CUT = 6;
/** A hold on the mic shorter than this was a tap: WhatsApp then says to hold it. */
const TAP_MS = 400;
/** Read this far above the latest, the round "to the latest" button shows (points). */
const AWAY = 280;

const KIND_ICONS: Record<string, IconName> = {
  image: "image",
  video: "play",
  audio: "mic",
  document: "file",
  sticker: "sticker",
  location: "pin",
  contact: "person",
  poll: "list",
};

/**
 * One WhatsApp conversation (docs/adr/doug-0001-whatsapp-numbers.md; addendum of docs/adr/doug-0034-whatsapp-files.md,
 * 2026-11-21) laid out and behaving as WhatsApp's own, in TALOS's colors: its bar with the contact's photo and name,
 * the wall, the day between days, theirs on the left and ours on the right with the tail on the first of each run,
 * the time and ticks inside, quotes, reactions, photos at their own shape, albums, videos that play here or full
 * screen, voice messages. Drag a bubble right to reply; hold it for reactions, copy, forward and delete. Files go
 * through the attach sheet and a preview with a caption, upload with their progress and an × to cancel, and say what
 * WhatsApp made of them. Reading further up, a round button goes back to the latest, counting what came meanwhile.
 * Above the field, a strip says where the number's agent stands here and stops it in one tap.
 */
export function WhatsAppConversationScreen({ accountId, chatId }: { accountId: string; chatId: string }) {
  const w = useWhatsAppWords();
  const { t, i18n } = useTranslation();
  const wa = useWa();
  const { colors, scheme } = useTheme();
  const rim = glassLook(scheme, "card");
  const orgId = useOrgId();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const say = useWhatsAppSay();
  const dir = useDirectory();
  const me = useMe().data?.user.id ?? null;
  const when = useWhen();
  const insets = useSafeAreaInsets();
  const keyboard = useReanimatedKeyboardAnimation();
  const overview = useWhatsApp(orgId);
  const account = overview.data?.accounts.find((a) => a.id === accountId);
  const query = useWhatsAppMessages(orgId, accountId, chatId);
  useWhatsAppKeepFresh(keys.whatsappMessages(orgId, accountId, chatId), CHAT_FRESH_MS);
  const send = useSendWhatsApp(orgId, accountId, { formatError: say });
  const retryLocal = useRetryLocalWhatsAppMessage(orgId, accountId, { formatError: say });
  const sendSuggestion = useSendWhatsAppSuggestion(orgId, accountId);
  const dismissSuggestion = useDismissWhatsAppSuggestion(orgId, accountId);
  const retry = useRetryWhatsAppMessage(orgId, accountId);
  const upload = useWhatsAppUpload(orgId, accountId);
  const read = useReadWhatsAppChat(orgId, accountId);
  const older = useWhatsAppOlderHistory(orgId, accountId);
  const setAgent = useWhatsAppChatAgent(orgId, accountId);
  const react = useReactWhatsApp(orgId, accountId);
  const remove = useDeleteWhatsAppMessage(orgId, accountId);
  const forward = useForwardWhatsApp(orgId, accountId);
  const typing = useWhatsAppTyping(orgId, accountId, chatId);
  const [text, setText] = useState("");
  const [focused, setFocused] = useState(false);
  const [stickers, setStickers] = useState(false);
  const [attach, setAttach] = useState(false);
  const [picked, setPicked] = useState<OutgoingFile[] | null>(null);
  const [replyTo, setReplyTo] = useState<WhatsAppQuote | null>(null);
  const [menuFor, setMenuFor] = useState<WhatsAppMessage | null>(null);
  const [forwarding, setForwarding] = useState<WhatsAppMessage | null>(null);
  const [seenId, setSeenId] = useState<string | null>(null);
  const [footH, setFootH] = useState(0);
  const input = useRef<TextInputInstance | null>(null);
  const list = useRef<FlatListInstance | null>(null);
  const chat = query.data?.pages[0]?.chat;
  const group = chat?.group ?? false;
  // Pages come the latest first, as the inverted list draws from the bottom up.
  const messages = useMemo(() => query.data?.pages.flatMap((page) => page.messages) ?? [], [query.data]);
  // An album is one sender's, as a run is.
  const rows = useMemo(() => rowsOf(messages, (m) => runSender(m, group, me)), [messages, group, me]);
  const rowMessages = useMemo(() => rows.map(rowMessage), [rows]);
  const sending = useSyncExternalStore(subscribeUploads, () => uploadsIn(accountId, chatId));
  const connected = account?.status === "connected";
  const canRetry = Boolean(api.whatsapp?.retryMessage);
  const onMeta = account?.provider === "meta";
  const agentId = account?.agentId ?? null;
  const agentName = (agentId && dir.nameOf({ type: "agent", id: agentId })) || w.chat.theAi;

  // Opening it, or a message arriving while it is open, is reading it.
  const unread = chat?.unread ?? 0;
  const markRead = read.mutate;
  useEffect(() => {
    if (unread > 0) markRead(chatId);
  }, [unread, chatId, markRead]);
  // Leaving with words in the field ends "typing…" on the other side (the hook's functions are new each render: the
  // latest is read when the screen goes).
  const typingNow = useRef(typing);
  typingNow.current = typing;
  useEffect(() => () => typingNow.current.stopped(), []);

  // The safe area under the field gives way to the keyboard as it rises.
  const foot = useAnimatedStyle(() => ({ paddingBottom: Math.max(8, insets.bottom * (1 - keyboard.progress.value)) }));

  const failed = (e: unknown) => toast({ title: say(e), icon: "x" });

  // Files on their way: through the streamed upload (the phone reads them from disk as they go, never whole in
  // memory), with progress and a cancel. What WhatsApp made of one (a big video as a document) is said once it went.
  const sendFileNow: UploadSend = useCallback(
    (item, options) => upload({ ...item, file: streamedPart(item.file.uri, item.file.name, item.file.type) }, options),
    [upload],
  );
  const afterSent = useCallback(
    (sent: WhatsAppFileSent) => {
      if (sent.why === "too_large") toast({ title: w.upload.sentAsDocument, icon: "file" });
      else if (sent.why === "format") toast({ title: w.upload.sentAsFile, icon: "file" });
    },
    [toast, w],
  );
  const queue = (files: OutgoingFile[], caption = "", asDocument = false, voice = false) => {
    const reply = replyTo?.id ?? null;
    setReplyTo(null);
    files.forEach((file, i) => {
      if (outgoingNote(file) === "too_large") {
        toast({ title: w.errors.tooLarge, icon: "x" });
        return;
      }
      startUpload(
        {
          accountId,
          chatId,
          file,
          // One caption for the lot goes with the first, as WhatsApp's.
          caption: i === 0 ? caption : "",
          replyToId: i === 0 ? reply : null,
          asDocument,
          voice,
        },
        sendFileNow,
        { onSent: afterSent, onFailed: failed },
      );
    });
    // Back to the latest: the new bubbles are there.
    list.current?.scrollToOffset({ offset: 0, animated: true });
  };

  const take = useWhatsAppTake({
    onBlocked: () => toast({ title: w.chat.micBlocked, icon: "x" }),
    onFull: () => {
      setRec("idle");
      void sendTake();
    },
  });
  // The mic, as WhatsApp's: held it records, let go it sends, slid left it drops, slid up it locks (`locked`: the
  // take goes on hands free, with delete and send). A hold's end that comes before the recorder started waits for it.
  const [rec, setRec] = useState<"idle" | "hold" | "locked">("idle");
  // While it records, the other side sees "recording audio…", told again as WhatsApp does.
  const recordingNow = take.recording;
  const takeMs = take.ms;
  useEffect(() => {
    if (recordingNow && takeMs >= 0) typingNow.current.recording();
  }, [recordingNow, takeMs]);
  const holdDx = useSharedValue(0);
  const holdDy = useSharedValue(0);
  const press = useRef<{ at: number; started: boolean; ended: "release" | "cancel" | "lock" | null } | null>(null);
  const endHold = (how: "release" | "cancel" | "lock") => {
    const now = press.current;
    if (!now) return;
    if (!now.started) {
      now.ended = how;
      return;
    }
    if (how === "lock") {
      haptics.medium();
      setRec("locked");
      return;
    }
    press.current = null;
    setRec("idle");
    typing.stopped();
    if (how === "cancel") {
      haptics.firm();
      void take.cancel();
      return;
    }
    if (Date.now() - now.at < TAP_MS) {
      void take.cancel();
      toast({ title: w.chat.holdToRecord, icon: "mic" });
      return;
    }
    void sendTake();
  };
  const hold = {
    onStart: () => {
      if (!connected || press.current) return;
      const now = { at: Date.now(), started: false, ended: null as "release" | "cancel" | "lock" | null };
      press.current = now;
      haptics.light();
      setRec("hold");
      setStickers(false);
      void take.start().then((ok) => {
        if (press.current !== now) return;
        if (!ok) {
          press.current = null;
          setRec("idle");
          return;
        }
        now.started = true;
        // Let go (or slid) while the recorder was still starting, the microphone question included: that was no
        // recording, only the hint is owed.
        if (now.ended === "release" || now.ended === "cancel") {
          press.current = null;
          setRec("idle");
          void take.cancel();
          if (now.ended === "release") toast({ title: w.chat.holdToRecord, icon: "mic" });
        } else if (now.ended === "lock") endHold("lock");
      });
    },
    onRelease: () => endHold("release"),
    onCancel: () => endHold("cancel"),
    onLock: () => endHold("lock"),
  };
  const dropLocked = () => {
    press.current = null;
    setRec("idle");
    typing.stopped();
    void take.cancel();
  };
  const sendLocked = () => {
    press.current = null;
    setRec("idle");
    typing.stopped();
    void sendTake();
  };

  const sendText = () => {
    const body = text.trim();
    if (!body || !connected) return;
    typing.stopped();
    setText("");
    const reply = replyTo;
    setReplyTo(null);
    void send
      .mutateAsync({
        chatId,
        text: body,
        replyToId: reply?.id ?? null,
        quote: reply,
        ...(canRetry ? { keepFailed: true } : {}),
      })
      .then(
        (res) => {
          if (res?.failed) toast({ title: res.uncertain ? w.tick.uncertain : res.error || w.tick.failed, icon: "x" });
        },
        (e) => failed(e),
      );
    list.current?.scrollToOffset({ offset: 0, animated: true });
  };
  const addEmoji = (emoji: string) => {
    setText((now) => now + emoji);
    typing.typing();
  };
  const eraseOne = () => setText((now) => withoutLast(now));
  async function sendTake() {
    const done = await take.stop();
    if (!done) {
      toast({ title: w.chat.tooShort, icon: "x" });
      return;
    }
    queue(
      [
        {
          uri: done.uri,
          name: "voice.m4a",
          type: "audio/mp4",
          size: null,
          kind: "audio",
          seconds: Math.round(done.ms / 1000),
          width: null,
          height: null,
        },
      ],
      "",
      false,
      true,
    );
  }

  // The pickers ask for what WhatsApp sends best: on an iPhone, a JPEG instead of a HEIC and an H.264 video instead of
  // HEVC (`compatible`), which the server would otherwise have to make.
  const pickMedia = async () => {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
      selectionLimit: PICK_MAX,
      orderedSelection: true,
      quality: 0.85,
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    });
    if (res.canceled || res.assets.length === 0) return;
    setPicked(res.assets.map((asset, i) => outgoingOf(asset, i)));
  };
  const shoot = async () => {
    const allowed = await ImagePicker.requestCameraPermissionsAsync();
    if (!allowed.granted) return;
    const res = await ImagePicker.launchCameraAsync({
      mediaTypes: ["images", "videos"],
      quality: 0.85,
      videoMaxDuration: 0,
    });
    const asset = res.canceled ? null : res.assets[0];
    if (asset) setPicked([outgoingOf(asset)]);
  };
  const pickFile = async (audio: boolean) => {
    const res = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: !audio,
      type: audio ? "audio/*" : "*/*",
    });
    if (res.canceled || res.assets.length === 0) return;
    // A document goes as a document (WhatsApp's own choice for anything picked there); an audio file as a voice
    // message would lose its name: it too goes as what it is.
    queue(res.assets.map((asset, i) => outgoingOf(asset, i, true)));
  };
  const choose = (choice: AttachChoice) => {
    if (!connected) return;
    if (choice === "camera") void shoot();
    else if (choice === "gallery") void pickMedia();
    else void pickFile(choice === "audio");
  };

  const title = chat ? chatTitle(chat, w) : "";
  const sub = chat ? (chat.group ? w.group : chat.name && chat.phone ? showPhone(chat.phone) : "") : "";
  const photo = chat?.photo === true ? ownFile((base) => whatsappPhotoUrl(orgId, accountId, chat, base) ?? "") : null;
  const complete = !query.hasNextPage;
  const phone = chat && !chat.group ? chat.phone : null;
  const quietMinutes = account?.agentStyle.quietMinutes ?? 60;
  // While the agent answers automatically here, the field held by the person says what writing does.
  const warn = focused && account?.agentMode !== "suggest" && agentStoppable(chat);
  const below = newBelow(messages, seenId);
  const latestInboundId = useMemo(
    () => messages.find((m) => !m.fromMe && m.status !== "failed")?.id ?? null,
    [messages],
  );
  const suggestion = chat?.suggestion ?? null;
  const suggestionBusy = sendSuggestion.isPending || dismissSuggestion.isPending;
  const suggestionAuthor = suggestion?.agentId ? dir.nameOf({ type: "agent", id: suggestion.agentId }) : "";
  const suggestionStale = Boolean(
    suggestion?.forMessageId && latestInboundId && latestInboundId !== suggestion.forMessageId,
  );

  // Reading further up: where the person stopped is remembered, so what arrives below is counted.
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const away = e.nativeEvent.contentOffset.y > AWAY;
    if (away && seenId === null) setSeenId(messages[0]?.id ?? null);
    else if (!away && seenId !== null) setSeenId(null);
  };
  const toLatest = () => {
    list.current?.scrollToOffset({ offset: 0, animated: true });
    setSeenId(null);
  };
  // A quote's tap goes to the message it answers, when it is loaded.
  const goTo = useCallback(
    (messageId: string) => {
      const index = rows.findIndex((row) =>
        row.type === "one" ? row.message.id === messageId : row.messages.some((m) => m.id === messageId),
      );
      if (index >= 0) list.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
    },
    [rows],
  );
  const openMedia = useCallback(
    (messageId: string) => openWhatsAppMedia(accountId, chatId, messageId),
    [accountId, chatId],
  );
  const startReply = useCallback((m: WhatsAppMessage) => {
    haptics.light();
    setReplyTo(quoteOf(m));
    input.current?.focus();
  }, []);
  const openMenu = useCallback((m: WhatsAppMessage) => {
    if (m.kind === "deleted") return;
    if (isLocalWhatsAppMessage(m) && !m.body) return;
    haptics.medium();
    setMenuFor(m);
  }, []);
  const onAction = (m: WhatsAppMessage, action: MessageAction) => {
    setMenuFor(null);
    if (action === "reply") startReply(m);
    else if (action === "copy") {
      void Clipboard.setStringAsync(m.body).then(() => toast({ title: w.menu.copied, icon: "check" }));
    } else if (action === "forward") setForwarding(m);
    else if (action === "delete") remove.mutate(m.id, { onError: failed });
  };
  const onReact = (m: WhatsAppMessage, emoji: string) => {
    setMenuFor(null);
    haptics.light();
    react.mutate({ messageId: m.id, emoji }, { onError: failed });
  };

  return (
    <View style={styles.screen}>
      <Stack.Screen options={{ headerShown: false, title }} />
      {/* The app's conversations' stage: the same soft lights, no texture. */}
      <ChatBackdrop />
      <View style={[styles.bar, { paddingTop: insets.top, borderBottomColor: colors.line }]}>
        <IconButton
          icon="back"
          label={t("mobile.common.back")}
          plate
          onPress={() => goBack(`/whatsapp/${accountId}`)}
        />
        {chat ? <WaPhoto id={chat.id} title={title} size={38} photo={photo} /> : null}
        <View style={styles.barText} accessible accessibilityRole="header">
          <RNText numberOfLines={1} style={[styles.barName, { color: wa.ink }]}>
            {title}
          </RNText>
          {sub ? (
            <RNText numberOfLines={1} style={[styles.barSub, { color: wa.sub }]}>
              {sub}
            </RNText>
          ) : null}
        </View>
        {group ? <GroupAutopilotButton orgId={orgId} chatId={chatId} /> : null}
        {phone ? (
          <Pressable
            onPress={() => openLink(`tel:+${phone}`)}
            accessibilityRole="button"
            accessibilityLabel={w.chat.call(title)}
            hitSlop={8}
            style={styles.barButton}
          >
            <WaGlyph name="phone" size={21} color={wa.ink} />
          </Pressable>
        ) : null}
      </View>
      <KeyboardAvoidingView behavior="padding" style={styles.screen}>
        {query.isLoading ? (
          <View style={styles.wait}>
            <ActivityIndicator color={wa.sub} />
          </View>
        ) : query.isError && !query.data ? (
          <View style={styles.wait}>
            <RNText style={[styles.waitText, { color: wa.sub }]}>{w.empty.failed}</RNText>
            <Button
              variant="secondary"
              size="sm"
              label={t("mobile.common.retry")}
              onPress={() => void query.refetch()}
            />
          </View>
        ) : messages.length === 0 && sending.length === 0 ? (
          <View style={styles.wait}>
            <Text variant="footnote" tone="faint" style={styles.day}>
              {w.empty.noMessages}
            </Text>
          </View>
        ) : (
          <FlatList
            ref={list}
            inverted
            data={rows}
            keyExtractor={(row) => (row.type === "one" ? whatsappMessageKey(row.message) : row.id)}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.list}
            onEndReachedThreshold={0.6}
            onEndReached={() => {
              if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
            }}
            onScroll={onScroll}
            scrollEventThrottle={64}
            initialNumToRender={14}
            maxToRenderPerBatch={10}
            windowSize={9}
            removeClippedSubviews={Platform.OS === "android"}
            onScrollToIndexFailed={(info) =>
              list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: true })
            }
            // Inverted: the header sits at the bottom, under the latest message, where WhatsApp shows what is going.
            ListHeaderComponent={
              sending.length > 0 ? (
                <View>
                  {[...sending].reverse().map((u) => (
                    <UploadBubble
                      key={u.id}
                      upload={u}
                      onCancel={() => cancelUpload(u.id)}
                      onRetry={() => retryUpload(u.id, { onSent: afterSent, onFailed: failed })}
                    />
                  ))}
                </View>
              ) : undefined
            }
            renderItem={({ item, index }) => {
              const newest = rowMessage(item);
              const day = startsDay(rowMessages, index, complete);
              // A run is one sender's messages in a row within a day: its first says who, its last has the cut corner.
              const { first, last } = runPlace(rowMessages, index, { group, me, complete });
              return (
                <View>
                  {day ? (
                    // The app's own day line: quiet words in the middle, no pill.
                    <Text variant="footnote" tone="faint" style={styles.day}>
                      {when.day(newest.at)}
                    </Text>
                  ) : null}
                  <Bubble
                    row={item}
                    accountId={accountId}
                    group={group}
                    first={first}
                    last={last}
                    me={me}
                    chat={chat ?? null}
                    title={title}
                    photo={photo}
                    onReply={startReply}
                    onMenu={openMenu}
                    onOpen={openMedia}
                    onQuote={goTo}
                  />
                  {item.type !== "album" && newest.fromMe && newest.status === "uncertain" ? (
                    <RNText style={[styles.failedText, { color: wa.danger }]} accessibilityLiveRegion="polite">
                      {w.tick.uncertain}
                    </RNText>
                  ) : null}
                  {item.type !== "album" && newest.fromMe && newest.status === "failed" ? (
                    <FailedLine
                      onRetry={
                        isLocalWhatsAppMessage(newest) && connected
                          ? () =>
                              void retryLocal(chatId, newest.id).then(
                                (res) => {
                                  if (res?.failed)
                                    toast({
                                      title: res.uncertain ? w.tick.uncertain : res.error || w.tick.failed,
                                      icon: "x",
                                    });
                                },
                                (e) => failed(e),
                              )
                          : !isLocalWhatsAppMessage(newest) && canRetry && newest.kind === "text" && connected
                            ? () => retry.mutate(newest.id, { onError: failed })
                            : undefined
                      }
                      busy={!isLocalWhatsAppMessage(newest) && retry.isPending && retry.variables === newest.id}
                      disabled={!isLocalWhatsAppMessage(newest) && retry.isPending}
                    />
                  ) : null}
                </View>
              );
            }}
            ListFooterComponent={
              query.isFetchingNextPage ? (
                <ActivityIndicator color={wa.sub} style={styles.older} />
              ) : complete && connected && !onMeta ? (
                // Everything kept here is on screen: the phone may still have what came before.
                <View style={styles.older}>
                  <Pressable
                    onPress={() =>
                      older.mutate(chatId, { onSuccess: () => toast({ title: w.askedPhone }), onError: failed })
                    }
                    disabled={older.isPending}
                    accessibilityRole="button"
                    hitSlop={8}
                  >
                    <Text variant="footnote" tone="muted" style={[styles.day, styles.askPhone]}>
                      {w.askPhone}
                    </Text>
                  </Pressable>
                </View>
              ) : undefined
            }
          />
        )}
        {seenId !== null ? <JumpButton count={below} onPress={toLatest} bottom={footH + 12} /> : null}
        <Animated.View style={[styles.bottom, foot]} onLayout={(e) => setFootH(e.nativeEvent.layout.height)}>
          {chat?.agent ? (
            <AgentStrip
              chat={chat}
              agentId={agentId}
              line={
                warn
                  ? w.chat.takeOver(agentName, quietMinutes)
                  : chat.agent === "on"
                    ? account?.agentMode === "suggest"
                      ? w.chat.stripSuggest(agentName)
                      : w.chat.strip(agentName)
                    : chat.agent === "quiet" && (chat.agentQuietUntil || chat.pausedUntil)
                      ? w.chat.stripQuiet(
                          agentName,
                          formatClock(i18n.language, (chat.agentQuietUntil || chat.pausedUntil) as string),
                        )
                      : chat.agent === "quiet"
                        ? w.chat.strip(agentName)
                        : chat.agent === "off"
                          ? w.chat.stripOff
                          : handedLine(chat.agentNote, w)
              }
              action={agentStoppable(chat) ? w.chat.stop : chat.agent === "off" ? w.chat.turnOn : w.agent.giveBack}
              busy={setAgent.isPending}
              onPress={() => {
                if (agentStoppable(chat) && chat.pausedUntil !== undefined) {
                  void pickOne({
                    title: w.pauseAi.title,
                    options: [
                      {
                        key: "60",
                        label: w.pauseAi.hour,
                        sub: w.pauseAi.hourLabel,
                        leading: { kind: "icon" as const, name: "clock" as const },
                      },
                      {
                        key: "720",
                        label: w.pauseAi.half,
                        sub: w.pauseAi.halfLabel,
                        leading: { kind: "icon" as const, name: "clock" as const },
                      },
                      {
                        key: "off",
                        label: w.pauseAi.off,
                        leading: { kind: "icon" as const, name: "x" as const },
                      },
                    ],
                  }).then((picked) => {
                    if (!picked) return;
                    setAgent.mutate(
                      { chatId, on: false, ...(picked !== "off" ? { pauseMinutes: Number(picked) } : {}) },
                      { onError: failed },
                    );
                  });
                } else {
                  setAgent.mutate({ chatId, on: !agentStoppable(chat) }, { onError: failed });
                }
              }}
              wa={wa}
            />
          ) : null}
          {suggestion ? (
            <View style={[styles.suggestionCard, { backgroundColor: wa.bar, borderColor: wa.stripEdge }]}>
              <View style={styles.suggestionHead}>
                <View style={styles.suggestionWho}>
                  {suggestion.agentId ? (
                    <Face who={{ type: "agent", id: suggestion.agentId }} size={18} live={false} />
                  ) : (
                    <Icon name="spark" size={16} color={wa.read} />
                  )}
                  <RNText numberOfLines={1} style={[styles.suggestionTitle, { color: wa.soft }]}>
                    {suggestionAuthor ? w.suggestion.titleFrom(suggestionAuthor) : w.suggestion.title}
                  </RNText>
                  {suggestionStale ? (
                    <RNText style={[styles.suggestionStale, { color: wa.danger }]}>{w.suggestion.stale}</RNText>
                  ) : null}
                </View>
                <Pressable
                  onPress={() => dismissSuggestion.mutate(chatId, { onError: failed })}
                  disabled={suggestionBusy}
                  accessibilityRole="button"
                  accessibilityLabel={w.suggestion.dismiss}
                  hitSlop={8}
                  style={styles.suggestionClose}
                >
                  <Icon name="x" size={16} color={wa.sub} />
                </Pressable>
              </View>
              <RNText numberOfLines={6} style={[styles.suggestionText, { color: wa.ink }]}>
                {suggestion.messages.join("\n\n")}
              </RNText>
              {suggestion.note.trim() ? (
                <RNText numberOfLines={2} style={[styles.suggestionNote, { color: wa.sub }]}>
                  {suggestion.note}
                </RNText>
              ) : null}
              <View style={styles.suggestionActions}>
                <Pressable
                  onPress={() => {
                    if (!connected || suggestionBusy) return;
                    sendSuggestion.mutate(
                      { chatId, suggestionId: suggestion.id, ...(canRetry ? { keepFailed: true } : {}) },
                      {
                        onSuccess: (res) => {
                          if (res.failed)
                            toast({ title: res.uncertain ? w.tick.uncertain : res.error || w.tick.failed, icon: "x" });
                        },
                        onError: (e) => {
                          failed(e);
                          if (e instanceof ApiError && e.code === "whatsapp.suggestion_stale") {
                            void qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) });
                          }
                        },
                      },
                    );
                  }}
                  disabled={!connected || suggestionBusy}
                  accessibilityRole="button"
                  accessibilityLabel={w.suggestion.send}
                  style={({ pressed }) => [
                    styles.stripButton,
                    { backgroundColor: wa.green, opacity: !connected || suggestionBusy ? 0.5 : pressed ? 0.85 : 1 },
                  ]}
                >
                  <RNText style={[styles.stripButtonText, { color: wa.onGreen }]}>
                    {sendSuggestion.isPending ? w.suggestion.sending : w.suggestion.send}
                  </RNText>
                </Pressable>
                <Pressable
                  onPress={() => {
                    if (suggestionBusy) return;
                    const draft = suggestion.messages.join("\n\n");
                    setText(draft);
                    dismissSuggestion.mutate(chatId, { onError: failed });
                    setTimeout(() => input.current?.focus(), 60);
                  }}
                  disabled={suggestionBusy}
                  accessibilityRole="button"
                  accessibilityLabel={w.suggestion.edit}
                  style={({ pressed }) => [
                    styles.stripButton,
                    { backgroundColor: wa.stripButton, opacity: suggestionBusy ? 0.5 : pressed ? 0.85 : 1 },
                  ]}
                >
                  <RNText style={[styles.stripButtonText, { color: wa.stripButtonInk }]}>{w.suggestion.edit}</RNText>
                </Pressable>
              </View>
            </View>
          ) : null}
          {replyTo && connected ? <ReplyBar quote={replyTo} other={title} onCancel={() => setReplyTo(null)} /> : null}
          {connected ? (
            // One glass pill, as the app's own field (docs/adr/doug-0057-redesign-vidro-celular.md): "+", the words, the
            // smiley and the camera, and at its end the mic or send in the green glass. Recording, the pill is the
            // strip: the small red dot, the clock and the microphone's live wave in lime.
            <View style={[styles.pill, rim.rim, { borderWidth: rim.rimWidth }]}>
              <Glass liquid style={styles.pillGlass} />
              {rec === "idle" ? (
                <>
                  <Pressable
                    onPress={() => {
                      input.current?.blur();
                      setStickers(false);
                      setAttach(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={w.attach.title}
                    hitSlop={6}
                    style={styles.side}
                  >
                    <WaGlyph name="plus" size={22} color={colors.ink2} />
                  </Pressable>
                  {/* In a view: on the web the pill's glass, a positioned layer, would paint over a bare field. */}
                  <View style={styles.inputBox}>
                    <TextInput
                      ref={input}
                      value={text}
                      onChangeText={(next) => {
                        setText(next);
                        if (next) typing.typing();
                        else typing.stopped();
                      }}
                      onFocus={() => {
                        setFocused(true);
                        setStickers(false);
                      }}
                      onBlur={() => setFocused(false)}
                      placeholder={w.composer.placeholder}
                      placeholderTextColor={colors.faint}
                      multiline
                      // One line at first on the web too (its text area starts at two rows).
                      {...(Platform.OS === "web" ? ({ rows: 1 } as object) : null)}
                      style={[styles.input, { color: colors.ink }]}
                      accessibilityLabel={w.composer.placeholder}
                    />
                  </View>
                  <Pressable
                    onPress={() => {
                      // Open, the smiley is the keyboard: back to writing, as in WhatsApp.
                      if (stickers) {
                        setStickers(false);
                        input.current?.focus();
                        return;
                      }
                      input.current?.blur();
                      setStickers(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={
                      stickers ? w.chat.keyboard : onMeta ? w.chat.emoji : `${w.chat.emoji}, ${w.chat.stickers}`
                    }
                    accessibilityState={{ expanded: stickers }}
                    hitSlop={6}
                    style={styles.side}
                  >
                    <WaGlyph name={stickers ? "keyboard" : "smile"} size={21} color={colors.muted} />
                  </Pressable>
                  {text.trim() ? null : (
                    <Pressable
                      onPress={() => void shoot()}
                      accessibilityRole="button"
                      accessibilityLabel={w.chat.camera}
                      hitSlop={6}
                      style={styles.side}
                    >
                      <WaGlyph name="camera" size={21} color={colors.muted} />
                    </Pressable>
                  )}
                </>
              ) : (
                <View style={styles.strip2} accessibilityLiveRegion="polite" accessibilityLabel={w.chat.recording}>
                  {rec === "locked" ? (
                    <GlassRound
                      label={w.chat.deleteTake}
                      onPress={dropLocked}
                      icon="trash"
                      ink={colors.danger}
                      scheme={scheme}
                    />
                  ) : null}
                  <View style={styles.lead}>
                    <RecordingDot />
                    <Text variant="subhead" style={[styles.recClock, { color: colors.ink }]} numberOfLines={1}>
                      {clockOf(take.ms / 1000)}
                    </Text>
                  </View>
                  <View style={styles.liveWave}>
                    <LiveWave levels={take.levels} />
                  </View>
                  {rec === "hold" ? (
                    <SlideHint dx={holdDx} reach={110}>
                      <Icon name="left" size={14} color={colors.muted} />
                      <Text variant="footnote" tone="muted" numberOfLines={1}>
                        {w.chat.slideCancel}
                      </Text>
                    </SlideHint>
                  ) : null}
                </View>
              )}
              <View style={styles.micWrap}>
                {rec === "hold" ? <LockPill dy={holdDy} /> : null}
                {rec === "locked" ? (
                  <RoundButton glyph="send" label={w.chat.sendTake} onPress={sendLocked} />
                ) : text.trim() && rec === "idle" ? (
                  <RoundButton glyph="send" label={w.chat.send} onPress={sendText} />
                ) : (
                  // The same mic from the first touch to the last: the hold's gesture lives on it.
                  <MicButton
                    label={`${w.chat.record}. ${w.chat.holdToRecord}`}
                    holding={rec === "hold"}
                    hold={hold}
                    dx={holdDx}
                    dy={holdDy}
                  />
                )}
              </View>
            </View>
          ) : (
            <RNText style={[styles.offline, { color: wa.sub }]}>{account ? w.composer.offline : ""}</RNText>
          )}
          {stickers && connected && rec === "idle" ? (
            <ExpressionPanel
              accountId={accountId}
              chatId={chatId}
              onEmoji={addEmoji}
              onErase={eraseOne}
              onSent={() => setStickers(false)}
              stickersAllowed={!onMeta}
            />
          ) : null}
        </Animated.View>
      </KeyboardAvoidingView>
      <AttachSheet open={attach} onClose={() => setAttach(false)} onChoose={choose} />
      <MediaPreview
        files={picked}
        onClose={() => setPicked(null)}
        onSend={(files, caption, asDocument) => {
          setPicked(null);
          queue(files, caption, asDocument);
        }}
      />
      <MessageMenu
        message={menuFor}
        onClose={() => setMenuFor(null)}
        onReact={onReact}
        onAction={onAction}
        allowDelete={!onMeta}
      />
      <ForwardSheet
        accountId={accountId}
        message={forwarding}
        busy={forward.isPending}
        onClose={() => setForwarding(null)}
        onSend={(chatIds) => {
          const m = forwarding;
          if (!m) return;
          forward.mutate(
            { messageId: m.id, chatIds },
            {
              onSuccess: (done) => {
                setForwarding(null);
                toast({ title: w.forward.sent(done.chatIds.length), icon: "check" });
              },
              onError: failed,
            },
          );
        }}
      />
    </View>
  );
}

/** Why a message didn't leave, right below its bubble, with a tap to send it again when only words failed. */
function FailedLine({ onRetry, busy, disabled }: { onRetry?: () => void; busy: boolean; disabled: boolean }) {
  const w = useWhatsAppWords();
  const wa = useWa();
  return (
    <View style={styles.failed} accessibilityLiveRegion="polite">
      <RNText style={[styles.failedText, { color: wa.danger }]}>{w.tick.failed}</RNText>
      {onRetry ? (
        <Pressable
          onPress={onRetry}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityState={{ disabled, busy }}
          hitSlop={12}
          style={({ pressed }) => (pressed || disabled ? styles.pressed : null)}
        >
          <RNText style={[styles.failedText, styles.link, { color: wa.ink }]}>
            {busy ? w.retryingSend : w.retrySend}
          </RNText>
        </Pressable>
      ) : null}
    </View>
  );
}

/** One row as WhatsApp's bubble: a message, or an album of photos and videos. */
const Bubble = memo(function Bubble({
  row,
  accountId,
  group,
  first,
  last,
  me,
  chat,
  title,
  photo,
  onReply,
  onMenu,
  onOpen,
  onQuote,
}: {
  row: ChatRow;
  accountId: string;
  group: boolean;
  /** The first of a run: it has the room over it and says who the run is from (a group's sender, who wrote ours). */
  first: boolean;
  /** The last of a run: its corner on the speaker's side is cut, as the app's own bubbles. */
  last: boolean;
  me: string | null;
  chat: WhatsAppChat | null;
  title: string;
  photo: { uri: string; headers?: Record<string, string> } | null;
  onReply: (m: WhatsAppMessage) => void;
  onMenu: (m: WhatsAppMessage) => void;
  onOpen: (messageId: string) => void;
  onQuote: (messageId: string) => void;
}) {
  const w = useWhatsAppWords();
  const wa = useWa();
  const { i18n } = useTranslation();
  const dir = useDirectory();
  const m = rowMessage(row);
  const [gone, setGone] = useState(false);
  const mine = m.fromMe;
  const album = row.type === "album";
  const shape = album ? "album" : gone ? "row" : mediaKindOf(m) === "video" && m.file ? "video" : fileShape(m);
  const { colors, scheme } = useTheme();
  // The redesign's glass: mine #232524 with its rim in dark, pale bronze glass in light; theirs the neutral glass.
  const glass = bubbleGlass(scheme, mine);
  const meta = (mine ? glass.stamp : null) ?? colors.muted;
  // Who wrote it in the app, when it wasn't the person reading: the agent by its name, or a colleague.
  const writer = writerOf(m, me);
  const author = writer ? dir.nameOf(writer) || (writer.type === "agent" ? w.chat.theAi : "") : "";
  const sender = mine ? author || w.you : group ? m.senderName || showPhone(m.senderPhone) || w.unknown : title;
  const clock = formatClock(i18n.language, m.at);
  const reactions = m.reactions ?? [];
  const tickStatus = m.local === "pending" ? "sending" : m.status;
  const local = isLocalWhatsAppMessage(m);
  const stamp = (
    <View style={styles.stamp} accessible accessibilityLabel={[clock, mine ? w.tick[tickStatus] : ""].join(" ")}>
      <RNText style={[styles.clock, { color: meta }]}>{clock}</RNText>
      {mine ? <WaTicks status={tickStatus} color={meta} read={wa.read} failed={wa.danger} /> : null}
    </View>
  );
  const menu = () => onMenu(m);
  const pill = reactions.length > 0 ? <ReactionPill reactions={reactions} mine={mine} onPress={menu} /> : null;
  // The run's first message says who it is from: a group's sender by name, ours by who wrote it in the app.
  const named = first && group && !mine;
  const from = named
    ? m.senderName || showPhone(m.senderPhone) || w.unknown
    : first && mine && author
      ? w.sentBy(author)
      : "";
  const fromLine = (place: StyleProp<TextStyle>) =>
    from ? (
      <RNText
        numberOfLines={1}
        style={[named ? styles.who : styles.by, place, { color: named ? colors.ink : colors.muted }]}
      >
        {from}
      </RNText>
    ) : null;
  if (shape === "sticker") {
    return (
      <SwipeToReply onReply={() => onReply(m)} enabled={m.kind !== "deleted" && !local}>
        <Pressable
          onLongPress={menu}
          delayLongPress={320}
          style={[
            styles.row,
            mine ? styles.rowMine : null,
            first ? styles.rowFirst : null,
            reactions.length > 0 ? styles.rowReacted : null,
          ]}
        >
          {from ? (
            // A sticker has no bubble to write in: who it is from stands on a plate over it, as its time under it.
            <View style={[styles.stickerFrom, { backgroundColor: glass.base }]}>{fromLine(styles.onPlate)}</View>
          ) : null}
          <StickerPicture message={m} accountId={accountId} />
          <View style={[styles.stickerStamp, { backgroundColor: glass.base }]}>{stamp}</View>
          {pill}
        </Pressable>
      </SwipeToReply>
    );
  }
  const media = shape === "picture" || shape === "video" || shape === "album";
  const bare = media && !m.body && !m.quote;
  // Room for the time and ticks at the end of the last line, as WhatsApp leaves it: an invisible copy of them.
  const room = (
    <RNText style={styles.room} accessible={false}>
      {` ${clock}${mine ? "   " : ""}`}
    </RNText>
  );
  const whiteStamp = (
    <View style={styles.stamp}>
      <RNText style={[styles.clock, { color: "#FFFFFF" }]}>{clock}</RNText>
      {mine ? <WaTicks status={tickStatus} color="#FFFFFF" read="#D97706" failed="#FFFFFF" /> : null}
    </View>
  );
  return (
    <SwipeToReply onReply={() => onReply(m)} enabled={m.kind !== "deleted" && !local}>
      <Pressable
        onLongPress={menu}
        delayLongPress={320}
        // Its words, quote, pictures and files are each their own element; the menu rides on the words.
        accessible={false}
        style={[
          styles.row,
          mine ? styles.rowMine : null,
          first ? styles.rowFirst : null,
          reactions.length > 0 ? styles.rowReacted : null,
        ]}
      >
        <View
          style={[
            styles.bubble,
            shape === "audio" ? styles.bubbleVoice : null,
            media ? styles.bubbleMedia : null,
            { backgroundColor: glass.base, ...glass.look.rim, borderWidth: glass.look.rimWidth },
            last ? (mine ? styles.cutMine : styles.cutTheirs) : null,
          ]}
        >
          {fromLine(media ? styles.mediaPad : null)}
          {m.quote ? (
            <View style={media ? styles.mediaQuote : null}>
              <QuoteBlock quote={m.quote} other={title} onPress={() => onQuote(m.quote?.id as string)} />
            </View>
          ) : null}
          {row.type === "album" ? (
            <AlbumGrid messages={row.messages} accountId={accountId} onOpen={onOpen} onLongPress={onMenu} />
          ) : null}
          {shape === "picture" ? (
            <PictureBubble
              message={m}
              accountId={accountId}
              onOpen={() => onOpen(m.id)}
              onLongPress={menu}
              onGone={() => setGone(true)}
            />
          ) : null}
          {shape === "video" ? (
            <VideoBubble message={m} accountId={accountId} onOpen={() => onOpen(m.id)} onLongPress={menu} />
          ) : null}
          {shape === "audio" ? (
            <VoiceNote
              message={m}
              accountId={accountId}
              face={!mine && chat ? <WaPhoto id={chat.id} title={title} size={34} photo={photo} /> : null}
              stamp={stamp}
              who={sender}
            />
          ) : null}
          {shape === "row" ? <FileRow message={m} gone={gone} /> : null}
          {m.kind === "deleted" ? (
            <RNText style={[styles.words, styles.gone, { color: wa.sub }]}>
              {w.kind.deleted}
              {room}
            </RNText>
          ) : null}
          {m.body ? (
            <Words
              text={m.body}
              style={[styles.words, { color: wa.ink }, media ? styles.caption : null]}
              hint={w.reply.swipe}
              actions={spokenActions([{ name: "longpress", label: w.menu.open, run: menu }])}
            >
              {room}
            </Words>
          ) : shape === "row" ? (
            <RNText style={styles.words}>{room}</RNText>
          ) : null}
          {shape === "audio" ? null : (
            <View style={[styles.stampAt, bare ? [styles.stampOver, { backgroundColor: "rgba(10,10,10,0.5)" }] : null]}>
              {bare ? whiteStamp : stamp}
            </View>
          )}
        </View>
        {pill}
      </Pressable>
    </SwipeToReply>
  );
});

/** A sticker, loaded with the session; one WhatsApp no longer has turns into a row that says so. */
function StickerPicture({ message: m, accountId }: { message: WhatsAppMessage; accountId: string }) {
  const orgId = useOrgId();
  const w = useWhatsAppWords();
  const [gone, setGone] = useState(false);
  const source = useMemo(
    () => ownFile((base) => whatsappFileUrl(orgId, accountId, m.id, base)),
    [orgId, accountId, m.id],
  );
  if (gone) return <FileRow message={m} gone />;
  return (
    <Image
      source={source}
      recyclingKey={m.id}
      style={{ width: STICKER, height: STICKER }}
      contentFit="contain"
      accessibilityLabel={w.kind.sticker}
      onError={() => setGone(true)}
    />
  );
}

/** The round button at the pill's end in the green glass: send once there are words, or a locked take. */
function RoundButton({ glyph, label, onPress }: { glyph: "mic" | "send"; label: string; onPress: () => void }) {
  const { scheme } = useTheme();
  const green = glassLook(scheme, "green");
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.round, glassBox(green, 20), { opacity: pressed ? 0.85 : 1 }]}
    >
      <GlassFill look={green} />
      <View style={styles.glyph}>
        <WaGlyph name={glyph} size={19} weight={2} color={green.ink} />
      </View>
    </Pressable>
  );
}

/** Where the number's agent stands here, by its name, with the one action that changes it. */
function AgentStrip({
  chat,
  agentId,
  line,
  action,
  busy,
  onPress,
  wa,
}: {
  chat: WhatsAppChat;
  agentId: string | null;
  line: string;
  action: string;
  busy: boolean;
  onPress: () => void;
  wa: WaColors;
}) {
  return (
    <View
      style={[styles.strip, { backgroundColor: wa.bar, borderColor: wa.stripEdge }]}
      accessibilityLiveRegion="polite"
    >
      {agentId && chat.agent !== "person" ? <Face who={{ type: "agent", id: agentId }} size={20} live={false} /> : null}
      <RNText style={[styles.stripText, { color: wa.soft }]}>{line}</RNText>
      <Pressable
        onPress={onPress}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={action}
        hitSlop={{ top: 7, bottom: 7 }}
        style={({ pressed }) => [
          styles.stripButton,
          { backgroundColor: wa.stripButton, opacity: busy ? 0.6 : pressed ? 0.85 : 1 },
        ]}
      >
        <RNText style={[styles.stripButtonText, { color: wa.stripButtonInk }]}>{action}</RNText>
      </Pressable>
    </View>
  );
}

/** Any other file: its kind's icon, its name, and where it opens. */
function FileRow({ message: m, gone = false }: { message: WhatsAppMessage; gone?: boolean }) {
  const w = useWhatsAppWords();
  const wa = useWa();
  const kind = m.kind in w.kind ? (m.kind as keyof WhatsAppWords["kind"]) : "other";
  const name = m.media?.fileName || w.kind[kind];
  return (
    <View style={[styles.file, { backgroundColor: wa.quoteFill }]}>
      <Icon name={KIND_ICONS[m.kind] ?? "message"} size={22} color={wa.soft} />
      <View style={styles.fileText}>
        <RNText numberOfLines={2} style={[styles.fileName, { color: wa.ink }]}>
          {name}
        </RNText>
        {m.media ? (
          <RNText style={[styles.fileSub, { color: m.fromMe ? wa.metaOut : wa.sub }]}>
            {gone ? w.fileGone : w.fileOnPhone}
          </RNText>
        ) : null}
      </View>
    </View>
  );
}

/**
 * A message's words with its addresses underlined in the lime that reads as words; a tap opens them as every link of
 * the app does (`openLink`: a site with its own app in that app, Google Maps in its app or Apple Maps, any other page in
 * the app's browser, the mail and the phone in the system's), a long press copies them. Words with
 * no address stay selectable; with one they aren't, as a selectable text takes the taps meant for its links on iOS.
 */
function Words({
  text,
  style,
  hint,
  actions,
  children,
}: {
  text: string;
  style: StyleProp<TextStyle>;
  /** The message's menu, offered to a screen reader on its words (`spokenActions`). */
  hint?: string;
  actions?: ReturnType<typeof spokenActions>;
  children: React.ReactNode;
}) {
  const wa = useWa();
  const w = useWhatsAppWords();
  const toast = useToast();
  const parts = useMemo(() => linkParts(text), [text]);
  const linked = parts.some((part) => part.href);
  return (
    <RNText selectable={!linked} style={style} accessibilityHint={hint} {...actions}>
      {parts.map((part, i) =>
        part.href ? (
          <RNText
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed text, by position
            key={i}
            accessibilityRole="link"
            onPress={() => openLink(part.href as string)}
            onLongPress={() => {
              haptics.light();
              void Clipboard.setStringAsync(part.text).then(() => toast({ title: w.chat.linkCopied, icon: "check" }));
            }}
            style={[styles.link, { color: wa.read }]}
          >
            {part.text}
          </RNText>
        ) : (
          part.text
        ),
      )}
      {children}
    </RNText>
  );
}

const styles = StyleSheet.create({
  glyph: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  screen: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingBottom: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  barText: { flex: 1, minWidth: 0 },
  barName: { fontFamily: WA_FONT.s, fontSize: 16, lineHeight: 20 },
  barSub: { fontFamily: WA_FONT.r, fontSize: 12.5, lineHeight: 16 },
  barButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  wait: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
  waitText: { fontFamily: WA_FONT.r, fontSize: 15, textAlign: "center" },
  list: { paddingHorizontal: 10, paddingVertical: 8 },
  // The app's day line (`ChatScreen`'s `day`): centered quiet words, no pill.
  day: { alignSelf: "center", textAlign: "center", fontWeight: "600", marginTop: 14, marginBottom: 6 },
  askPhone: { textDecorationLine: "underline", marginTop: 4 },
  older: { alignItems: "center", paddingVertical: 8 },
  row: { alignItems: "flex-start", marginTop: 3, paddingLeft: 6 },
  rowMine: { alignItems: "flex-end", paddingLeft: 0, paddingRight: 6 },
  rowFirst: { marginTop: 6 },
  rowReacted: { marginBottom: 16 },
  bubble: {
    maxWidth: "79%",
    paddingTop: 8,
    paddingBottom: 8,
    paddingLeft: 13,
    paddingRight: 12,
    borderRadius: RADIUS,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  bubbleVoice: { width: "80%", paddingTop: 4, paddingBottom: 6, paddingLeft: 6 },
  bubbleMedia: { padding: 3, paddingTop: 3, paddingBottom: 3, paddingLeft: 3, paddingRight: 3 },
  mediaPad: { paddingHorizontal: 6, paddingTop: 3 },
  mediaQuote: { marginBottom: 0 },
  cutMine: { borderBottomRightRadius: CUT },
  cutTheirs: { borderBottomLeftRadius: CUT },
  who: { fontFamily: WA_FONT.s, fontSize: 13, lineHeight: 18, marginBottom: 1 },
  by: { fontFamily: WA_FONT.s, fontSize: 12.5, lineHeight: 17, marginBottom: 2 },
  words: { fontFamily: WA_FONT.r, fontSize: 15.5, lineHeight: 21 },
  caption: { paddingHorizontal: 6, paddingTop: 5, paddingBottom: 3 },
  // Not `transparent`: Android draws a fully transparent text in its default color (the chat's `stampRoom`).
  room: { fontFamily: WA_FONT.r, fontSize: 11.5, color: "rgba(0,0,0,0.004)" },
  gone: { fontStyle: "italic" },
  link: { textDecorationLine: "underline" },
  pressed: { opacity: 0.85 },
  failed: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
    paddingHorizontal: 16,
  },
  failedText: { fontFamily: WA_FONT.m, fontSize: 13, lineHeight: 18 },
  stampAt: { position: "absolute", right: 12, bottom: 7 },
  stampOver: { right: 8, bottom: 8, borderRadius: 8, paddingHorizontal: 5, paddingVertical: 1 },
  stamp: { flexDirection: "row", alignItems: "center", gap: 3 },
  stickerStamp: { borderRadius: 8, paddingHorizontal: 6, paddingVertical: 2, marginTop: 2 },
  // The stamp's plate, over the sticker; no wider than a bubble.
  stickerFrom: { maxWidth: "79%", borderRadius: 8, paddingHorizontal: 6, paddingVertical: 2, marginBottom: 2 },
  onPlate: { marginBottom: 0 },
  clock: { fontFamily: WA_FONT.r, fontSize: 11.5, fontVariant: ["tabular-nums"] },
  file: { flexDirection: "row", alignItems: "center", gap: 10, padding: 8, borderRadius: 6, marginBottom: 2 },
  fileText: { flexShrink: 1, gap: 2 },
  fileName: { fontFamily: WA_FONT.m, fontSize: 14.5 },
  fileSub: { fontFamily: WA_FONT.r, fontSize: 12 },
  bottom: { paddingHorizontal: 8, paddingTop: 8, gap: 8 },
  strip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 44,
    paddingVertical: 6,
    paddingLeft: 12,
    paddingRight: 6,
    marginHorizontal: 2,
    borderRadius: 12,
    borderWidth: 1,
  },
  stripText: { flex: 1, fontFamily: WA_FONT.r, fontSize: 13.5, lineHeight: 18 },
  stripButton: { height: 32, paddingHorizontal: 12, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  stripButtonText: { fontFamily: WA_FONT.s, fontSize: 13 },
  suggestionCard: {
    marginHorizontal: 2,
    padding: 12,
    borderRadius: 14,
    borderWidth: 1,
    gap: 8,
  },
  suggestionHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  suggestionWho: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" },
  suggestionTitle: { fontFamily: WA_FONT.s, fontSize: 12.5 },
  suggestionStale: { fontFamily: WA_FONT.m, fontSize: 11.5 },
  suggestionClose: { width: 28, height: 28, alignItems: "center", justifyContent: "center" },
  suggestionText: { fontFamily: WA_FONT.r, fontSize: 14.5, lineHeight: 20 },
  suggestionNote: { fontFamily: WA_FONT.r, fontSize: 12, lineHeight: 16 },
  suggestionActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  pill: {
    minHeight: 56,
    borderRadius: 28,
    borderCurve: "continuous",
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 2,
    padding: 7,
  },
  pillGlass: { ...StyleSheet.absoluteFill, borderRadius: 27 },
  side: { width: 40, height: 42, alignItems: "center", justifyContent: "center" },
  micWrap: { width: 42, height: 42, alignItems: "center", justifyContent: "center" },
  strip2: { flex: 1, minWidth: 0, minHeight: 42, flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 6 },
  lead: { flexDirection: "row", alignItems: "center", gap: 7 },
  liveWave: { flex: 1, minWidth: 0, height: 42, flexDirection: "row", alignItems: "center" },
  inputBox: { flex: 1, minWidth: 0 },
  input: {
    fontFamily: WA_FONT.r,
    fontSize: 16,
    lineHeight: 21,
    maxHeight: 120,
    minHeight: 42,
    paddingTop: 10,
    paddingBottom: 10,
    paddingHorizontal: 4,
  },
  recClock: { fontVariant: ["tabular-nums"], fontWeight: "600" },
  round: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  offline: { fontFamily: WA_FONT.r, fontSize: 14, textAlign: "center", paddingVertical: 16 },
});
