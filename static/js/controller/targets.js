// What a binding can drive (#1152). Pure; the Studio provider
// (studioTargets.js) and, in phase 2, DJ mode register here.
//
// A target is a set of functions, not a DOM element. A provider registers
//   { scope, active(), list(), resolve(id) }
// and resolve returns a descriptor:
//   {
//     id: "studio.lane.vocals.volume", scope: "studio",
//     kinds: ["absolute", "relative"] | ["toggle", "momentary"] | ["trigger"] | ...,
//     label(): string,
//     get(): number 0..1 (absolute targets, normalized for the binding's bits) | boolean,
//     set(n, bits), step(amount), toggle(), setOn(on), fire(),
//     toNormalized(value, bits), fromNormalized(n, bits), defaultStep,
//     seek: true for jumps and seeks (they also wait for a recording or a count-in),
//     element(): Element | null, available(): boolean,
//   }
// resolve returns null for a target this song or this build does not have: the
// binding is inactive, not an error.
//
// No target that deletes, resets or overwrites a person's files is ever
// registered here (plan section 12; phase 2 keeps that rule).

const providers = new Map(); // scope -> provider

export function registerProvider(provider) {
  if (!provider?.scope) throw new Error("a provider needs a scope");
  providers.set(provider.scope, provider);
}

export function unregisterProvider(scope) {
  providers.delete(scope);
}

/** The descriptor for `id`, or null when nothing provides it now. */
export function resolveTarget(id) {
  if (typeof id !== "string") return null;
  const scope = id.split(".", 1)[0];
  const p = providers.get(scope);
  if (!p) return null;
  try {
    return p.resolve(id) || null;
  } catch (err) {
    console.warn("[controllers] target lookup failed:", err);
    return null;
  }
}

/** Every target that exists now, for one scope or all. */
export function listTargets(scope = null) {
  const out = [];
  for (const [s, p] of providers) {
    if (scope && s !== scope) continue;
    try {
      out.push(...(p.list() || []));
    } catch (err) {
      console.warn("[controllers] target list failed:", err);
    }
  }
  return out;
}

/** Whether the provider for this scope is the one showing. Unknown scopes are not. */
export function scopeActive(scope) {
  const p = providers.get(scope);
  if (!p) return false;
  try {
    return Boolean(p.active());
  } catch (err) {
    console.warn("[controllers] scope check failed:", err);
    return false;
  }
}

/** True when this build knows the target's scope at all ("Not available in this version" otherwise). */
export function scopeKnown(scope) {
  return providers.has(scope);
}

/**
 * Whether a target's element can be used now: connected, shown, not disabled
 * and not inside [inert] (Karaoke and Performance set it on #lanes). A target
 * with no element (the transport's seek) is judged by the provider alone.
 */
export function elementUsable(el) {
  if (!el) return true;
  if (!el.isConnected) return false;
  if (el.closest("[inert]")) return false;
  if (el.disabled || el.getAttribute?.("aria-disabled") === "true") return false;
  return el.getClientRects().length > 0;
}

/** For tests. */
export function resetTargets() {
  providers.clear();
}
