// Small rules for keeping what a person is using in place while a view
// repaints. Plain functions over the few DOM members they touch, so
// tests/js/dom-keep.test.mjs runs them in node with stand-ins.

/**
 * Make `parent`'s children exactly `nodes`, in that order, without ever
 * moving a node that is already a child. A node that is taken out and put
 * back loses focus and the caret (the browser blurs it), so the ones not
 * wanted are removed first, then each wanted node is put where it belongs:
 * a node already there stays where it is, and the new ones go around it.
 */
export function placeChildren(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.children]) {
    if (!wanted.has(child)) parent.removeChild(child);
  }
  nodes.forEach((node, i) => {
    const at = parent.children[i] || null;
    if (at !== node) parent.insertBefore(node, at);
  });
}

/**
 * `fn` as a listener `subscribe` takes (it returns its own unsubscribe),
 * for as long as `target` is in the document: the first call after
 * `target` has left unsubscribes it instead of running. Settings builds a
 * new dialog each time it opens, so a listener that outlived its dialog
 * would paint a detached one, and pile up with every opening.
 */
export function untilGone(target, subscribe, fn) {
  let off = null;
  const run = (...args) => {
    if (!target.isConnected) {
      if (off) off();
      off = null;
      return;
    }
    fn(...args);
  };
  off = subscribe(run);
  return run;
}

/**
 * A counter for reads that may finish out of order: take a ticket before
 * the read, and keep its answer only if no later read was started since.
 */
export function latestOnly() {
  let last = 0;
  return {
    ticket: () => ++last,
    isLatest: (ticket) => ticket === last,
  };
}
