// The notice shown when the desktop library list did not open whole (#1169).
//
// On start, a damaged user-data.json is set aside as user-data.json.corrupt-<n>
// and the library list comes back from its backup, one save older, or starts
// empty when the backup cannot be read either (desktop/src-tauri/src/
// store_file.rs). Before, only logs/setup.log said so. This says it on the
// page, with the full path of every file set aside, so the person can send it
// in or repair it by hand.
//
// Unlike the stop (storeStop.js) the page works on beneath it, so it does not
// cover the page or make it inert, and the Guide can point at it. It stays
// until OK, which tells the shell it was seen (utils.js dismissStoreNotice).
// Text comes in from the caller (main.js), so this module has no dependency on
// i18n and runs in a plain node test.

let shown = null;

/**
 * Show the notice, once: a `title`, a `message`, and when `kept` (full paths)
 * is not empty, `keptLabel` and each path. OK, labelled `okLabel`, removes it
 * and calls `onClose`. Later calls return the notice already shown. `doc` is
 * the document, a stand-in in tests.
 */
export function showStoreNotice({ title, message, keptLabel, kept = [], okLabel, onClose }, doc = document) {
  if (shown) return shown;
  const notice = doc.createElement("section");
  notice.id = "store-notice";
  notice.setAttribute("role", "alert");
  notice.setAttribute("aria-labelledby", "store-notice-title");
  const heading = doc.createElement("h2");
  heading.id = "store-notice-title";
  heading.className = "store-notice-title";
  heading.textContent = title;
  const msg = doc.createElement("p");
  msg.className = "store-notice-msg";
  msg.textContent = message;
  notice.append(heading, msg);
  if (kept.length) {
    const label = doc.createElement("p");
    label.className = "store-notice-kept";
    label.textContent = keptLabel;
    const list = doc.createElement("ul");
    list.className = "store-notice-files";
    for (const path of kept) {
      const item = doc.createElement("li");
      const code = doc.createElement("code");
      code.textContent = path;
      item.append(code);
      list.append(item);
    }
    notice.append(label, list);
  }
  const ok = doc.createElement("button");
  ok.type = "button";
  ok.className = "store-notice-ok";
  ok.textContent = okLabel;
  let release = () => {};
  ok.addEventListener("click", () => {
    release();
    notice.remove();
    shown = null;
    onClose?.();
  });
  notice.append(ok);
  doc.body.append(notice);
  release = reserveSpace(notice, doc);
  shown = notice;
  return notice;
}

/**
 * The notice sits where the #error box does, top right, and the box moves
 * down by the notice's height (--store-notice-space, daw.css), so neither
 * covers the other at any window width. Kept up to date as the notice's
 * height changes. Returns what gives the space back.
 */
function reserveSpace(notice, doc) {
  const root = doc.documentElement;
  if (!root?.style || typeof notice.getBoundingClientRect !== "function") return () => {};
  const GAP = 10;
  const update = () =>
    root.style.setProperty("--store-notice-space", `${Math.ceil(notice.getBoundingClientRect().height) + GAP}px`);
  update();
  const Observer = doc.defaultView?.ResizeObserver;
  const observer = Observer ? new Observer(update) : null;
  observer?.observe(notice);
  return () => {
    observer?.disconnect();
    root.style.removeProperty("--store-notice-space");
  };
}
