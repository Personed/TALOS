import { useArtifact, useMediaOverview } from "@talos/client";
import { formatBytes } from "@talos/client/lib/files";
import { keepWhole } from "@talos/client/lib/format";
import { Image } from "expo-image";
import { StatusBar } from "expo-status-bar";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ActivityIndicator,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { ScrollView } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Button,
  Icon,
  type IconName,
  PressScale,
  SCREEN_X,
  Sheet,
  Text,
  ToastHost,
  useReducedMotion,
  useToast,
} from "@/ui";
import { usePaidMediaOn } from "../media-gen/logic";
import { openNewMedia } from "../media-gen/nav";
import { ModelLogo } from "../media-gen/parts";
import { Face } from "../shared/Face";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";
import { copyText, goBack } from "../shared/parts";
import { savedAt, useFileActions, useSavedWhen } from "./actions";
import { decodeFileList, fileInfo, generationFacts, makeParams, pageStep, type ViewerMake, viewerMakes } from "./logic";
import { pictureCopy, thumbSource, useLightPicture } from "./source";
import { tellViewerPlace } from "./viewer-place";
import { ZoomableImage } from "./ZoomableImage";

/**
 * A message's pictures, full screen, as the web's gallery (docs/adr/doug-0011): the picture's own colors blurred behind
 * it; who sent it, when and its size, "2 de 4" and × on top; pinch and double tap to zoom, swipe or ‹ › between the
 * pictures, drag down to close; at the foot a glass bar of icons (Variar, Editar, Virar vídeo where Mídia is on, Enviar,
 * the details, ⋯), Salvar em Fotos as the one wide button, and the message's pictures in a strip. The details (the
 * request, model, format, length, cost) are a sheet. A tap hides and shows the bars.
 */
export function ImageViewer({
  files: rawFiles,
  at,
  from,
}: {
  files: string | string[] | undefined;
  at: string | undefined;
  /** The stack it opened from, told where the person stops. */
  from?: string | undefined;
}) {
  return (
    // Toasts show inside the modal (the app's host sits under it).
    <ToastHost>
      <Viewer rawFiles={rawFiles} at={at} from={from} />
    </ToastHost>
  );
}

const WHITE = "#fff";
const DIM = "rgba(255,255,255,0.6)";
const PLATE = "rgba(255,255,255,0.14)";
/** The glass bar's fill and rim: opaque enough to read over any picture's colors. */
const BAR = "rgba(18,20,18,0.82)";
const RIM = "rgba(255,255,255,0.12)";
/** The strip's tiles. */
const THUMB = 48;
/** The bar's icon buttons: 44, a thumb's reach. */
const ACT = 44;
/** ‹ and ›'s plate: they sit on the picture itself, and a white chevron on a light plate vanishes on a light picture. */
const SCRIM = "rgba(0,0,0,0.45)";
/** The round buttons over the picture. */
const ROUND = 44;

