import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { memo } from "react";
import { Text as RNText, StyleSheet } from "react-native";
import Svg, { Path } from "react-native-svg";
import { DB_FONTES } from "@/brand/tokens";
import { useTheme } from "@/ui/theme";
import { initialsOf, toneOf } from "./rules";

/*
 * The WhatsApp screens' look (docs/adr/doug-0001-whatsapp-numbers.md; addendum of docs/adr/doug-0034-whatsapp-files.md,
 * 2026-11-21): WhatsApp's behaviors (ticks, reactions, swipe to reply, albums, the media viewer) in the redesign's own
 * conversation (docs/adr/doug-0057-redesign-vidro-celular.md): the app's stage behind it, its glass bubbles without
 * tails, its day lines; near black or ice, silver, and the brand's lime for what is ours and what acts. No WhatsApp
 * green, teal, blue or doodled wall: those are its brand, not ours. No blur or shadow per row: a bubble's glass is a
 * static fill, rim and sheen, so a long conversation scrolls at full speed.
 */

export interface WaColors {
  /** The list's ground and the screen's under the wall. */
  bg: string;
  /** The conversation's bar and the strip above its field. */
  bar: string;
  line: string;
  ink: string;
  /** Secondary words (times, last lines): 4.5:1 on `bg` and on a received bubble. */
  sub: string;
  /** Icons and quieter words a step up from `sub`. */
  soft: string;
  /** The brand's lime: the send and mic buttons, unread counts, a voice message nobody played. */
  green: string;
  /** Words on `green`. */
  onGreen: string;
  /** The search, the filters and the message field. */
  field: string;
  chosen: string;
  chosenInk: string;
  wall: string;
  doodle: string;
  doodleOpacity: number;
  bubbleIn: string;
  bubbleOut: string;
  /** A bubble's hairline rim (glass edge), drawn as a border. */
  bubbleInEdge: string;
  bubbleOutEdge: string;
  /** Time and ticks inside a sent bubble. */
  metaOut: string;
  /** "Sent by …" inside a sent bubble. */
  byOut: string;
  /** Read ticks and links: the lime that reads as words (`verdeTexto`). */
  read: string;
  dayFill: string;
  dayInk: string;
  stripEdge: string;
  /** The strip's button: light on dark, as the app's own secondary pill. */
  stripButton: string;
  stripButtonInk: string;
  /** A voice message's played bars. */
  played: string;
  danger: string;
  /** A quoted message's block inside a bubble, and its bar. */
  quoteFill: string;
  quoteBar: string;
  /** The dim behind a long press's menu and the media viewer's ground. */
  scrim: string;
}

const DARK: WaColors = {
  bg: "#050505",
  bar: "#18181B",
  line: "#27272A",
  ink: "#FAFAFA",
  sub: "#A1A1AA",
  soft: "#D4D4D8",
  green: "#D97706",
  onGreen: "#050505",
  field: "#18181B",
  chosen: "rgba(217, 119, 6, 0.14)",
  chosenInk: "#F59E0B",
  wall: "#050505",
  doodle: "#FFFFFF",
  doodleOpacity: 0.035,
  bubbleIn: "#27272A",
  bubbleOut: "#352410",
  bubbleInEdge: "rgba(255, 255, 255, 0.07)",
  bubbleOutEdge: "rgba(251, 191, 36, 0.2)",
  metaOut: "#FBBF24",
  byOut: "#F59E0B",
  read: "#D97706",
  dayFill: "#18181B",
  dayInk: "#A1A1AA",
  stripEdge: "#27272A",
  stripButton: "#FAFAFA",
  stripButtonInk: "#050505",
  played: "#D97706",
  danger: "#F2555A",
  quoteFill: "rgba(255, 255, 255, 0.06)",
  quoteBar: "#D97706",
  scrim: "rgba(0, 0, 0, 0.72)",
};

