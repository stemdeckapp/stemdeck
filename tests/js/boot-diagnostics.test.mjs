// The start-up failure banner (static/js/boot-diagnostics.js) is raised by the
// app's own script and stylesheet files failing, and by script errors and
// unhandled rejections. It is never raised by an image or any other content
// element failing to load, at any time (#1146): its capture-phase listener
// receives those too, and used to report every one as a start-up failure.
//
// The file is a self-running script that imports and exports nothing (it has
// to keep working when every other module is broken), so it is run here in a
// vm context with just enough window and document to see what it does.
//
// Run:  node tests/js/boot-diagnostics.test.mjs

import { readFileSync } from "node:fs";
import vm from "node:vm";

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

const SOURCE = readFileSync(new URL("../../static/js/boot-diagnostics.js", import.meta.url), "utf8");
const ORIGIN = "http://127.0.0.1:8000";

// A minimal DOM node: enough for the banner to be built and found again.
function node(localName) {
  return {
    localName,
    id: "",
    style: {},
    textContent: "",
    children: [],
    setAttribute() {},
    addEventListener() {},
    append(...kids) { this.children.push(...kids); },
    prepend(kid) { this.children.unshift(kid); },
    remove() {},
  };
}

// Load the script into a fresh page and return a way to fire events at it
// and to read back whether the banner was raised.
function freshPage() {
  const listeners = { error: [], unhandledrejection: [] };
  const body = node("body");
  const window = {
    addEventListener(type, fn) { listeners[type].push(fn); },
  };
  const document = {
    body,
    createElement: (name) => node(name),
    getElementById: (id) => body.children.find((c) => c.id === id) || null,
    addEventListener() {},
  };
  const logged = [];
  const sandbox = {
    window,
    document,
    location: { href: `${ORIGIN}/`, origin: ORIGIN },
    URL,
    Error,
    String,
    console: { error: (...a) => logged.push(a.join(" ")), warn() {} },
  };
  vm.runInNewContext(SOURCE, sandbox);
  const fire = (type, event) => {
    for (const fn of listeners[type]) fn({ type, ...event });
  };
  const banner = () => body.children.find((c) => c.id === "boot-failure") || null;
  const bannerText = () => {
    const b = banner();
    return b ? b.children.map((c) => c.textContent).join("\n") : "";
  };
  return { window, fire, banner, bannerText, logged };
}

const el = (localName, props = {}) => ({ localName, ...props });

// ── the cases the banner exists for still raise it ──
{
  const p = freshPage();
  p.fire("error", { target: el("script", { src: `${ORIGIN}/js/main.js` }) });
  check("a module script that fails to load raises the banner", p.banner() !== null);
  check("the banner names the file", p.bannerText().includes("Failed to load: http://127.0.0.1:8000/js/main.js"));
}
{
  const p = freshPage();
  p.fire("error", { target: el("link", { rel: "stylesheet", href: `${ORIGIN}/css/dj.css` }) });
  check("the app's own stylesheet failing raises the banner", p.banner() !== null);
}
{
  const p = freshPage();
  p.fire("error", { target: p.window, message: "Uncaught Error: wiring blew up", error: new Error("wiring blew up") });
  check("a module that loads but throws raises the banner", p.bannerText().includes("wiring blew up"));
}
{
  const p = freshPage();
  p.fire("unhandledrejection", { reason: new TypeError("Failed to fetch dynamically imported module: /js/eq/eqGraphPanel.js") });
  check("an uncaught failed dynamic import raises the banner", p.bannerText().includes("eqGraphPanel.js"));
}

// ── content that fails to load never raises it (#1146) ──
for (const [what, target] of [
  ["a song cover <img>", el("img", { src: `${ORIGIN}/api/jobs/e2e0deadbeef/thumbnail` })],
  ["a cross-origin cover <img>", el("img", { src: "https://i.ytimg.com/vi/x/hqdefault.jpg" })],
  ["an <audio> element", el("audio", { src: `${ORIGIN}/api/jobs/x/stems/vocals.wav` })],
  ["a <video> element", el("video", { src: `${ORIGIN}/api/jobs/x/take.webm` })],
  ["a <source> element", el("source", { src: `${ORIGIN}/a.webm` })],
  ["an SVG <image>", el("image", { href: `${ORIGIN}/cover.png` })],
  ["a <link rel=icon>", el("link", { rel: "icon", href: `${ORIGIN}/favicon.ico` })],
]) {
  const p = freshPage();
  p.fire("error", { target });
  check(`${what} failing does not raise the banner`, p.banner() === null);
  check(`${what} failing is not logged as a boot failure`, p.logged.length === 0);
}

// ── the Google Fonts stylesheet is not part of the install ──
{
  const p = freshPage();
  p.fire("error", {
    target: el("link", { rel: "stylesheet", href: "https://fonts.googleapis.com/css2?family=Inter" }),
  });
  check("a cross-origin stylesheet (Google Fonts, offline) does not raise the banner", p.banner() === null);
}

// ── an image failing first does not use up the one report ──
{
  const p = freshPage();
  p.fire("error", { target: el("img", { src: `${ORIGIN}/gone.png` }) });
  p.fire("error", { target: el("script", { src: `${ORIGIN}/js/ui-chrome.js` }) });
  check(
    "a broken image before a broken script still lets the script be reported",
    p.bannerText().includes("ui-chrome.js"),
  );
}

// ── a ResizeObserver loop is a layout notice, not a start-up failure ──
for (const message of [
  "ResizeObserver loop completed with undelivered notifications.",
  "ResizeObserver loop limit exceeded",
]) {
  const p = freshPage();
  p.fire("error", { target: p.window, message, error: null });
  check(`"${message}" does not raise the banner`, p.banner() === null);
  check(`"${message}" is not logged as a boot failure`, p.logged.length === 0);
}
{
  const p = freshPage();
  p.fire("error", { target: p.window, message: "ResizeObserver loop completed with undelivered notifications.", error: null });
  p.fire("error", { target: p.window, message: "Uncaught TypeError: x is undefined", error: new TypeError("x is undefined") });
  check("a ResizeObserver notice first still lets a real error be reported", p.bannerText().includes("x is undefined"));
}
{
  const p = freshPage();
  p.fire("error", {
    target: p.window,
    message: "Uncaught Error: ResizeObserver loop in my code",
    error: new Error("ResizeObserver loop in my code"),
  });
  check("a thrown error that only mentions ResizeObserver still raises it", p.banner() !== null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
