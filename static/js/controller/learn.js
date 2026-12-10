// MIDI Learn (#1154): "this knob moves that fader", without knowing MIDI numbers.
//
// An overlay on the Studio, built like the Guide: Settings is a modal dialog,
// so Learn cannot run inside it; the person has to reach the Studio's own
// controls. While Learn is on (body.ctl-learn):
// - every control with a data-ctl-target whose target can be used now is
//   outlined, with a badge naming its current binding and a button to remove it;
// - clicks, presses and drags on the page are taken (no mute toggles, no
//   play), the way the Guide takes them;
// - every MIDI event comes here first (hub.tap), so moving a fader during
//   Learn does not change a lane (appFocus.js also stops the bindings).
// Two orders work: click a control, then move the hardware; or move the
// hardware, then click within PENDING_MS.
//
// Keyboard: Tab moves between the outlined controls, Enter or Space selects,
// Esc leaves. The pill and the toast are aria-live.
//
// The pill and the toast sit in a dock at the bottom of the window, and the
// Studio is shorter by the dock's height while Learn is on, so the pill never
// covers a control it asks the person to click (#1251). What gets through to
// the page (view chrome, the wheel's scrolling) is learnInput.js.

import { t } from "../i18n.js";
import { GESTURE_MAX_MS, GESTURE_QUIET_MS, bindingFor, classifyGesture, resolveDirection } from "./learnClassify.js";
import { sameControl } from "./bindings.js";
import { newId } from "./mappingSchema.js";
import { resolveTarget, listTargets } from "./targets.js";
import { targetLabel } from "./studioTargets.js";
import { describeMessage } from "./describe.js";
import { LEARN_CONTROL, learnPasses, learnWheel } from "./learnInput.js";

/** How long a received gesture waits for a click on the control it is for. */
export const PENDING_MS = 5000;
const TOAST_MS = 8000;
/** The dock's height, on the root element; controllers.css takes it off the Studio. */
const DOCK_VAR = "--ctl-learn-h";
// The boxes whose size moves a control on screen: the library (folding it
// moves the Studio sideways), the Studio column, the lanes and the footer
// (a bar hidden above them moves them up). Badges follow these.
const LAYOUT_BOXES = ["#catalogPanel", ".daw-main-col", ".daw-content", ".daw-footer"];