const LIGHT: WaColors = {
  bg: "#FAFAFA",
  bar: "#FFFFFF",
  line: "#E4E4E7",
  ink: "#09090B",
  sub: "#52525B",
  soft: "#71717A",
  green: "#D97706",
  onGreen: "#050505",
  field: "#F4F4F5",
  chosen: "rgba(217, 119, 6, 0.18)",
  chosenInk: "#050505",
  wall: "#F4F4F5",
  doodle: "#71717A",
  doodleOpacity: 0.06,
  bubbleIn: "#FFFFFF",
  bubbleOut: "#F8E7C9",
  bubbleInEdge: "rgba(9, 9, 11, 0.06)",
  bubbleOutEdge: "rgba(180, 83, 9, 0.22)",
  metaOut: "#92400E",
  byOut: "#B45309",
  read: "#B45309",
  dayFill: "#FFFFFF",
  dayInk: "#52525B",
  stripEdge: "#E4E4E7",
  stripButton: "#09090B",
  stripButtonInk: "#FFFFFF",
  played: "#B45309",
  danger: "#C42B30",
  quoteFill: "rgba(9, 9, 11, 0.05)",
  quoteBar: "#B45309",
  scrim: "rgba(9, 9, 11, 0.55)",
};

/** The WhatsApp colors for the app's scheme. */
export function useWa(): WaColors {
  return useTheme().scheme === "dark" ? DARK : LIGHT;
}

/** The fonts the screens use, by weight. */
export const WA_FONT = {
  r: DB_FONTES.texto400,
  m: DB_FONTES.texto500,
  s: DB_FONTES.texto600,
  b: DB_FONTES.texto700,
} as const;

/**
 * A photo with no picture: the initials on one of these silvers, fading to the dark (the brand has no other colors:
 * docs/adr/doug-0057-redesign-vidro-celular.md, rule 7).
 */
const TONES = ["#5E6460", "#6E7470", "#4F5552", "#7A807B", "#575D59", "#686E69", "#474C49", "#737974"];

/** A contact's photo: the picture WhatsApp has, or the initials on a tone that is always theirs. */
export const WaPhoto = memo(function WaPhoto({
  id,
  title,
  size,
  photo,
}: {
  id: string;
  title: string;
  size: number;
  photo: { uri: string; headers?: Record<string, string> } | null;
}) {
  const round = { width: size, height: size, borderRadius: size / 2 };
  if (photo) return <Image source={photo} style={round} contentFit="cover" accessibilityIgnoresInvertColors />;
  return (
    <LinearGradient
      colors={[toneOf(id, TONES), "#1A2329"]}
      start={{ x: 0.25, y: 0 }}
      end={{ x: 0.85, y: 1.1 }}
      style={[round, styles.center]}
    >
      <RNText
        allowFontScaling={false}
        style={{ fontFamily: WA_FONT.s, fontSize: Math.round(size * 0.33), color: "#FFFFFF" }}
      >
        {initialsOf(title)}
      </RNText>
    </LinearGradient>
  );
});

