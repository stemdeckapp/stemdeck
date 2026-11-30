// Settings > Models, MuScriptor's row: its terms, said in full, and the
// folder of weights the person downloaded. A text field for the folder (a
// path on the computer StemDeck runs on, or inside its models folder from
// another device, which a Docker or Unraid install's data volume is), and on
// the desktop app a Choose folder button that opens the system's folder
// picker. Use this folder needs the terms ticked every time: the server
// keeps nothing without them. Forget folder stops using it; its files stay.
// The words and rules are the pure muscriptorView.js.
//
// After a save or a forget the list reads its state again (onChanged) and
// the lanes' chips and the Transcription tab read the status again
// (TRANSCRIBE_STATUS_CHANGED_EVENT).

import { t, onLanguageChange } from "./i18n.js";
import { TRANSCRIBE_STATUS_CHANGED_EVENT } from "./laneMidiView.js";
import { untilGone } from "./domKeep.js";
import {
  MAX_FOLDER_CHARS, TERMS_KEYS, canSave, errorText, isSetupAnswer, placeholder, refusalCode, saveBody,
  stateLine, whereLine,
} from "./muscriptorView.js";

const ROUTE = "/api/transcribe/muscriptor";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The desktop app's invoke, or null in a browser. */
function tauriInvoke() {
  const invoke = window.__TAURI__?.core?.invoke;
  return typeof invoke === "function" ? invoke : null;
}

/**
 * The setup panel, built once and kept in place across the list's
 * repaints (modelsSettings.js never moves it), so what the person typed and
 * ticked, and the focus, stay. ``overlay`` is the Settings dialog it lives
 * in; ``onChanged`` runs after a save or a forget.
 */
export function buildMuscriptorSetup({ overlay = null, onChanged } = {}) {
  const box = el("div", "models-muscriptor");
  const terms = el("div", "models-muscriptor-terms");
  terms.id = "modelsMuscriptorTerms";
  const termLines = TERMS_KEYS.map((key) => {
    const p = el("p", "settings-row-desc models-muscriptor-term");
    p.dataset.key = key;
    return p;
  });
  terms.append(...termLines);

  const label = el("label", "my-models-label models-muscriptor-label");
  label.htmlFor = "modelsMuscriptorFolder";
  const input = el("input", "settings-text-input models-muscriptor-folder");
  input.id = "modelsMuscriptorFolder";
  input.type = "text";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.maxLength = MAX_FOLDER_CHARS;
  const where = el("p", "settings-row-desc models-muscriptor-where");
  where.id = "modelsMuscriptorWhere";
  input.setAttribute("aria-describedby", "modelsMuscriptorWhere");
  const choose = el("button", "settings-btn models-muscriptor-choose");
  choose.type = "button";
  const pick = el("div", "my-models-field my-models-pick models-muscriptor-pick");
  pick.append(input, choose);

  const accept = el("label", "my-models-check models-muscriptor-accept");
  const box1 = el("input", "models-muscriptor-accept-input");
  box1.type = "checkbox";
  box1.setAttribute("aria-describedby", "modelsMuscriptorTerms");
  const acceptText = el("span");
  accept.append(box1, acceptText);

  const use = el("button", "settings-btn settings-btn-accent models-muscriptor-use");
  use.type = "button";
  const forget = el("button", "settings-btn models-muscriptor-forget");
  forget.type = "button";
  const actions = el("div", "my-models-actions models-muscriptor-actions");
  actions.append(use, forget);
  const msg = el("p", "settings-row-desc models-muscriptor-msg");
  msg.setAttribute("role", "status");
  msg.setAttribute("aria-live", "polite");

  box.append(terms, label, pick, where, accept, actions, msg);

  let state = null;
  let busy = false;
  // The last thing said: a key and vars, so a language change says it again.
  let said = null;

  const say = (text, kind = "") => {
    msg.textContent = text;
    msg.dataset.kind = kind;
  };

  const paint = () => {
    for (const p of termLines) p.textContent = t(p.dataset.key);
    label.textContent = t("settings.models.muscriptor.folder.label");
    input.placeholder = placeholder(state, t);
    choose.textContent = t("settings.models.muscriptor.folder.choose");
    // The system's folder picker: only in the desktop app, which runs on
    // the computer whose folders it shows.
    choose.hidden = !(tauriInvoke() && isSetupAnswer(state) && state.anywhere);
    where.textContent = whereLine(state, t);
    where.hidden = !where.textContent;
    acceptText.textContent = t("settings.models.muscriptor.accept");
    use.textContent = t("settings.models.muscriptor.use");
    forget.textContent = t("settings.models.muscriptor.forget");
    forget.hidden = !(isSetupAnswer(state) && state.folder);
    use.disabled = !canSave(input.value, box1.checked, busy);
    forget.disabled = busy;
    choose.disabled = busy;
    if (said) say(said.text(), said.kind);
    else {
      const line = stateLine(state, t);
      say(line.text, line.kind);
    }
  };

  const take = (d) => {
    if (!isSetupAnswer(d)) return;
    state = d;
    if (!input.value && d.folder) input.value = d.folder;
  };

  const read = async () => {
    try {
      const r = await fetch(ROUTE, { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      take(await r.json());
    } catch (e) {
      console.warn("[models] MuScriptor's setup could not be read:", e);
    }
    paint();
  };

  const changed = () => {
    document.dispatchEvent(new CustomEvent(TRANSCRIBE_STATUS_CHANGED_EVENT));
    if (typeof onChanged === "function") onChanged();
  };

  const send = async (method, body) => {
    busy = true;
    said = null;
    paint();
    let res = null;
    try {
      const r = await fetch(ROUTE, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      res = { ok: r.ok, body: await r.json().catch(() => null) };
    } catch (e) {
      console.warn("[models] MuScriptor's setup could not be saved:", e);
    }
    busy = false;
    if (res?.ok && isSetupAnswer(res.body)) {
      take(res.body);
      if (method === "DELETE") {
        input.value = "";
        said = { text: () => t("settings.models.muscriptor.forgotten"), kind: "" };
      }
      box1.checked = false;
      changed();
    } else {
      const code = refusalCode(res?.body);
      said = { text: () => errorText(code, t), kind: "error" };
    }
    paint();
  };

  input.addEventListener("input", () => {
    said = null;
    paint();
  });
  box1.addEventListener("change", paint);
  use.addEventListener("click", () => {
    if (canSave(input.value, box1.checked, busy)) send("POST", saveBody(input.value));
  });
  forget.addEventListener("click", () => send("DELETE"));
  choose.addEventListener("click", async () => {
    const invoke = tauriInvoke();
    if (!invoke) return;
    try {
      // tauri-plugin-dialog's own command (the window may use it:
      // capabilities/default.json, dialog:allow-open). Null when cancelled.
      const picked = await invoke("plugin:dialog|open", {
        options: { directory: true, multiple: false, title: t("settings.models.muscriptor.folder.choose") },
      });
      if (typeof picked === "string" && picked) {
        input.value = picked;
        said = null;
      }
    } catch (e) {
      console.warn("[models] the folder picker failed:", e);
      said = { text: () => t("settings.models.muscriptor.pickerFailed"), kind: "error" };
    }
    paint();
  });
  // Repainted in a new language while its Settings dialog is open; the
  // dialog is built again on each opening, so the listener leaves with it.
  untilGone(overlay || box, onLanguageChange, paint);

  paint();
  read();
  return box;
}