function Viewer({
  rawFiles,
  at,
  from,
}: {
  rawFiles: string | string[] | undefined;
  at: string | undefined;
  from: string | undefined;
}) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const dir = useDirectory();
  const savedWhen = useSavedWhen();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const reduced = useReducedMotion();
  const pager = useRef<ScrollViewInstance>(null);
  const files = decodeFileList(rawFiles);
  const first = Math.min(Math.max(Number(at) || 0, 0), Math.max(files.length - 1, 0));
  const [index, setIndex] = useState(first);
  const [zoomed, setZoomed] = useState(false);
  const [chrome, setChrome] = useState(true);
  const drag = useSharedValue(0);
  const current = files[index];
  const detail = useArtifact(orgId, current?.id ?? null, current?.version).data;
  const actions = useFileActions(detail);
  const mediaOn = usePaidMediaOn();
  const [details, setDetails] = useState(false);
  const close = () => goBack();
  useEffect(() => {
    if (from) tellViewerPlace(from, index);
  }, [from, index]);

  const onPage = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const i = Math.round(e.nativeEvent.contentOffset.x / width);
    if (i !== index && i >= 0 && i < files.length) setIndex(i);
  };
  const prev = pageStep(index, -1, files.length);
  const next = pageStep(index, 1, files.length);
  // The side buttons and the strip: the pager slides there (at once with reduced motion), as a swipe would.
  const turn = (to: number | null) => {
    if (to === null) return;
    setIndex(to);
    pager.current?.scrollTo({ x: to * width, y: 0, animated: !reduced });
  };

  const backdrop = useAnimatedStyle(() => ({
    opacity: 1 - Math.min(Math.abs(drag.value) / (height * 0.6), 0.85),
  }));

  const info = detail ? fileInfo(detail) : null;
  const author = detail ? dir.nameOf(detail.createdBy) : "";
  const place = files.length > 1 ? t("mobile.files.place", { index: index + 1, count: files.length }) : "";
  const sub = detail
    ? [savedWhen(savedAt(detail)), info && info.size !== null ? formatBytes(i18n.language, info.size) : ""]
        .filter(Boolean)
        .map(keepWhole)
        .join(" · ")
    : "";
  const makes = detail ? viewerMakes(detail, mediaOn) : [];
  // Mídia's form, the viewer closed first: the person goes on from there, and Back leads to the conversation.
  const make = (what: ViewerMake) => {
    if (!detail) return;
    const params = makeParams(what, detail);
    close();
    openNewMedia(params);
  };
  const MAKE: Record<ViewerMake, { icon: IconName; label: string }> = {
    vary: { icon: "repeat", label: t("mediaGen.viewerVary") },
    edit: { icon: "pen", label: t("mediaGen.viewerEdit") },
    video: { icon: "play", label: t("mediaGen.viewerToVideo") },
  };

  return (
    <View style={styles.screen}>
      <StatusBar style="light" hidden={!chrome} animated />
      <Animated.View style={[StyleSheet.absoluteFill, styles.black, backdrop]}>
        {/* The picture's own colors, blurred and dimmed behind it, as the web's `.lightbox__ground`. */}
        {current ? <Ground id={current.id} version={current.version} /> : null}
      </Animated.View>
      <ScrollView
        ref={pager}
        horizontal
        pagingEnabled
        scrollEnabled={!zoomed && files.length > 1}
        showsHorizontalScrollIndicator={false}
        contentOffset={{ x: first * width, y: 0 }}
        onMomentumScrollEnd={onPage}
        style={StyleSheet.absoluteFill}
      >
        {files.map((f, i) => (
          <Page
            key={`${f.id}@${f.version ?? ""}`}
            id={f.id}
            {...(f.version !== undefined ? { version: f.version } : {})}
            width={width}
            height={height}
            drag={drag}
            near={Math.abs(i - index) <= 1}
            onZoomChange={setZoomed}
            onTap={() => setChrome((v) => !v)}
            onDismiss={close}
          />
        ))}
      </ScrollView>

      <Chrome visible={chrome} drag={drag} style={[styles.top, { paddingTop: insets.top + 8 }]}>
        {/* Who sent it and when, beside the count and ×: the name wraps, never cut. The file's name is the screen
            reader's, as the web's dialog title. */}
        <View style={styles.who} accessible accessibilityLabel={[info?.name, author, sub].filter(Boolean).join(", ")}>
          {detail ? <Face who={detail.createdBy} size={28} live={false} /> : null}
          <View style={styles.whoText}>
            <Text variant="subhead" style={[styles.bold, { color: WHITE }]} numberOfLines={2}>
              {author}
            </Text>
            {sub ? (
              <Text variant="footnote" style={{ color: DIM }}>
                {sub}
              </Text>
            ) : null}
          </View>
        </View>
        {place ? (
          <View style={styles.place}>
            <Text variant="footnote" style={[styles.bold, { color: WHITE }]}>
              {keepWhole(place)}
            </Text>
          </View>
        ) : null}
        <Round icon="x" label={t("mobile.common.close")} onPress={close} />
      </Chrome>

      {/* Gone while zoomed, as the swipe is: the fingers move the picture then. */}
      {files.length > 1 ? (
        <Chrome visible={chrome && !zoomed} drag={drag} style={[styles.sides, { top: height / 2 - ROUND / 2 }]}>
          {prev !== null ? (
            <View style={[styles.side, { left: insets.left + 12 }]}>
              <Round icon="left" label={t("mobile.files.previous")} plate={SCRIM} onPress={() => turn(prev)} />
            </View>
          ) : null}
          {next !== null ? (
            <View style={[styles.side, { right: insets.right + 12 }]}>
              <Round icon="right" label={t("mobile.files.next")} plate={SCRIM} onPress={() => turn(next)} />
            </View>
          ) : null}
        </Chrome>
      ) : null}

      <Chrome visible={chrome} drag={drag} style={[styles.bottom, { paddingBottom: insets.bottom + 12 }]}>
        <View style={styles.bar} accessibilityRole="toolbar" accessibilityLabel={t("mediaGen.viewerActions")}>
          {makes.map((m) => (
            <Act key={m} icon={MAKE[m].icon} label={MAKE[m].label} disabled={!detail} onPress={() => make(m)} />
          ))}
          <Act
            icon="share"
            label={t("mobile.files.send")}
            busy={actions.busy === "share"}
            disabled={!detail}
            onPress={actions.share}
          />
          <Act icon="info" label={t("mediaGen.viewerDetails")} disabled={!detail} onPress={() => setDetails(true)} />
          <Act icon="more" label={t("mobile.files.more")} disabled={!detail} onPress={() => actions.more(false)} />
        </View>
        <View style={styles.save}>
          <Button
            variant="primary"
            wide
            label={t("mobile.files.savePhotos")}
            loading={actions.busy === "photos"}
            disabled={!detail}
            onPress={actions.savePhotos}
          />
        </View>
        {files.length > 1 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.strip}
            accessibilityLabel={t("mediaGen.viewerStrip")}
          >
            {files.map((f, i) => (
              <Thumb
                key={`${f.id}@${f.version ?? ""}`}
                id={f.id}
                current={i === index}
                label={t("mobile.files.place", { index: i + 1, count: files.length })}
                onPress={() => turn(i)}
              />
            ))}
          </ScrollView>
        ) : null}
      </Chrome>

      <Sheet open={details} onClose={() => setDetails(false)}>
        {detail ? <Details detail={detail} name={info?.name ?? detail.title} /> : null}
      </Sheet>
    </View>
  );
}