/** The line glyphs WhatsApp's bar and field use that the app's own set doesn't have (24-point grid). */
const GLYPHS = {
  clip: "m19 11.5-7.4 7.4a4.5 4.5 0 0 1-6.4-6.4l7.8-7.8a3 3 0 0 1 4.2 4.2l-7.6 7.6a1.5 1.5 0 0 1-2.1-2.1l7-7",
  camera:
    "M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1.5-2h6l1.5 2h2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5zM15.5 13a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0",
  smile: "M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0M8.5 14a4 4 0 0 0 7 0M9 9.5h.01M15 9.5h.01",
  mic: "M12 3.5a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0v-5a3 3 0 0 1 3-3M6 11.5a6 6 0 0 0 12 0M12 17.5V20",
  phone:
    "M6.5 4h3l1.5 4-2 1.3a10 10 0 0 0 5.7 5.7L16 13l4 1.5v3a2 2 0 0 1-2.2 2A15.5 15.5 0 0 1 4.5 6.2 2 2 0 0 1 6.5 4z",
  plus: "M12 5v14M5 12h14",
  sliders:
    "M4 7.5h8.5M17.5 7.5H20M4 16.5h2.5M11.5 16.5H20M17.5 7.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0M11.5 16.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0",
  search: "M17.5 11a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0m2.5 9-4.2-4.2",
  down: "m7 10 5 5 5-5",
  play: "M7 5.5v13l11-6.5z",
  playBox:
    "M7 5h10a3.5 3.5 0 0 1 3.5 3.5v7A3.5 3.5 0 0 1 17 19H7a3.5 3.5 0 0 1-3.5-3.5v-7A3.5 3.5 0 0 1 7 5m3.5 4.5v5l4-2.5z",
  pause: "M8 5.5v13M16 5.5v13",
  trash: "M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12",
  send: "M4 12 20 4l-4 16-4-7z",
  file: "M7 3.5h6l4.5 4.5v11.5a1 1 0 0 1-1 1h-9.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1M13 3.5V8h4.5",
  lock: "M7.5 11V8a4.5 4.5 0 0 1 9 0v3M6.5 11h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1",
  up: "m7 14 5-5 5 5",
  left: "m14 7-5 5 5 5",
  keyboard:
    "M4.5 6.5h15a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1M7 10h.01M10 10h.01M13 10h.01M16 10h.01M8 14h8",
  erase: "M9 5.5h10a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5H9L3.5 12zM11.5 9.5l5 5M16.5 9.5l-5 5",
  close: "M6 6l12 12M18 6 6 18",
  /** Filled: the voice player's play and pause, as WhatsApp's solid ones. */
  playSolid: "M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5A.8.8 0 0 0 8 5.2",
  pauseSolid: "M7 5h3v14H7zM14 5h3v14h-3z",
  reply: "M10 8 5 12.5l5 4.5M5.5 12.5H14a5 5 0 0 1 5 5V19",
  forward: "M14 8l5 4.5-5 4.5M18.5 12.5H10a5 5 0 0 0-5 5V19",
  copy: "M9 9h9.5a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1M16 9V5.5a1 1 0 0 0-1-1H5.5a1 1 0 0 0-1 1V15a1 1 0 0 0 1 1H8",
  gallery:
    "M5.5 4.5h13a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1M4.5 15.5l4.5-4.5 4 4 2.5-2.5 4 4M15 8.5h.01",
  headphones:
    "M4.5 17v-4a7.5 7.5 0 0 1 15 0v4M4.5 14.5h2a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1zM19.5 14.5h-2a1 1 0 0 0-1 1v3a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1z",
  expand: "M14 4.5h5.5V10M10 19.5H4.5V14M19.5 4.5 13.5 10.5M4.5 19.5l6-6",
  check: "m5 12.5 4.5 4.5L19 7.5",
  clock: "M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0M12 8v4l2.5 1.8",
  failed: "M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0M12 8v4.5M12 15.5h.01",
} as const;

export type WaGlyphName = keyof typeof GLYPHS;

/** One of the glyphs above, stroked in `color`. */
export function WaGlyph({
  name,
  size = 22,
  color,
  weight = 1.6,
  fill,
}: {
  name: WaGlyphName;
  size?: number;
  color: string;
  weight?: number;
  fill?: string;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24">
      <Path
        d={GLYPHS[name]}
        stroke={color}
        strokeWidth={weight}
        strokeLinecap="round"
        strokeLinejoin="round"
        fill={fill ?? "none"}
      />
    </Svg>
  );
}

/** The ticks, as WhatsApp's: clock (sending), one (sent), two (delivered), two in the brand's lime (read); a "!" for one that didn't go. */
export function WaTicks({
  status,
  color,
  read,
  failed = color,
}: {
  status: string;
  color: string;
  read: string;
  failed?: string;
}) {
  if (status === "received") return null;
  if (status === "failed" || status === "uncertain")
    return <WaGlyph name="failed" size={14} color={failed} weight={2} />;
  if (status === "sending") return <WaGlyph name="clock" size={14} color={color} weight={1.8} />;
  const two = status !== "sent";
  return (
    <Svg width={17} height={11} viewBox="0 0 18 12">
      <Path
        d={two ? "M1 6.5 4.5 10 11 2.5M7.5 9.5l.6.6L15 2.5" : "M3 6.5 6.5 10 13 2.5"}
        fill="none"
        stroke={status === "read" ? read : color}
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

/** WhatsApp's own mark (the number picker), in its green: a third party's product shows its logo (rule 22). */
export function WhatsAppMark({ size = 20 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" accessibilityElementsHidden importantForAccessibility="no">
      <Path
        fill="#25D366"
        d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"
      />
    </Svg>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
});
