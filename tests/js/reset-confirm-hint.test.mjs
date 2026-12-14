// The Reset app data dialog asks the user to type RESET, with the word in bold
// (#1289). The hint used to keep <strong> inside the translated string, and
// applyTranslations writes textContent, so the dialog showed the tags as text.
// Now the string holds {word}, and fillTranslation (static/js/i18n.js) puts a
// real <strong> element there, with every other part as plain text.
//
// Runs in every language with a stub document: enough nodes for
// fillTranslation, and enough page for setLanguage to switch tables.
//
// Run:  node tests/js/reset-confirm-hint.test.mjs

import { readFileSync } from "node:fs";

let pass = 0,
  fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};

// ── A minimal DOM ──

const TEXT = 3;
const ELEMENT = 1;
const doc = {
  createTextNode: (text) => ({ nodeType: TEXT, textContent: String(text) }),
  createElement: (tag) => element(tag),
  documentElement: { lang: "en", getAttribute: () => null },
  querySelectorAll: () => [],
};
function element(tag) {
  return {
    nodeType: ELEMENT,
    tagName: tag.toUpperCase(),
    ownerDocument: doc,
    childNodes: [],
    _text: "",
    get textContent() {
      return this.childNodes.length ? this.childNodes.map((n) => n.textContent).join("") : this._text;
    },
    set textContent(v) {
      this.childNodes = [];
      this._text = String(v);
    },
    replaceChildren(...nodes) {
      this._text = "";
      this.childNodes = nodes;
    },
  };
}
globalThis.window = {};
globalThis.document = doc;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { LANGUAGES, TRANSLATIONS, fillTranslation, setLanguage, t } = await import("../../static/js/i18n.js");

// ── No table holds markup in the hint ──

for (const [code, table] of Object.entries(TRANSLATIONS)) {
  const hint = table["resetConfirm.hint"];
  if (hint == null) continue; // a variant that does not override it
  check(`${code}: the hint has no markup`, !/[<>]/.test(hint), hint);
  check(`${code}: the hint holds {word} once`, hint.split("{word}").length === 2, hint);
}

// ── Every language renders a real bold word and no literal tags ──

for (const { code } of LANGUAGES) {
  await setLanguage(code);
  const hintEl = element("p");
  const word = element("strong");
  word.textContent = "RESET";
  fillTranslation(hintEl, "resetConfirm.hint", { word });

  const strongs = hintEl.childNodes.filter((n) => n.nodeType === ELEMENT);
  check(`${code}: one element in the hint`, strongs.length === 1, JSON.stringify(hintEl.childNodes.map((n) => n.tagName || n.textContent)));
  check(`${code}: it is <strong> holding RESET`, strongs[0]?.tagName === "STRONG" && strongs[0]?.textContent === "RESET");
  const texts = hintEl.childNodes.filter((n) => n.nodeType === TEXT).map((n) => n.textContent).join("");
  check(`${code}: no literal tag in the text`, !/<\/?strong>/i.test(hintEl.textContent), hintEl.textContent);
  check(`${code}: no {word} left in the text`, !texts.includes("{word}"), texts);
  check(`${code}: the text is the sentence with RESET in it`, hintEl.textContent === t("resetConfirm.hint", { word: "RESET" }), hintEl.textContent);
}
await setLanguage("en");

// ── fillTranslation itself ──

{
  const el = element("p");
  el.textContent = "old";
  fillTranslation(el, "resetConfirm.hint", {});
  check("a {name} with no node stays as text", el.textContent === "Type {word} to confirm.", el.textContent);
  check("only text nodes when no node is given", el.childNodes.every((n) => n.nodeType === TEXT));
}
{
  const el = element("p");
  const word = element("strong");
  word.textContent = "<b>x</b>";
  fillTranslation(el, "resetConfirm.hint", { word });
  check("the node is placed as given, never parsed", el.childNodes.includes(word) && word.textContent === "<b>x</b>");
}

{
  // A song's name is a value, never part of the template: a name that looks
  // like a placeholder or a replace pattern is shown as typed.
  const el = element("p");
  fillTranslation(el, "track.rename.originalName", {}, { name: "{word} {name} $& $1 $$" });
  check("a value that looks like a {name} is text", el.textContent === "Original name: {word} {name} $& $1 $$", el.textContent);
  const msg = element("em");
  msg.textContent = "Try again.";
  const out = element("p");
  fillTranslation(out, "track.rename.keepFailed", { message: msg }, { title: "{message}" });
  check(
    "a value naming a placeholder never takes that placeholder's node",
    out.childNodes.indexOf(msg) > 0 && out.childNodes[0].textContent === "{message}",
    JSON.stringify(out.childNodes.map((n) => n.tagName || n.textContent)),
  );
}

// ── The dialog uses it ──

const catalog = readFileSync(new URL("../../static/js/catalog.js", import.meta.url), "utf8");
const hintTag = catalog.match(/<p class="reset-confirm-hint"[^>]*>[^]*?<\/p>/)?.[0] || "";
check("the dialog has the hint paragraph", hintTag !== "");
check("the hint paragraph has no data-i18n (applyTranslations would flatten it)", !/data-i18n/.test(hintTag), hintTag);
check("the hint paragraph holds no markup", !/<strong>/i.test(hintTag), hintTag);
check(
  "the dialog fills the hint with fillTranslation and a <strong>",
  /createElement\("strong"\)[^]{0,200}fillTranslation\(overlay\.querySelector\("\.reset-confirm-hint"\), "resetConfirm\.hint", \{ word \}\)/.test(catalog),
);
check("the bold word and the typed check are the same word", /word\.textContent = RESET_WORD/.test(catalog) && /input\.value\.trim\(\) !== RESET_WORD/.test(catalog));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