const REASON_KEY = {
  needsContinuous: "controllers.learn.needsContinuous",
  needsEncoder: "controllers.learn.needsEncoder",
  needsButton: "controllers.learn.needsButton",
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

function button(cls, text) {
  const b = el("button", cls, text);
  b.type = "button";
  return b;
}

/** The light a learned button shows: the same message it sends, 127 lit, 0 dark. */
function feedbackFor(source) {
  if (source.encoding !== "button") return null;
  return { type: source.type === "note" ? "note" : "cc", channel: source.channel, number: source.number, on: 127, off: 0 };
}

export function initLearn(hub) {
  let on = false;
  let selected = null; // target id
  let pending = null; // { control, deviceId, at }
  let asking = null; // { asked, deviceId }
  let conflict = null; // { binding, deviceId, same }
  let gesture = null; // { deviceId, events, quiet, max }
  let untap = null;
  let pill = null;
  let pillText = null;
  let pillActions = null;
  let toast = null;
  let toastTimer = null;
  let badgeLayer = null;
  let dock = null;
  let layoutObserver = null;
  const decorated = new Set();
  const badges = new Map(); // control element -> badge element

  function deviceName(deviceId) {
    return hub.store.document.devices?.[deviceId]?.name || "";
  }

  function enabledDevices() {
    return Object.entries(hub.store.document.devices || {}).filter(([, d]) => d.enabled);
  }

  // ── The pill ──
  function say(text, actions = []) {
    if (!pill) return;
    pillText.textContent = text;
    pillActions.replaceChildren(...actions);
    relayout();
  }

  function idleText() {
    return t("controllers.learn.pill");
  }

  function buildPill() {
    pill = el("div", "ctl-learn-pill");
    pill.setAttribute("role", "status");
    pill.setAttribute("aria-live", "polite");
    pillText = el("span", "ctl-learn-text");
    pillActions = el("span", "ctl-learn-actions");
    const chips = el("span", "ctl-learn-chips");
    for (const target of listTargets("studio")) {
      if (target.element?.() || !target.available()) continue;
      const chip = button("ctl-learn-chip", target.label());
      chip.dataset.ctlTarget = target.id;
      chips.append(chip);
    }
    const done = button("ctl-learn-done", t("controllers.learn.done"));
    done.addEventListener("click", stop);
    pill.append(pillText, pillActions, chips, done);
    dock = el("div", "ctl-learn-dock");
    dock.append(pill);
    document.body.append(dock);
  }

  // ── The dock's room ──
  // The dock's height changes with what the pill says, with the toast, and
  // with the window's width (the pill wraps onto more lines when narrow), so
  // it is measured every time rather than assumed. It includes the gaps above
  // and below the pill.
  function reserve() {
    if (!dock) return;
    const h = Math.ceil(dock.getBoundingClientRect().height);
    document.documentElement.style.setProperty(DOCK_VAR, `${h}px`);
  }

  /** Make room for the dock, then put the badges back on their controls. */
  function relayout() {
    if (!on) return;
    reserve();
    placeBadges();
  }

  // A ResizeObserver catches every change of size, a sidebar sliding shut
  // included. Without one (an old webview), say(), the toast and a window
  // resize still call relayout(), which keeps the dock's room right; only the
  // badges can then lag a layout change until the next of those.
  function watchLayout() {
    if (typeof ResizeObserver !== "function") return;
    layoutObserver = new ResizeObserver(relayout);
    layoutObserver.observe(dock);
    for (const sel of LAYOUT_BOXES) {
      const box = document.querySelector(sel);
      if (box) layoutObserver.observe(box);
    }
  }

  // ── Outlines and badges ──
  function bindingsOf(targetId) {
    const out = [];
    for (const [deviceId, d] of enabledDevices()) {
      for (const b of d.bindings || []) if (b.target === targetId) out.push({ deviceId, binding: b });
    }
    return out;
  }

  // Badges sit in a layer of their own over the page, never inside a control:
  // a button inside a button would pass its click on to the control.
  function placeBadges() {
    for (const [node, badge] of badges) {
      const r = node.getBoundingClientRect();
      badge.style.left = `${Math.round(r.right - 4)}px`;
      badge.style.top = `${Math.round(r.top - 8)}px`;
      badge.hidden = !(r.width && r.height);
    }
  }

  function decorate() {
    for (const node of decorated) {
      node.classList.remove("ctl-learn-target", "ctl-learn-selected");
      if (node.dataset.ctlTabindex) {
        node.removeAttribute("tabindex");
        delete node.dataset.ctlTabindex;
      }
    }
    decorated.clear();
    badges.clear();
    badgeLayer?.replaceChildren();
    if (!on) return;
    for (const node of document.querySelectorAll("[data-ctl-target]")) {
      const target = resolveTarget(node.dataset.ctlTarget);
      if (!target || !target.available() || node.closest(".ctl-learn-pill")) continue;
      node.classList.add("ctl-learn-target");
      node.classList.toggle("ctl-learn-selected", selected === target.id);
      if (node.tabIndex < 0) {
        node.tabIndex = 0;
        node.dataset.ctlTabindex = "1";
      }
      const bound = bindingsOf(target.id);
      if (bound.length && badgeLayer) {
        const badge = el("span", "ctl-badge", describeMessage(bound[0].binding.source));
        const rm = button("ctl-badge-remove", "x");
        rm.setAttribute("aria-label", t("controllers.learn.removeAria", { name: target.label() }));
        rm.addEventListener("click", () => removeBinding(bound[0]));
        badge.append(rm);
        badgeLayer.append(badge);
        badges.set(node, badge);
      }
      decorated.add(node);
    }
    placeBadges();
    for (const chip of pill?.querySelectorAll(".ctl-learn-chip") || []) {
      chip.classList.toggle("ctl-learn-selected", selected === chip.dataset.ctlTarget);
    }
  }

  async function removeBinding({ deviceId, binding }) {
    try {
      await hub.store.edit({ op: "removeBinding", device: deviceId, binding: binding.id });
      say(t("controllers.learn.removed", { name: targetLabel(binding.target) || "" }));
    } catch (err) {
      console.warn("[controllers] could not remove a binding:", err);
      say(t("controllers.save.failed"));
    }
    decorate();
  }

  // ── Toast with Undo ──
  function dropToast() {
    clearTimeout(toastTimer);
    toast?.remove();
    toast = null;
    relayout();
  }

  // In the dock above the pill while Learn is on, so it covers nothing either.
  // A binding saved after Learn ended (Done pressed while it was saving) shows
  // it on its own, where it always was.
  function showToast(text, undo) {
    dropToast();
    toast = el("div", "ctl-toast");
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    toast.append(el("span", "ctl-toast-text", text));
    const u = button("ctl-toast-undo", t("controllers.learn.undo"));
    u.addEventListener("click", async () => {
      dropToast();
      await undo();
      decorate();
    });
    toast.append(u);
    if (dock) {
      dock.prepend(toast);
      relayout();
    } else {
      toast.classList.add("ctl-toast-float");
      document.body.append(toast);
    }
    toastTimer = setTimeout(dropToast, TOAST_MS);
  }

  // ── Binding ──
  async function save(deviceId, binding, removeIds) {
    const before = structuredClone(hub.store.document.devices[deviceId]?.bindings || []);
    const op = removeIds.length
      ? { op: "moveBinding", device: deviceId, binding, remove: removeIds }
      : { op: "addBinding", device: deviceId, binding };
    try {
      await hub.store.edit(op);
    } catch (err) {
      console.warn("[controllers] could not save a binding:", err);
      say(t(err?.code === "readOnly" ? "controllers.status.readOnly" : "controllers.save.failed"));
      return;
    }
    const name = targetLabel(binding.target) || "";
    showToast(t("controllers.learn.bound", { name, device: deviceName(deviceId), message: describeMessage(binding.source) }), async () => {
      try {
        await hub.store.edit({ op: "setBindings", device: deviceId, bindings: before });
      } catch (err) {
        console.warn("[controllers] undo failed:", err);
        say(t("controllers.save.failed"));
      }
    });
    selected = null;
    pending = null;
    conflict = null;
    say(idleText());
    decorate();
  }

  function tryBind(targetId, control, deviceId) {
    const target = resolveTarget(targetId);
    if (!target) return;
    const r = bindingFor(control, target.kinds);
    if (!r.ok) {
      say(t(REASON_KEY[r.reason] || "controllers.learn.needsButton"));
      return;
    }
    const binding = {
      id: newId("b"),
      scope: target.scope,
      layer: "base",
      target: targetId,
      source: r.source,
      button: r.button,
      takeover: r.takeover,
      invert: false,
      range: null,
      step: null,
      feedback: feedbackFor(r.source),
    };
    const device = hub.store.document.devices[deviceId];
    const same = sameControl(device, binding);
    if (!same.length) {
      save(deviceId, binding, []);
      return;
    }
    conflict = { binding, deviceId, same };
    const other = targetLabel(same[0].target) || t("controllers.binding.unknown");
    const move = button("ctl-conflict-move", t("controllers.learn.move"));
    const both = button("ctl-conflict-both", t("controllers.learn.both"));
    const cancel = button("ctl-conflict-cancel", t("controllers.cancel"));
    move.addEventListener("click", () => save(deviceId, binding, same.map((b) => b.id)));
    both.addEventListener("click", () => save(deviceId, binding, []));
    cancel.addEventListener("click", () => {
      conflict = null;
      selected = null;
      say(idleText());
      decorate();
    });
    say(t("controllers.learn.conflict", { name: other }), [move, both, cancel]);
    move.focus();
  }

  function received(control, deviceId) {
    if (selected) {
      tryBind(selected, control, deviceId);
      return;
    }
    pending = { control, deviceId, at: Date.now() };
    say(t("controllers.learn.received", { message: describeMessage(control.source), device: deviceName(deviceId) }));
  }

  function finishGesture() {
    const g = gesture;
    gesture = null;
    if (!g) return;
    clearTimeout(g.quiet);
    clearTimeout(g.max);
    if (asking) {
      const r = resolveDirection(asking.asked, g.events);
      const deviceId = asking.deviceId;
      asking = null;
      if (r.status === "ok") received(r.control, deviceId);
      else say(t("controllers.learn.unclear"));
      return;
    }
    const r = classifyGesture(g.events);
    if (r.status === "empty") return;
    if (r.status === "unclear") {
      say(t("controllers.learn.unclear"));
      return;
    }
    if (r.status === "ask-direction") {
      asking = { asked: r, deviceId: g.deviceId };
      const skip = button("ctl-learn-skip", t("controllers.learn.skip"));
      skip.addEventListener("click", () => {
        const a = asking;
        asking = null;
        const res = resolveDirection(a.asked, null);
        if (res.status === "ok") received(res.control, a.deviceId);
      });
      say(t("controllers.learn.otherWay"), [skip]);
      return;
    }
    received(r.control, g.deviceId);
  }

  function onEvents(events, { deviceId }) {
    if (!on) return false;
    if (!deviceId || conflict) return true;
    if (!gesture) {
      gesture = { deviceId, events: [], quiet: null, max: setTimeout(finishGesture, GESTURE_MAX_MS) };
    }
    if (gesture.deviceId !== deviceId) return true;
    gesture.events.push(...events);
    clearTimeout(gesture.quiet);
    gesture.quiet = setTimeout(finishGesture, GESTURE_QUIET_MS);
    return true;
  }

  // ── Taking the page's input ──
  function controlOf(target) {
    if (!(target instanceof Element)) return null;
    const node = target.closest(LEARN_CONTROL);
    return node?.dataset.ctlTarget ? node : null;
  }

  function choose(node) {
    selected = node.dataset.ctlTarget;
    conflict = null;
    decorate();
    if (pending && Date.now() - pending.at <= PENDING_MS) {
      const p = pending;
      pending = null;
      tryBind(selected, p.control, p.deviceId);
      return;
    }
    pending = null;
    say(t("controllers.learn.waiting"));
  }

  const passes = (e) => e.target instanceof Element && learnPasses(e.target);

  function onPointer(e) {
    if (!on || document.body.classList.contains("help-mode") || passes(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "click") {
      const node = controlOf(e.target);
      if (node) choose(node);
    }
  }

  // Registered on the document in the capture phase, before every wheel
  // handler on the page (faders, knobs, the lanes' zoom, the speed and loop
  // fields): none of them sees a wheel while Learn is on, so none can change
  // a lane or the mix. Only the browser's own scrolling is left, and that is
  // kept wherever it cannot move a control (learnWheel).
  function onWheel(e) {
    if (!on) return;
    e.stopPropagation();
    if (learnWheel(e) === "block") e.preventDefault();
  }

  function onKey(e) {
    if (!on || document.body.classList.contains("help-mode")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stop();
      return;
    }
    if (e.key === "Tab") return;
    if (passes(e)) return;
    if (e.key === "Enter" || e.key === " ") {
      const node = controlOf(e.target);
      e.preventDefault();
      e.stopPropagation();
      if (node) choose(node);
      return;
    }
    // Every other shortcut (play, loop, the arrows) waits until Learn ends.
    e.stopPropagation();
    if (e.target?.closest?.(".ctl-learn-target")) e.preventDefault();
  }

  const POINTER = ["click", "pointerdown", "mousedown", "dblclick", "contextmenu"];

  async function start() {
    if (on) return;
    await hub.activate({ request: false });
    on = true;
    document.body.classList.add("ctl-learn");
    buildPill();
    badgeLayer = el("div", "ctl-badges");
    document.body.append(badgeLayer);
    reserve();
    watchLayout();
    window.addEventListener("scroll", placeBadges, true);
    window.addEventListener("resize", relayout);
    for (const type of POINTER) document.addEventListener(type, onPointer, true);
    document.addEventListener("wheel", onWheel, { capture: true, passive: false });
    document.addEventListener("keydown", onKey, true);
    untap = hub.tap(onEvents);
    const s = hub.state();
    if (s.status.phase !== "ready") say(t("controllers.learn.notReady"));
    else if (!enabledDevices().length) say(t("controllers.learn.noDevice"));
    else say(idleText());
    decorate();
    if (!decorated.size && !pill.querySelector(".ctl-learn-chip")) say(t("controllers.learn.noTargets"));
    else (decorated.values().next().value || pill.querySelector(".ctl-learn-chip"))?.focus?.();
  }

  function stop() {
    if (!on) return;
    on = false;
    selected = null;
    pending = null;
    asking = null;
    conflict = null;
    if (gesture) {
      clearTimeout(gesture.quiet);
      clearTimeout(gesture.max);
      gesture = null;
    }
    untap?.();
    untap = null;
    for (const type of POINTER) document.removeEventListener(type, onPointer, true);
    document.removeEventListener("wheel", onWheel, { capture: true });
    document.removeEventListener("keydown", onKey, true);
    document.body.classList.remove("ctl-learn");
    decorate();
    window.removeEventListener("scroll", placeBadges, true);
    window.removeEventListener("resize", relayout);
    layoutObserver?.disconnect();
    layoutObserver = null;
    badgeLayer?.remove();
    badgeLayer = null;
    // The Undo of the last binding keeps its full time, on its own now.
    if (toast) {
      toast.classList.add("ctl-toast-float");
      document.body.append(toast);
    }
    dock?.remove();
    dock = null;
    pill = null;
    document.documentElement.style.removeProperty(DOCK_VAR);
  }

  document.addEventListener("ctl:learn", () => {
    start().catch((err) => console.warn("[controllers] Learn did not start:", err));
  });
  hub.onChange(() => {
    if (on) decorate();
  });

  return { start, stop, isOn: () => on };
}
