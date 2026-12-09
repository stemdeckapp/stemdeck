// The mapping document, loaded from and saved to /api/controllers (#1150, #1152).
//
// Every edit is an operation (mappingSchema.applyOperation) applied to the last
// loaded document and sent with that document's revision. On a 409 the store
// takes the current document the server answered with, applies the same
// operation to it and tries again, at most MAX_TRIES times. Two tabs, or the
// web app and the desktop app on one server, therefore never overwrite each
// other's change (risk R3). Writes happen on Learn and editor actions, never on
// fader moves, so they are not debounced.
//
// `fetchFn` is injectable so the node test can drive the 409 path.

import { applyOperation, emptyDocument, isReadOnly, migrate, validateDocument } from "./mappingSchema.js";

export const MAX_TRIES = 3;
const URL = "/api/controllers";

export class StoreError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code; // "readOnly" | "conflict" | "failed" | "invalid"
  }
}

export function createMappingStore({ fetchFn = (...a) => fetch(...a) } = {}) {
  let doc = emptyDocument();
  let recovered = false;
  let loaded = false;
  const listeners = new Set();

  function notify() {
    for (const fn of listeners) {
      try {
        fn(doc);
      } catch (err) {
        console.warn("[controllers] store listener failed:", err);
      }
    }
  }

  function take(next) {
    const v = validateDocument(next);
    if (!v.ok) {
      console.warn("[controllers] the server sent a document this build cannot read:", v.errors.slice(0, 3));
      throw new StoreError("invalid");
    }
    doc = v.readOnly ? next : migrate(next);
  }

  /** Read the document. A failure leaves an empty, read-only-until-loaded state. */
  async function load() {
    const r = await fetchFn(URL, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new StoreError("failed", `HTTP ${r.status}`);
    const body = await r.json();
    take(body.document);
    recovered = Boolean(body.recovered);
    loaded = true;
    notify();
    return doc;
  }

  /**
   * Apply `op` and save it. `backup` asks the server to keep a copy of the
   * previous file first (imports and Remove all). Returns the saved document.
   */
  async function edit(op, { backup = false } = {}) {
    if (!loaded) await load();
    if (isReadOnly(doc)) throw new StoreError("readOnly");
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      const next = applyOperation(doc, op);
      const r = await fetchFn(URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ baseRevision: doc.revision, document: next, backup }),
      });
      if (r.ok) {
        const { revision } = await r.json();
        doc = { ...next, revision };
        recovered = false;
        notify();
        return doc;
      }
      if (r.status === 409) {
        const body = await r.json().catch(() => null);
        if (!body?.document) throw new StoreError("conflict");
        take(body.document);
        notify();
        if (isReadOnly(doc)) throw new StoreError("readOnly");
        continue;
      }
      if (r.status === 413 || r.status === 422) throw new StoreError("invalid", `HTTP ${r.status}`);
      throw new StoreError("failed", `HTTP ${r.status}`);
    }
    throw new StoreError("conflict");
  }

  return {
    load,
    edit,
    get document() {
      return doc;
    },
    get recovered() {
      return recovered;
    },
    get loaded() {
      return loaded;
    },
    get readOnly() {
      return isReadOnly(doc);
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
