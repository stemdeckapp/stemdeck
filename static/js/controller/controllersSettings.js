// Settings > Controllers (#1153): see, fix, export and import controller
// bindings, and find out why a device does nothing.
//
// Built the first time the pane opens (catalog.js), like Recording. Opening it
// starts the hub without a permission prompt; the browser only asks when
// "Allow MIDI access" is pressed. Every edit goes through the mapping store
// (operations, replayed on a 409). A document from a newer StemDeck is shown
// read-only.
//
// Device names come from the hardware and the mappings file: they are always
// written with textContent, never as markup.

import { t } from "../i18n.js";
import { triggerDownload } from "../player.js";
import { getHub } from "./controllerHub.js";
import { compareKey } from "./deviceIdentity.js";
import { describeEvent, describeKind, describeMessage } from "./describe.js";
import { isRelative, isButton, sameControl } from "./bindings.js";
import { LIMITS, applyImport, parseImport, planImport } from "./mappingSchema.js";
import { targetLabel } from "./studioTargets.js";

const STATUS_KEY = {
  insecure: "controllers.status.insecure",
  unsupported: "controllers.status.unsupported",
  prompt: "controllers.status.prompt",
  blocked: "controllers.status.blocked",
  "linux-disabled": "controllers.status.linuxDisabled",
  backend: "controllers.status.backend",
  unavailable: "controllers.status.backend",
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

function row(key, titleKey, descKey) {
  const r = el("div", `settings-row ctl-row ctl-row-${key}`);
  r.dataset.ctlRow = key;
  const text = el("div", "settings-row-text");
  text.append(el("div", "settings-row-title", t(titleKey)));
  if (descKey) text.append(el("div", "settings-row-desc", t(descKey)));
  r.append(text);
  return { r, text };
}

function btn(cls, label, { accent = false } = {}) {
  const b = el("button", `settings-btn ${accent ? "settings-btn-accent " : ""}${cls}`, label);
  b.type = "button";
  return b;
}

function switchInput(cls, label, checked) {
  const lab = el("label", "settings-switch");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.setAttribute("role", "switch");
  input.className = cls;
  input.checked = checked;
  input.setAttribute("aria-label", label);
  const track = el("span", "settings-switch-track");
  track.append(el("span", "settings-switch-thumb"));
  lab.append(input, track);
  return { lab, input };
}

function select(cls, label, options, value) {
  const s = document.createElement("select");
  s.className = `settings-select ${cls}`;
  s.setAttribute("aria-label", label);
  for (const [v, text] of options) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = text;
    s.append(o);
  }
  s.value = value;
  return s;
}

