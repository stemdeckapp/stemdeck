// Settings > Models, DeFormer's row: its terms, said in full, which of the two
// weights files the folder holds, and the folder the person downloaded them
// to. A text field for the folder (a path on the computer StemDeck runs on,
// or inside its models folder from another device, which a Docker or Unraid
// install's data volume is). Use this folder needs the terms ticked every
// time: the server keeps nothing without them. Forget folder stops using it;
// its files stay. The words and rules are the pure deformerView.js.
//
// No Choose folder button: the desktop app's folder picker command is
// MuScriptor's own (its dialog says MuScriptor), so the field is the way.
//
// After a save or a forget the list reads its state again (onChanged), and
// DEFORMER_CHANGED_EVENT on the Settings dialog has the Separation tab read
// the settings again, so its model lists follow.

import { t, getLanguage, onLanguageChange } from "./i18n.js";
import { untilGone } from "./domKeep.js";
import {
  DEFORMER_CHANGED_EVENT, MAX_FOLDER_CHARS, TERMS_KEYS, canSave, errorText, fileLines, isSetupAnswer,
  placeholder, refusalCode, saveBody, stateLine, whereLine,
} from "./deformerView.js";

const ROUTE = "/api/models/deformer";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * The setup panel, built once and kept in place across the list's repaints
 * (modelsSettings.js never moves it), so what the person typed and ticked,
 * and the focus, stay. ``overlay`` is the Settings dialog it lives in;
 * ``onChanged`` runs after a save or a forget.
 */
export function buildDeformerSetup({ overlay = null, onChanged } = {}) {
  const box = el("div", "models-deformer");
  const terms = el("div", "models-deformer-terms");
  terms.id = "modelsDeformerTerms";
  const termLines = TERMS_KEYS.map((key) => {
    const p = el("p", "settings-row-desc models-deformer-term");
    p.dataset.key = key;
    return p;
  });
  terms.append(...termLines);

  // Which weights file the folder holds, one line each, once a folder is set.
  const files = el("ul", "settings-row-desc models-deformer-files");

  const label = el("label", "my-models-label models-deformer-label");
  label.htmlFor = "modelsDeformerFolder";
  const input = el("input", "settings-text-input models-deformer-folder");
  input.id = "modelsDeformerFolder";
  input.type = "text";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.maxLength = MAX_FOLDER_CHARS;
  const where = el("p", "settings-row-desc models-deformer-where");
  where.id = "modelsDeformerWhere";
  input.setAttribute("aria-describedby", "modelsDeformerWhere");
  const pick = el("div", "my-models-field my-models-pick models-deformer-pick");
  pick.append(input);

  const accept = el("label", "my-models-check models-deformer-accept");
  const tick = el("input", "models-deformer-accept-input");
  tick.type = "checkbox";
  tick.setAttribute("aria-describedby", "modelsDeformerTerms");
  const acceptText = el("span");
  accept.append(tick, acceptText);

  const use = el("button", "settings-btn settings-btn-accent models-deformer-use");
  use.type = "button";
  const forget = el("button", "settings-btn models-deformer-forget");
  forget.type = "button";
  const actions = el("div", "my-models-actions models-deformer-actions");
  actions.append(use, forget);
  const msg = el("p", "settings-row-desc models-deformer-msg");
  msg.setAttribute("role", "status");
  msg.setAttribute("aria-live", "polite");

  box.append(terms, files, label, pick, where, accept, actions, msg);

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
    const lines = fileLines(state, t, getLanguage());
    files.replaceChildren(...lines.map((line) => {
      const li = el("li", "models-deformer-file", line.text);
      li.dataset.model = line.id;
      li.dataset.ready = String(line.ready);
      return li;
    }));
    files.hidden = lines.length === 0;
    label.textContent = t("settings.models.deformer.folder.label");
    input.placeholder = placeholder(state, t);
    where.textContent = whereLine(state, t);
    where.hidden = !where.textContent;
    acceptText.textContent = t("settings.models.deformer.accept");
    use.textContent = t("settings.models.deformer.use");
    forget.textContent = t("settings.models.deformer.forget");
    forget.hidden = !(isSetupAnswer(state) && state.folder);
    use.disabled = !canSave(input.value, tick.checked, busy);
    forget.disabled = busy;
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
      console.warn("[models] DeFormer's setup could not be read:", e);
    }
    paint();
  };

  const changed = () => {
    overlay?.dispatchEvent(new CustomEvent(DEFORMER_CHANGED_EVENT));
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
      console.warn("[models] DeFormer's setup could not be saved:", e);
    }
    busy = false;
    if (res?.ok && isSetupAnswer(res.body)) {
      take(res.body);
      if (method === "DELETE") {
        input.value = "";
        said = { text: () => t("settings.models.deformer.forgotten"), kind: "" };
      }
      tick.checked = false;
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
  tick.addEventListener("change", paint);
  use.addEventListener("click", () => {
    if (canSave(input.value, tick.checked, busy)) send("POST", saveBody(input.value));
  });
  forget.addEventListener("click", () => send("DELETE"));
  // Repainted in a new language while its Settings dialog is open; the
  // dialog is built again on each opening, so the listener leaves with it.
  untilGone(overlay || box, onLanguageChange, paint);

  paint();
  read();
  return box;
}