/** The picture's small copy behind it, blurred to its colors and dimmed, so the bars read on any picture. */
function Ground({ id, version }: { id: string; version?: number | undefined }) {
  const orgId = useOrgId();
  const copy = pictureCopy(orgId, id, "tile", version);
  return (
    <>
      <Image
        source={{ uri: copy.uri, headers: copy.headers, cacheKey: copy.cacheKey }}
        style={StyleSheet.absoluteFill}
        contentFit="cover"
        blurRadius={60}
        transition={180}
        accessible={false}
      />
      <View style={[StyleSheet.absoluteFill, styles.dim]} />
    </>
  );
}

/** One of the message's pictures in the strip: the one on screen ringed in the green. */
function Thumb({ id, current, label, onPress }: { id: string; current: boolean; label: string; onPress: () => void }) {
  const orgId = useOrgId();
  const c = useColors();
  const src = thumbSource(orgId, id);
  return (
    <PressScale
      to={0.92}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: current }}
      style={[styles.thumb, { borderColor: current ? c.green : "transparent" }]}
    >
      <Image
        source={{ uri: src.uri, headers: src.headers }}
        style={[styles.thumbImg, { opacity: current ? 1 : 0.6 }]}
        contentFit="cover"
        accessible={false}
      />
    </PressScale>
  );
}

/** The details sheet: the request (copied with one tap), then the model, format, length and cost Mídia used. */
function Details({ detail, name }: { detail: NonNullable<ReturnType<typeof useArtifact>["data"]>; name: string }) {
  const { t, i18n } = useTranslation();
  const orgId = useOrgId();
  const toast = useToast();
  const g = detail.generation ?? null;
  const models = useMediaOverview(orgId, Boolean(g)).data?.models;
  const model = g ? models?.find((m) => m.id === g.model) : undefined;
  const facts = g ? generationFacts(g, model?.label ?? null) : [];
  const label = { model: "viewerModel", format: "viewerFormat", length: "viewerLength", cost: "viewerCost" } as const;
  const copy = () =>
    g &&
    void copyText(g.prompt).then((ok) =>
      toast(
        ok ? { title: t("mediaGen.viewerPromptCopied"), icon: "copy" } : { title: t("mobile.app.failed"), icon: "x" },
      ),
    );
  return (
    <View style={styles.details}>
      <Text variant="title2">{name}</Text>
      {g ? (
        <>
          <View style={styles.section}>
            <View style={styles.eyebrowRow}>
              <Text variant="footnote" tone="muted" style={styles.bold}>
                {t("mediaGen.viewerPrompt")}
              </Text>
              <PressScale
                to={0.9}
                onPress={copy}
                accessibilityRole="button"
                accessibilityLabel={t("mediaGen.viewerCopyPrompt")}
                hitSlop={10}
              >
                <Icon name="copy" size={18} />
              </PressScale>
            </View>
            <Text variant="body" selectable>
              {g.prompt}
            </Text>
          </View>
          <View style={styles.section}>
            {facts.map((f) => (
              <View key={f.key} style={styles.fact}>
                <Text variant="body" tone="muted" style={styles.factKey}>
                  {t(`mediaGen.${label[f.key]}`)}
                </Text>
                <View style={styles.factValue}>
                  {f.key === "model" && model ? (
                    <ModelLogo id={model.id} label={model.label} brand={model.brand} />
                  ) : null}
                  <Text variant="body" style={styles.factText}>
                    {f.key === "length"
                      ? t("mediaGen.secondsValue", { count: Number(f.value) })
                      : f.key === "cost"
                        ? t("mediaGen.credits", {
                            count: Number(f.value),
                            formatted: Number(f.value).toLocaleString(i18n.language),
                          })
                        : String(f.value)}
                  </Text>
                </View>
              </View>
            ))}
          </View>
        </>
      ) : (
        <Text variant="body" tone="muted">
          {t("mediaGen.viewerNotGenerated")}
        </Text>
      )}
    </View>
  );
}

