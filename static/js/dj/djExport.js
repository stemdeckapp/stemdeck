// DJ Mode, Export (still a preview, tagged so in the Record mix menu): render
// the mix to one file, and the cue sheet or track list that marks where each
// song starts in it.
//
// Loudness matching reads each song's measured loudness (the library's
// LUFS) and turns every song to the set's median, so no song jumps out.
//
// MOCKUP: Render runs a progress bar and writes nothing. The cue sheet and
// track list are real text from the set (the Queue) as the Timeline lays it
// out, the cue sheet with the FILE type of the format chosen
// (djModel.cueFileType), and Copy and Download work.

import { t } from "../i18n.js";
import { el, button, tx, icon, makeSwitch, makeSelect } from "./djUi.js";
import { dj, layout } from "./djStore.js";
import { cueSheet, trackList, markTimes, fmtClock } from "./djModel.js";

// FAKE: the stages a render would report.
const STAGES = ["dj.ex.stage.stretch", "dj.ex.stage.mix", "dj.ex.stage.loudness", "dj.ex.stage.write"];
const RENDER_MS = 4200;

export function createExportView() {
  const root = el("section", "dj-export");
  const opts = { name: t("dj.setName"), format: "wav", rate: "48000", match: true, normalise: true, stems: false, sheet: "cue" };

  // ── Render card ──
  const render = el("div", "dj-card dj-ex-render");
  const rHead = el("div", "dj-card-head");
  rHead.append(tx(el("h3", "dj-card-title"), "dj.ex.renderTitle"), tx(el("p", "dj-card-hint"), "dj.ex.renderHint"));
  const nameBox = el("label", "dj-field dj-ex-name");
  nameBox.append(tx(el("span", "dj-select-label"), "dj.ex.fileName"));
  const name = el("input", "dj-input");
  name.type = "text";
  name.value = opts.name;
  name.addEventListener("input", () => { opts.name = name.value; paintSheet(); });
  nameBox.append(name);
  const format = makeSelect("dj-ex-format", "dj.ex.format", [["wav", "dj.ex.fmt.wav"], ["flac", "dj.ex.fmt.flac"], ["mp3", "dj.ex.fmt.mp3"]], opts.format, (v) => { opts.format = v; paintSheet(); });
  const rate = makeSelect("dj-ex-rate", "dj.ex.rate", [["44100", "dj.ex.rate44"], ["48000", "dj.ex.rate48"]], opts.rate, (v) => { opts.rate = v; });
  const row = el("div", "dj-ex-row");
  row.append(format.wrap, rate.wrap);
  const match = makeSwitch("dj-ex-match", "dj.ex.match", opts.match, (on) => { opts.match = on; paintGains(); });
  const normalise = makeSwitch("dj-ex-normalise", "dj.ex.normalise", opts.normalise, (on) => { opts.normalise = on; });
  const stems = makeSwitch("dj-ex-stems", "dj.ex.stems", opts.stems, (on) => { opts.stems = on; });
  const switches = el("div", "dj-ex-switches");
  switches.append(match.b, normalise.b, stems.b);

  const gains = el("div", "dj-ex-gains");

  const go = button("dj-btn dj-btn-primary dj-ex-go", () => startRender());
  go.append(icon("export", 16), tx(el("span"), "dj.ex.render"));
  const progress = el("div", "dj-progress");
  progress.setAttribute("role", "progressbar");
  progress.setAttribute("aria-valuemin", "0");
  progress.setAttribute("aria-valuemax", "100");
  tx(progress, "dj.ex.progressAria", "aria-label");
  const progressFill = el("span", "dj-progress-fill");
  progress.append(progressFill);
  progress.hidden = true;
  const status = el("p", "dj-ex-status");
  status.setAttribute("role", "status");
  const goRow = el("div", "dj-ex-go-row");
  goRow.append(go, status);
  render.append(rHead, nameBox, row, switches, gains, goRow, progress);

  // ── Cue sheet card ──
  const sheet = el("div", "dj-card dj-ex-sheet");
  const sHead = el("div", "dj-card-head");
  sHead.append(tx(el("h3", "dj-card-title"), "dj.ex.sheetTitle"), tx(el("p", "dj-card-hint"), "dj.ex.sheetHint"));
  const kind = makeSelect("dj-ex-kind", "dj.ex.sheetKind", [["cue", "dj.ex.kind.cue"], ["list", "dj.ex.kind.list"]], opts.sheet, (v) => { opts.sheet = v; paintSheet(); });
  const text = el("textarea", "dj-ex-text");
  text.readOnly = true;
  text.spellcheck = false;
  tx(text, "dj.ex.sheetAria", "aria-label");
  const copy = button("dj-btn dj-btn-quiet dj-ex-copy", async () => {
    try {
      await navigator.clipboard.writeText(text.value);
      sheetStatus.textContent = t("dj.ex.copied");
    } catch (err) {
      console.warn("[dj] copying the cue sheet failed:", err);
      text.select();
      sheetStatus.textContent = t("dj.ex.copyFailed");
    }
  });
  copy.append(icon("copy", 15), tx(el("span"), "dj.ex.copy"));
  const download = button("dj-btn dj-btn-quiet dj-ex-download", () => {
    const blob = new Blob([text.value], { type: "text/plain" });
    const a = el("a");
    a.href = URL.createObjectURL(blob);
    a.download = sheetFileName();
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  download.append(icon("file", 15), tx(el("span"), "dj.ex.download"));
  const sheetStatus = el("span", "dj-ex-status");
  sheetStatus.setAttribute("role", "status");
  const sheetActs = el("div", "dj-ex-go-row");
  sheetActs.append(copy, download, sheetStatus);
  sheet.append(sHead, kind.wrap, text, sheetActs);

  root.append(render, sheet);

  const ext = () => ({ wav: "wav", flac: "flac", mp3: "mp3" }[opts.format]);
  const safeName = () => (opts.name || t("dj.setName")).replace(/[\\/:*?"<>|]+/g, " ").trim() || "mix";
  const sheetFileName = () => `${safeName()}.${opts.sheet === "cue" ? "cue" : "txt"}`;

  function paintSheet() {
    const lay = layout();
    const tracks = dj.set.map((tr) => ({ title: tr.title, artist: tr.artist }));
    text.value = opts.sheet === "cue"
      ? cueSheet({ title: opts.name || t("dj.setName"), performer: t("dj.ex.performer"), file: `${safeName()}.${ext()}`, tracks, layout: lay })
      : trackList({ tracks, layout: lay });
    sheetStatus.textContent = "";
  }

  function paintGains() {
    gains.replaceChildren();
    gains.hidden = !opts.match;
    if (!opts.match) return;
    const known = dj.set.map((tr) => tr.lufs).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!known.length) return;
    const target = known[Math.floor(known.length / 2)];
    const marks = markTimes(layout());
    const table = el("table", "dj-ex-table");
    const head = el("tr");
    for (const k of ["dj.ex.col.at", "dj.ex.col.song", "dj.ex.col.lufs", "dj.ex.col.gain"]) head.append(tx(el("th"), k));
    const thead = el("thead");
    thead.append(head);
    const body = el("tbody");
    dj.set.forEach((tr, i) => {
      const r = el("tr");
      const g = Number.isFinite(tr.lufs) ? target - tr.lufs : null;
      r.append(
        el("td", "dj-num", fmtClock(marks[i])),
        el("td", "", tr.title),
        el("td", "dj-num", Number.isFinite(tr.lufs) ? tr.lufs.toFixed(1) : "-"),
        el("td", `dj-num ${g != null && Math.abs(g) >= 1.5 ? "is-big" : ""}`, g == null ? "-" : t("dj.ex.db", { db: `${g > 0 ? "+" : g < 0 ? "−" : ""}${Math.abs(g).toFixed(1)}` })),
      );
      body.append(r);
    });
    table.append(thead, body);
    const cap = el("p", "dj-ex-cap", t("dj.ex.matchCaption", { lufs: target.toFixed(1) }));
    gains.append(cap, table);
  }

  let timer = 0;
  function startRender() {
    if (timer) return;
    go.disabled = true;
    progress.hidden = false;
    const start = performance.now();
    const step = () => {
      const f = Math.min(1, (performance.now() - start) / RENDER_MS);
      progressFill.style.width = `${f * 100}%`;
      progress.setAttribute("aria-valuenow", String(Math.round(f * 100)));
      status.textContent = f < 1 ? t(STAGES[Math.min(STAGES.length - 1, Math.floor(f * STAGES.length))]) : t("dj.ex.doneMock", { file: `${safeName()}.${ext()}` });
      if (f < 1) timer = requestAnimationFrame(step);
      else {
        timer = 0;
        go.disabled = false;
      }
    };
    timer = requestAnimationFrame(step);
  }

  function paint() {
    paintSheet();
    paintGains();
  }

  paint();
  return {
    el: root,
    hide() {
      if (timer) cancelAnimationFrame(timer);
      timer = 0;
      go.disabled = false;
      progress.hidden = true;
      status.textContent = "";
    },
    update(what) {
      if (what === "zoom" || what === "peaks" || what === "now" || what === "run") return;
      paint();
    },
  };
}
