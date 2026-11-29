// The page-wide stop for a desktop library list that cannot be opened (#1023).
//
// When the shell cannot open user-data.json, the page reads and writes
// nothing more (utils.js), so it must say so and keep saying so. This is its
// own overlay, not the shared #error box: that box has a close button, closes
// on Escape, is cleared by every import submit (clearImportError) and replaced
// by any later showError, and the page would then be stopped with no message.
// The overlay has no close control; its one button, Try again, loads the page
// afresh, which opens the store again. The page beneath is made inert, since
// nothing in it works any more. Text comes in from the caller (main.js), so
// this module has no dependency on i18n and runs in a plain node test.

let shown = null;

/**
 * Show the stop, once: `message` (already translated), a Try again button
 * labelled `retryLabel` that calls `onRetry`. Later calls return the overlay
 * already shown. `doc` is the document, a stand-in in tests.
 */
export function showStoreStop({ message, retryLabel, onRetry }, doc = document) {
  if (shown) return shown;
  const overlay = doc.createElement("div");
  overlay.id = "store-stop";
  overlay.setAttribute("role", "alertdialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "store-stop-msg");
  const card = doc.createElement("div");
  card.className = "store-stop-card";
  const msg = doc.createElement("p");
  msg.id = "store-stop-msg";
  msg.className = "store-stop-msg";
  msg.textContent = message;
  const retry = doc.createElement("button");
  retry.type = "button";
  retry.className = "store-retry-btn";
  retry.textContent = retryLabel;
  retry.addEventListener("click", () => {
    retry.disabled = true;
    onRetry();
  });
  card.append(msg, retry);
  overlay.append(card);
  doc.getElementById("app")?.setAttribute("inert", "");
  doc.body.append(overlay);
  retry.focus();
  shown = overlay;
  return overlay;
}