function Page({
  id,
  version,
  width,
  height,
  drag,
  near,
  onZoomChange,
  onTap,
  onDismiss,
}: {
  id: string;
  version?: number;
  width: number;
  height: number;
  drag: SharedValue<number>;
  /** Only the pictures next to the one on screen load. */
  near: boolean;
  onZoomChange: (z: boolean) => void;
  onTap: () => void;
  onDismiss: () => void;
}) {
  const orgId = useOrgId();
  // The viewer's copy (2048 px): enough for a phone's screen at 3x, a fraction of a camera's original.
  const picture = useLightPicture(orgId, near ? id : null, version, "view");
  return (
    <View style={{ width, height, alignItems: "center", justifyContent: "center" }}>
      {picture.source ? (
        <ZoomableImage
          uri={picture.source.uri}
          headers={picture.source.headers}
          cacheKey={picture.source.cacheKey}
          onError={() => void picture.fail()}
          width={width}
          height={height}
          drag={drag}
          onZoomChange={onZoomChange}
          onTap={onTap}
          onDismiss={onDismiss}
        />
      ) : picture.isError ? (
        <Icon name="image" size={30} color={DIM} />
      ) : (
        <ActivityIndicator color={WHITE} />
      )}
    </View>
  );
}

/** The bars: fade with a tap, and while the picture is dragged away. */
function Chrome({
  visible,
  drag,
  style,
  children,
}: {
  visible: boolean;
  drag: SharedValue<number>;
  style: object[];
  children: ReactNode;
}) {
  const shown = useSharedValue(1);
  useEffect(() => {
    shown.value = withTiming(visible ? 1 : 0, { duration: 180 });
  }, [visible, shown]);
  const anim = useAnimatedStyle(() => ({
    opacity: shown.value * (1 - Math.min(Math.abs(drag.value) / 80, 1)),
  }));
  return (
    <Animated.View pointerEvents={visible ? "box-none" : "none"} style={[...style, anim]}>
      {children}
    </Animated.View>
  );
}

function Round({
  icon,
  label,
  onPress,
  disabled = false,
  plate = PLATE,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  plate?: string;
}) {
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      style={[styles.round, { backgroundColor: plate }]}
      contentStyle={styles.center}
    >
      <Icon name={icon} size={20} color={WHITE} />
    </PressScale>
  );
}

/** One of the glass bar's icon buttons: the icon alone, its name for the screen reader. */
function Act({
  icon,
  label,
  onPress,
  busy = false,
  disabled = false,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled }}
      style={styles.act}
      contentStyle={styles.center}
    >
      {busy ? <ActivityIndicator color={WHITE} /> : <Icon name={icon} size={22} color={WHITE} />}
    </PressScale>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "transparent" },
  black: { backgroundColor: "#000" },
  dim: { backgroundColor: "rgba(0,0,0,0.55)" },
  top: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: SCREEN_X,
    paddingBottom: 8,
  },
  who: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  whoText: { flex: 1, gap: 2 },
  place: { paddingHorizontal: 12, height: 32, borderRadius: 16, justifyContent: "center", backgroundColor: PLATE },
  bold: { fontWeight: "600" },
  round: { width: ROUND, height: ROUND, borderRadius: ROUND / 2 },
  center: { alignItems: "center", justifyContent: "center" },
  sides: { position: "absolute", left: 0, right: 0, height: ROUND },
  side: { position: "absolute", top: 0 },
  bottom: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: SCREEN_X, gap: 12 },
  bar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignSelf: "center",
    width: "100%",
    maxWidth: 420,
    padding: 4,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: RIM,
    backgroundColor: BAR,
  },
  act: { width: ACT, height: ACT, borderRadius: 12 },
  save: { alignSelf: "center", width: "100%", maxWidth: 420 },
  strip: { gap: 8, paddingHorizontal: 2, alignItems: "center", flexGrow: 1, justifyContent: "center" },
  thumb: { width: THUMB + 4, height: THUMB + 4, borderRadius: 10, borderWidth: 2, padding: 0, overflow: "hidden" },
  thumbImg: { width: THUMB, height: THUMB, borderRadius: 8 },
  details: { gap: 16, paddingHorizontal: SCREEN_X, paddingBottom: 16 },
  section: { gap: 4 },
  eyebrowRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  fact: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 36 },
  factKey: { width: 96 },
  factValue: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  factText: { flexShrink: 1 },
});
