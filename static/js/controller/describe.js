// Words for a binding, shared by the Controllers pane and MIDI Learn (#1153, #1154):
// which message it answers ("CC 7, channel 1") and how it reads it ("Fader or
// knob", "Encoder, two's complement", "Button, toggle"). Channels are stored 0
// to 15 and shown 1 to 16, here only (bindings.channelLabel).

import { t } from "../i18n.js";
import { channelLabel } from "./bindings.js";

export function describeMessage(source) {
  const ch = channelLabel(source?.channel ?? 0);
  const n = source?.number;
  switch (source?.type) {
    case "cc":
      return t("controllers.msg.cc", { n, ch });
    case "cc14":
      return t("controllers.msg.cc14", { n, lsb: Number(n) + 32, ch });
    case "note":
      return t("controllers.msg.note", { n, ch });
    case "pitchbend":
      return t("controllers.msg.pitchbend", { ch });
    case "nrpn":
      return t("controllers.msg.nrpn", { n, ch });
    case "rpn":
      return t("controllers.msg.rpn", { n, ch });
    case "chanat":
      return t("controllers.msg.chanat", { ch });
    case "polyat":
      return t("controllers.msg.polyat", { n, ch });
    default:
      return t("controllers.binding.unknown");
  }
}

const ENCODER_KEY = {
  "relative-twos": "controllers.kind.encoderTwos",
  "relative-signmag": "controllers.kind.encoderSignmag",
  "relative-offset64": "controllers.kind.encoderOffset64",
};
const BUTTON_KEY = {
  "toggle-on-press": "controllers.kind.buttonToggle",
  "toggle-every": "controllers.kind.buttonEvery",
  momentary: "controllers.kind.buttonHold",
  trigger: "controllers.kind.button",
};

export function describeKind(binding) {
  const s = binding?.source || {};
  if (s.encoding === "button") return t(BUTTON_KEY[binding.button?.mode] || "controllers.kind.button");
  if (s.encoding === "absolute") return t("controllers.kind.fader");
  if ((s.type === "nrpn" || s.type === "rpn") && ENCODER_KEY[s.encoding]) return t("controllers.kind.encoderSteps");
  if (ENCODER_KEY[s.encoding]) return t(ENCODER_KEY[s.encoding]);
  return t("controllers.binding.unknown");
}

/** A raw event as the activity list shows it. */
export function describeEvent(ev) {
  const ch = channelLabel(ev.channel ?? 0);
  switch (ev.type) {
    case "noteon":
    case "noteoff":
      return `${t("controllers.msg.note", { n: ev.number, ch })}: ${ev.value}`;
    case "cc":
      return `${t("controllers.msg.cc", { n: ev.number, ch })}: ${ev.value}`;
    case "pitchbend":
      return `${t("controllers.msg.pitchbend", { ch })}: ${ev.value}`;
    case "chanat":
      return `${t("controllers.msg.chanat", { ch })}: ${ev.value}`;
    case "polyat":
      return `${t("controllers.msg.polyat", { n: ev.number, ch })}: ${ev.value}`;
    case "program":
      return t("controllers.msg.program", { n: ev.number, ch });
    default:
      return "";
  }
}