export function buildControllersPane(pane, { closeSettings = () => {} } = {}) {
  const hub = getHub();
  const root = el("div", "settings-section ctl-pane");
  pane.replaceChildren(root);
  const expanded = new Set(); // device keys whose bindings are open
  const monitoring = new Set(); // device keys whose activity list is open
  let importPlan = null;
  let confirmingRemove = false;
  let message = "";
  let unsubs = [];

  // ── Fixed rows ──
  const status = row("status", "controllers.status.title");
  const statusText = el("div", "settings-row-desc ctl-status-text");
  statusText.setAttribute("role", "status");
  statusText.setAttribute("aria-live", "polite");
  status.text.append(statusText);

  const allow = row("allow", "controllers.allow.title", "controllers.allow.desc");
  const allowBtn = btn("ctl-allow", t("controllers.allow.button"), { accent: true });
  allow.r.append(allowBtn);

  const devicesRow = row("devices", "controllers.devices.title", "controllers.devices.desc");
  devicesRow.r.classList.add("ctl-devices-head");
  const devicesGroup = el("div", "ctl-devices");
  const devicesList = el("div", "ctl-device-list");
  devicesGroup.append(devicesList);

  const learn = row("learn", "controllers.actions.learn", "controllers.actions.learnDesc");
  const learnBtn = btn("ctl-learn-start", t("controllers.actions.learn"), { accent: true });
  learn.r.append(learnBtn);

  const exp = row("export", "controllers.actions.exportTitle", "controllers.actions.exportDesc");
  const exportBtn = btn("ctl-export-all", t("controllers.actions.exportAll"));
  exp.r.append(exportBtn);

  const imp = row("import", "controllers.actions.importTitle", "controllers.actions.importDesc");
  const importBtn = btn("ctl-import", t("controllers.actions.import"));
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".json,application/json";
  fileInput.className = "ctl-import-file";
  fileInput.hidden = true;
  imp.r.append(importBtn, fileInput);
  const importPanel = el("div", "ctl-import-plan");
  importPanel.hidden = true;

  const rem = row("removeAll", "controllers.actions.removeAllTitle", "controllers.actions.removeAllDesc");
  const removeBtn = btn("ctl-remove-all", t("controllers.actions.removeAll"));
  const removeConfirm = el("div", "ctl-remove-confirm");
  removeConfirm.hidden = true;
  removeConfirm.setAttribute("role", "group");
  const removeQ = el("span", "settings-row-desc", t("controllers.actions.removeAllConfirm"));
  const removeYes = btn("ctl-remove-yes", t("controllers.actions.removeAllYes"), { accent: true });
  const removeNo = btn("ctl-remove-no", t("controllers.cancel"));
  removeConfirm.append(removeQ, removeYes, removeNo);
  rem.r.append(removeBtn);

  const msg = el("p", "settings-row-desc ctl-msg");
  msg.setAttribute("role", "status");
  msg.setAttribute("aria-live", "polite");

  root.append(status.r, allow.r, devicesRow.r, devicesGroup, learn.r, exp.r, imp.r, importPanel, rem.r, removeConfirm, msg);

  function say(text) {
    message = text || "";
    msg.textContent = message;
  }

  async function edit(op, opts) {
    try {
      await hub.store.edit(op, opts);
      return true;
    } catch (err) {
      console.warn("[controllers] save failed:", err);
      say(err?.code === "readOnly" ? t("controllers.status.readOnly") : t("controllers.save.failed"));
      return false;
    }
  }

  // ── Status ──
  function statusSentence(s) {
    const st = s.status;
    if (st.phase === "ready") {
      if (!s.owner) return t("controllers.status.otherTab");
      return st.kind === "tauri" ? t("controllers.status.desktop") : t("controllers.status.webmidi");
    }
    if (st.phase === "starting" || st.phase === "dormant") return t("controllers.status.starting");
    return t(STATUS_KEY[st.reason] || "controllers.status.backend");
  }

  // ── Devices ──
  function deviceState(d) {
    if (d.error === "in-use") return t("controllers.device.inUse");
    if (d.needsIdentify) return t("controllers.device.identify");
    return d.connected ? t("controllers.device.connected") : t("controllers.device.notConnected");
  }

  function bindingRow(device, binding, readOnly) {
    const r = el("div", "ctl-binding");
    r.dataset.bindingId = binding.id;
    const label = targetLabel(binding.target);
    const target = el("span", "ctl-binding-target", label || t("controllers.binding.unknown"));
    if (!label) r.classList.add("ctl-binding-unknown");
    const info = el("span", "ctl-binding-info");
    info.append(el("span", "ctl-binding-msg", describeMessage(binding.source)), el("span", "ctl-binding-kind", describeKind(binding)));
    r.append(target, info);
    const same = sameControl(device, binding);
    if (same.length) {
      const other = targetLabel(same[0].target) || t("controllers.binding.unknown");
      r.append(el("span", "ctl-binding-same", t("controllers.binding.sameAs", { name: other })));
    }
    const name = label || t("controllers.binding.unknown");
    if (!isButton(binding) && !isRelative(binding)) {
      const s = select("ctl-takeover", t("controllers.binding.takeoverAria", { name }), [
        ["pickup", t("controllers.takeover.pickup")],
        ["jump", t("controllers.takeover.jump")],
      ], binding.takeover === "jump" ? "jump" : "pickup");
      s.disabled = readOnly;
      s.addEventListener("change", () => edit({ op: "updateBinding", device: device.deviceId, binding: binding.id, changes: { takeover: s.value } }));
      r.append(s);
    } else if (isRelative(binding) && binding.source.type === "cc") {
      const s = select("ctl-encoding", t("controllers.binding.encodingAria", { name }), [
        ["relative-twos", t("controllers.kind.encoderTwos")],
        ["relative-signmag", t("controllers.kind.encoderSignmag")],
        ["relative-offset64", t("controllers.kind.encoderOffset64")],
      ], binding.source.encoding);
      s.disabled = readOnly;
      s.addEventListener("change", () => edit({
        op: "updateBinding", device: device.deviceId, binding: binding.id,
        changes: { source: { ...binding.source, encoding: s.value } },
      }));
      r.append(s);
    }
    const remove = btn("ctl-binding-remove", t("controllers.binding.remove"));
    remove.setAttribute("aria-label", t("controllers.binding.removeAria", { name }));
    remove.disabled = readOnly;
    remove.addEventListener("click", () => edit({ op: "removeBinding", device: device.deviceId, binding: binding.id }));
    r.append(remove);
    return r;
  }

  function deviceCard(d, s) {
    const key = d.deviceId || `port:${d.portId}`;
    const card = el("div", "ctl-device");
    card.dataset.key = key;
    if (d.deviceId) card.dataset.deviceId = d.deviceId;
    if (d.portId) card.dataset.portId = d.portId;
    const head = el("div", "ctl-device-head");
    const name = el("span", "ctl-device-name", d.name);
    if (d.sameNameCount > 1) name.append(el("span", "ctl-device-number", ` ${t("controllers.device.number", { n: d.ordinal })}`));
    const state = el("span", "ctl-device-state", deviceState(d));
    const activity = el("span", "ctl-activity");
    activity.setAttribute("aria-hidden", "true");
    const use = switchInput("ctl-use", t("controllers.device.useAria", { name: d.name }), Boolean(d.enabled));
    use.input.disabled = s.readOnly;
    use.input.addEventListener("change", async () => {
      use.input.disabled = true;
      if (d.deviceId) await edit({ op: "setDeviceEnabled", device: d.deviceId, enabled: use.input.checked });
      else await hub.enableNewPort(d.portId).catch((err) => {
        console.warn("[controllers] could not switch the device on:", err);
        say(t("controllers.save.failed"));
      });
    });
    const useLabel = el("span", "ctl-use-label", t("controllers.device.use"));
    head.append(activity, name, state, useLabel, use.lab);
    card.append(head);
    if (!d.deviceId) return card;

    // Lights.
    const lightsRow = el("div", "ctl-device-row");
    const outputs = s.outputs;
    const mode = hub.store.document.devices[d.deviceId]?.output || { mode: "auto" };
    const value = mode.mode === "named" ? `named:${mode.name}` : mode.mode === "none" ? "none" : "auto";
    const names = [...new Set(outputs.map((o) => o.name))];
    const lights = select("ctl-lights", t("controllers.device.lightsAria", { name: d.name }), [
      ["auto", t("controllers.lights.auto")],
      ["none", t("controllers.lights.none")],
      ...names.map((n) => [`named:${n}`, n]),
    ], value);
    lights.disabled = s.readOnly;
    lights.addEventListener("change", () => {
      const v = lights.value;
      const output = v === "auto" ? { mode: "auto", name: null } : v === "none" ? { mode: "none", name: null } : { mode: "named", name: v.slice(6) };
      edit({ op: "setDeviceOutput", device: d.deviceId, output });
    });
    lightsRow.append(el("span", "ctl-device-label", t("controllers.device.lights")), lights);
    if (d.lights === "ambiguous") lightsRow.append(el("span", "settings-row-desc ctl-lights-note", t("controllers.lights.ambiguous")));
    if (d.lightsOff) {
      lightsRow.append(el("span", "settings-row-desc ctl-lights-note", t("controllers.lights.off")));
      const again = btn("ctl-lights-on", t("controllers.lights.on"));
      again.addEventListener("click", () => hub.resetLights(d.deviceId));
      lightsRow.append(again);
    }
    card.append(lightsRow);

    // Activity monitor and bindings.
    const tools = el("div", "ctl-device-row");
    const monBtn = btn("ctl-monitor-toggle", t("controllers.device.activity"));
    monBtn.setAttribute("aria-expanded", String(monitoring.has(key)));
    monBtn.addEventListener("click", () => {
      if (monitoring.has(key)) monitoring.delete(key);
      else monitoring.add(key);
      render();
    });
    const bindBtn = btn("ctl-bindings-toggle", t("controllers.device.bindings", { count: d.bindings.length }));
    bindBtn.setAttribute("aria-expanded", String(expanded.has(key)));
    bindBtn.addEventListener("click", () => {
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
      render();
    });
    const expOne = btn("ctl-device-export", t("controllers.device.export"));
    expOne.setAttribute("aria-label", t("controllers.device.exportAria", { name: d.name }));
    expOne.addEventListener("click", () => exportFile(d.deviceId, d.name));
    tools.append(monBtn, bindBtn, expOne);
    card.append(tools);
    if (monitoring.has(key)) {
      const list = el("ol", "ctl-monitor");
      list.setAttribute("aria-label", t("controllers.device.activity"));
      const recent = d.portId ? hub.recent(d.portId) : [];
      if (!recent.length) list.append(el("li", "settings-row-desc", t("controllers.device.activityNone")));
      for (const ev of recent.slice().reverse()) list.append(el("li", null, describeEvent(ev)));
      card.append(list);
    }
    if (expanded.has(key)) {
      const list = el("div", "ctl-bindings");
      if (!d.bindings.length) list.append(el("p", "settings-row-desc", t("controllers.bindings.empty")));
      const device = { deviceId: d.deviceId, bindings: d.bindings };
      for (const b of d.bindings) list.append(bindingRow(device, b, s.readOnly));
      card.append(list);
    }
    return card;
  }

  function render() {
    const s = hub.state();
    const focusKey = document.activeElement?.closest?.(".ctl-device")?.dataset.key;
    const focusCls = document.activeElement?.className;
    let sentence = statusSentence(s);
    if (s.readOnly) sentence = `${sentence} ${t("controllers.status.readOnly")}`;
    if (s.recovered) sentence = `${sentence} ${t("controllers.status.recovered")}`;
    statusText.textContent = sentence;
    allow.r.hidden = !(s.status.reason === "prompt" && s.status.kind === "webmidi");

    devicesList.replaceChildren();
    for (const g of s.ambiguous) {
      const deviceIds = [...g.deviceIds].sort((a, b) => (Number(hub.store.document.devices[a]?.match?.ordinal) || 1) - (Number(hub.store.document.devices[b]?.match?.ordinal) || 1));
      const first = hub.store.document.devices[deviceIds[0]];
      const note = el("p", "settings-row-desc ctl-identify", t("controllers.identify", { name: g.name, n: Number(first?.match?.ordinal) || 1 }));
      note.setAttribute("role", "status");
      devicesList.append(note);
    }
    const cards = [
      ...s.devices,
      ...s.newPorts.map((p) => ({ deviceId: null, portId: p.portId, name: p.name, enabled: false, connected: false, bindings: [], sameNameCount: 1, ordinal: 1 })),
    ];
    if (!cards.length) devicesList.append(el("p", "settings-row-desc ctl-devices-none", t("controllers.devices.none")));
    for (const d of cards) devicesList.append(deviceCard(d, s));

    learnBtn.disabled = s.readOnly;
    importBtn.disabled = s.readOnly;
    removeBtn.disabled = s.readOnly;
    removeConfirm.hidden = !confirmingRemove;
    renderImportPlan(s);
    msg.textContent = message;
    if (focusKey) {
      const card = devicesList.querySelector(`.ctl-device[data-key="${CSS.escape(focusKey)}"]`);
      const again = focusCls && card?.querySelector(`.${String(focusCls).trim().split(/\s+/).pop()}`);
      again?.focus?.();
    }
  }

  function flash(portId) {
    const card = devicesList.querySelector(`.ctl-device[data-port-id="${CSS.escape(portId)}"]`);
    const dot = card?.querySelector(".ctl-activity");
    if (!dot) return;
    dot.classList.add("on");
    clearTimeout(dot._t);
    dot._t = setTimeout(() => dot.classList.remove("on"), 120);
    const key = card.dataset.key;
    if (monitoring.has(key)) render();
  }

  // ── Export and import ──
  async function exportFile(deviceId, name) {
    const safe = deviceId === "all" ? "all" : String(name || "device").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60) || "device";
    try {
      await triggerDownload(`/api/controllers/export?device=${encodeURIComponent(deviceId)}`, `stemdeck-controller-${safe}.json`);
    } catch (err) {
      console.warn("[controllers] export failed:", err);
      say(t("controllers.export.failed"));
    }
  }

  function renderImportPlan(s) {
    importPanel.replaceChildren();
    importPanel.hidden = !importPlan;
    if (!importPlan) return;
    const { file, plan, choices } = importPlan;
    plan.forEach((p, i) => {
      if (!p.existing.length) return;
      const box = el("fieldset", "ctl-import-choice");
      box.append(el("legend", null, t("controllers.import.exists", { name: p.name })));
      for (const [v, key] of [["replace", "controllers.import.replace"], ["add", "controllers.import.add"], ["keep-both", "controllers.import.keepBoth"]]) {
        const lab = el("label", "ctl-import-option");
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = `ctl-import-${i}`;
        radio.value = v;
        radio.checked = choices[i] === v;
        radio.addEventListener("change", () => { choices[i] = v; });
        lab.append(radio, document.createTextNode(` ${t(key)}`));
        box.append(lab);
      }
      importPanel.append(box);
    });
    const go = btn("ctl-import-apply", t("controllers.import.apply"), { accent: true });
    const cancel = btn("ctl-import-cancel", t("controllers.cancel"));
    go.disabled = s.readOnly;
    go.addEventListener("click", () => applyPlan(file, plan, choices));
    cancel.addEventListener("click", () => { importPlan = null; render(); });
    importPanel.append(go, cancel);
  }

  async function applyPlan(file, plan, choices) {
    const doc = hub.store.document;
    const targets = plan.map((p) => p.existing[0] || null);
    const { devices, conflicts } = applyImport(doc, file, choices, targets, compareKey);
    importPlan = null;
    const ok = await edit({ op: "replaceDevices", devices }, { backup: true });
    if (ok) {
      say(conflicts.length
        ? `${t("controllers.import.done", { count: file.devices.length })} ${t("controllers.import.conflicts", { count: conflicts.length })}`
        : t("controllers.import.done", { count: file.devices.length }));
    }
    render();
  }

  async function readImport(f) {
    if (!f) return;
    if (f.size > LIMITS.documentBytes) {
      say(t("controllers.import.tooBig"));
      return;
    }
    let text;
    try {
      text = await f.text();
    } catch (err) {
      console.warn("[controllers] could not read the file:", err);
      say(t("controllers.import.invalid"));
      return;
    }
    const parsed = parseImport(text);
    if (!parsed.ok) {
      say(t(`controllers.import.${parsed.error === "newer" ? "newer" : parsed.error === "notJson" || parsed.error === "notMapping" ? "notMapping" : "invalid"}`));
      return;
    }
    const plan = planImport(hub.store.document, parsed.file, compareKey);
    const choices = plan.map((p) => (p.existing.length ? "replace" : "keep-both"));
    if (plan.every((p) => !p.existing.length)) {
      await applyPlan(parsed.file, plan, choices);
      return;
    }
    importPlan = { file: parsed.file, plan, choices };
    say("");
    render();
    importPanel.querySelector("input")?.focus();
  }

  // ── Wiring ──
  allowBtn.addEventListener("click", async () => {
    allowBtn.disabled = true;
    await hub.activate({ request: true });
    allowBtn.disabled = false;
    render();
  });
  learnBtn.addEventListener("click", () => {
    closeSettings();
    document.dispatchEvent(new CustomEvent("ctl:learn"));
  });
  exportBtn.addEventListener("click", () => exportFile("all"));
  importBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const f = fileInput.files?.[0];
    fileInput.value = "";
    readImport(f);
  });
  removeBtn.addEventListener("click", () => {
    confirmingRemove = true;
    render();
    removeYes.focus();
  });
  removeNo.addEventListener("click", () => {
    confirmingRemove = false;
    render();
    removeBtn.focus();
  });
  removeYes.addEventListener("click", async () => {
    confirmingRemove = false;
    if (await edit({ op: "removeAllBindings" }, { backup: true })) say(t("controllers.actions.removedAll"));
    render();
  });

  return {
    async enter() {
      unsubs.forEach((u) => u());
      unsubs = [hub.onChange(render), hub.onActivity((portId) => flash(portId))];
      render();
      try {
        if (!hub.store.loaded) await hub.store.load();
      } catch (err) {
        console.warn("[controllers] mappings could not be loaded:", err);
      }
      await hub.activate({ request: false });
      render();
    },
    leave() {
      unsubs.forEach((u) => u());
      unsubs = [];
      confirmingRemove = false;
    },
  };
}
