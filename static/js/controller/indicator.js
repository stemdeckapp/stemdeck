// The controller icon in the Studio footer (#1152, decision D5).
//
// Shown only once a controller is switched on, so it costs nothing for people
// who never use one. Lit while a controller is connected, blinking on
// activity, red when a switched-on controller cannot be opened (in use by
// another app). Click: MIDI Learn ("ctl:learn"). Right-click or a long press:
// Settings, Controllers ("ctl:settings"). learn.js and controllersSettings.js
// listen for those, so this module knows neither.

import { t } from "../i18n.js";

const BLINK_MS = 120;
const LONG_PRESS_MS = 600;

export function initControllerIndicator(hub) {
  const el = document.getElementById("ctl-indicator");
  if (!el) return;
  let blink = null;

  function render() {
    const s = hub.state();
    const on = s.devices.filter((d) => d.enabled);
    el.classList.toggle("hidden", on.length === 0);
    const connected = on.some((d) => d.connected);
    const error = on.some((d) => d.error === "in-use");
    el.classList.toggle("connected", connected && !error);
    el.classList.toggle("error", error);
    const state = error ? t("controllers.indicator.inUse")
      : connected ? t("controllers.indicator.connected") : t("controllers.indicator.notConnected");
    const label = `${t("controllers.indicator.title")}. ${state}`;
    el.setAttribute("aria-label", label);
    el.title = label;
  }

  hub.onChange(render);
  hub.onActivity(() => {
    el.classList.add("activity");
    clearTimeout(blink);
    blink = setTimeout(() => el.classList.remove("activity"), BLINK_MS);
  });

  const fire = (name) => document.dispatchEvent(new CustomEvent(name));
  let pressTimer = null;
  let longPressed = false;
  el.addEventListener("pointerdown", () => {
    longPressed = false;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      longPressed = true;
      fire("ctl:settings");
    }, LONG_PRESS_MS);
  });
  const cancel = () => clearTimeout(pressTimer);
  el.addEventListener("pointerup", cancel);
  el.addEventListener("pointerleave", cancel);
  el.addEventListener("click", () => {
    if (longPressed) {
      longPressed = false;
      return;
    }
    fire("ctl:learn");
  });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    cancel();
    fire("ctl:settings");
  });
  render();
}
