// The featured artist at the top of We Recommend (static/js/featuredArtist.js, #1092):
// which entry is current, what the grid leaves out, and how an image is drawn.
// There is no "Previously featured" row: an earlier featured artist is an
// ordinary partner in the grid again.
//
// Run:  node tests/js/featured-artist.test.mjs

import {
  findMember,
  resolveFeatured,
  pickFeatured,
  groupsWithout,
  imageShape,
  featuredTextKey,
  FEATURED_ARTISTS,
} from "../../static/js/featuredArtist.js";
import { TRANSLATIONS, hasKey } from "../../static/js/i18n.js";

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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const GROUPS = [
  { labelKey: "cat.artists", members: [{ name: "Ana", logo: "/a.webp" }, { name: "Bea" }, { name: "Cid" }] },
  { labelKey: "cat.gear", members: [{ name: "Dan" }] },
];
const entry = (name) => ({ id: name.toLowerCase(), name });

// ── findMember ──
check("a member is found by its exact name", findMember(GROUPS, "Dan")?.name === "Dan");
check("a name nobody has is null", findMember(GROUPS, "Zed") === null);
check("no name is null", findMember(GROUPS, "") === null && findMember(GROUPS, undefined) === null);
check("no groups is null", findMember(undefined, "Ana") === null);

// ── pickFeatured: current ──
{
  const { current } = pickFeatured([entry("Ana")], GROUPS);
  check("one entry is the current one", current?.entry.name === "Ana");
  check("the current entry carries its member (photo, role)", current?.member.logo === "/a.webp");
}
{
  const { current } = pickFeatured([entry("Ana", "2026-11"), entry("Bea", "2026-12")], GROUPS);
  check("the last entry is the current one", current?.entry.name === "Bea");
}
{
  const { current } = pickFeatured([], GROUPS);
  check("an empty list has no current entry, so no card", current === null);
}
check("no list at all has no current entry", pickFeatured(undefined, GROUPS).current === null);

// ── pickFeatured: an entry that names nobody ──
{
  const { current } = pickFeatured([entry("Ana"), entry("Zed")], GROUPS);
  check("a last entry that names nobody is skipped: the one before is current", current?.entry.name === "Ana");
}
{
  const { current } = pickFeatured([entry("Zed"), entry("Ana")], GROUPS);
  check("an earlier entry that names nobody is skipped", current?.entry.name === "Ana");
}
check("only entries that name nobody: no card", pickFeatured([entry("Zed")], GROUPS).current === null);
check("resolveFeatured keeps only entries that name a member",
  same(resolveFeatured([entry("Zed"), entry("Bea"), null], GROUPS).map((r) => r.entry.name), ["Bea"]));

// ── groupsWithout ──
{
  const shown = groupsWithout(GROUPS, "Bea");
  check("the current artist is left out of the grid", same(shown[0].members.map((m) => m.name), ["Ana", "Cid"]));
  check("other groups are untouched", same(shown[1].members.map((m) => m.name), ["Dan"]));
  check("FRIEND_GROUPS itself is not changed", GROUPS[0].members.length === 3);
}
check("a group left with no one is dropped", same(groupsWithout(GROUPS, "Dan").map((g) => g.labelKey), ["cat.artists"]));
check("no current artist leaves the grid whole", groupsWithout(GROUPS, undefined) === GROUPS);
check("a name nobody has leaves every member", groupsWithout(GROUPS, "Zed").flatMap((g) => g.members).length === 4);
{
  const list = [entry("Ana", "2026-11"), entry("Bea", "2026-12")];
  const { current } = pickFeatured(list, GROUPS);
  const names = groupsWithout(GROUPS, current.entry.name).flatMap((g) => g.members.map((m) => m.name));
  check("an earlier featured artist stays in the grid", names.includes("Ana") && !names.includes("Bea"));
}

// ── imageShape: a photo is cropped, a wordmark is shown whole ──
check("a profile photo is a photo", imageShape({ logo: "/a.jpg", avatar: true }) === "photo");
check("an image without avatar is a wordmark", imageShape({ logo: "/w.png" }) === "logo");
check("no image is none", imageShape({ name: "X" }) === "none");
check("no member is none", imageShape(undefined) === "none");

// ── FEATURED_ARTISTS itself: read from the data, so a new featured artist
//    is a change to the list alone ──
{
  const ids = FEATURED_ARTISTS.map((e) => e.id);
  check("every entry has a unique id", new Set(ids).size === ids.length && ids.every(Boolean), ids.join(", "));
  for (const e of FEATURED_ARTISTS) {
    check(`${e.id}: has a name`, typeof e.name === "string" && e.name.trim().length > 0);
    check(`${e.id}: every link is https with a label`,
      (e.links || []).every((l) => l.label && /^https:\/\//.test(l.url)), JSON.stringify(e.links));
    if (e.track) {
      check(`${e.id}: its track has a title and an https link`, Boolean(e.track.title) && /^https:\/\//.test(e.track.url));
      check(`${e.id}: its track kind is a key every full table has`, Object.entries(TRANSLATIONS)
        .filter(([lang]) => lang !== "pt-PT").every(([, table]) => e.track.kindKey in table));
    }
    if (e.quoteKey) {
      const missing = Object.entries(TRANSLATIONS)
        .filter(([lang, table]) => lang !== "pt-PT" && !(e.quoteKey in table)).map(([lang]) => lang);
      check(`${e.id}: its quote is in every full table`, missing.length === 0, missing.join(", "));
    }
  }
  // A placeholder quote can never ship. Bracketed capitals ("[SOMETHING
  // PENDING]") or a value starting with PLACEHOLDER, in any table, pt-PT too.
  const latest = FEATURED_ARTISTS.at(-1);
  if (latest?.quoteKey) {
    const placeholder = (v) => /\[[A-Z][A-Z ]*\]/.test(v) || /^\s*PLACEHOLDER/.test(v);
    const held = Object.entries(TRANSLATIONS)
      .filter(([, table]) => typeof table[latest.quoteKey] === "string" && placeholder(table[latest.quoteKey]))
      .map(([lang]) => lang);
    check(`${latest.id}: no table holds a placeholder quote`, held.length === 0, held.join(", "));
    check("the placeholder test catches a pending quote", placeholder("[" + "QUOTE " + "PENDING]") && placeholder("PLACEHOLDER text"));
    check("and lets a real quote through", !placeholder(TRANSLATIONS.en[latest.quoteKey] || ""));
  }
  // A quote key no entry names is a leftover from an artist taken off the list.
  const named = new Set(FEATURED_ARTISTS.map((e) => e.quoteKey).filter(Boolean));
  const orphans = Object.keys(TRANSLATIONS.en).filter((k) => k.startsWith("friends.featured.quote.") && !named.has(k));
  check("no quote is left for an artist no longer on the list", orphans.length === 0, orphans.join(", "));
  // The list as the card sees it: groups made from the entries' own names, so
  // this checks the list (order, duplicates), not who is in FRIEND_GROUPS.
  const groups = [{ members: FEATURED_ARTISTS.map((e) => ({ name: e.name })) }];
  const { current } = pickFeatured(FEATURED_ARTISTS, groups);
  check("the last entry is the current one", current?.entry === FEATURED_ARTISTS.at(-1));
  check("pickFeatured offers no earlier-artist list", !("previous" in pickFeatured(FEATURED_ARTISTS, groups)));
}

// ── bioKey: a longer text in place of the short role ──
{
  const member = { name: "Ana", roleKey: "friends.role.ana" };
  const has = (k) => k === "friends.role.ana" || k === "bio.ana";
  check("a bioKey a table has replaces the role", featuredTextKey({ bioKey: "bio.ana" }, member, has) === "bio.ana");
  check("no bioKey shows the role", featuredTextKey({}, member, has) === "friends.role.ana");
  check("a bioKey no table has falls back to the role", featuredTextKey({ bioKey: "bio.nobody" }, member, has) === "friends.role.ana");
  check("no bioKey and no role is null", featuredTextKey({}, { name: "Bea" }, has) === null);
  for (const e of FEATURED_ARTISTS) {
    if (!e.bioKey) continue;
    const missing = Object.entries(TRANSLATIONS)
      .filter(([lang, table]) => lang !== "pt-PT" && !(e.bioKey in table)).map(([lang]) => lang);
    check(`${e.id}: its bio is in every full table`, missing.length === 0, missing.join(", "));
  }
  check("GOATWOLF is the current featured artist", FEATURED_ARTISTS.at(-1)?.name === "GOATWOLF");
  check("GOATWOLF has Instagram as the only link",
    same(FEATURED_ARTISTS.at(-1)?.links, [{ label: "Instagram", url: "https://www.instagram.com/prodbygoatwolf/" }]));
}

// ── hasKey: how the card decides to draw a quote at all ──
check("a key a table has is there", hasKey("friends.featured.startHere"));
check("a key no table has is not, so the card draws no quote", !hasKey("friends.featured.quote.nobodyAtAll"));

// ── The strings the card reads ──
const KEYS = [
  "friends.taglineAsk", "friends.featured.label", "friends.featured.startHere",
  "friends.featured.kind.single", "friends.featured.release", "friends.featured.listen",
  "friends.featured.trackAria",
];
for (const [lang, table] of Object.entries(TRANSLATIONS)) {
  if (lang === "pt-PT") continue; // a variant: resolves through pt
  const missing = KEYS.filter((k) => !(k in table));
  check(`${lang} has every featured-artist string`, missing.length === 0, missing.join(", "));
  check(`${lang} track name keeps {title} and {artist}`,
    table["friends.featured.trackAria"]?.includes("{title}") && table["friends.featured.trackAria"]?.includes("{artist}"));
}
// The design has no monthly cadence: the card stays until the next entry.
const monthly = /del mes|of the month|du mois|do mês|des Monats/i;
const promises = Object.values(TRANSLATIONS).flatMap((table) =>
  ["friends.featured.label", "help.recommend"]
    .filter((k) => monthly.test(table[k] || "")).map((k) => `${k}: ${table[k]}`));
check("no label promises a featured artist every month", promises.length === 0, promises.join(" | "));
// The removed row leaves no string behind in any table.
const leftovers = Object.entries(TRANSLATIONS).flatMap(([lang, table]) =>
  ["friends.featured.previous", "friends.featured.previousGo", "help.featuredPrevious"]
    .filter((k) => k in table).map((k) => `${lang}:${k}`));
check("no Previously featured string is left in any table", leftovers.length === 0, leftovers.join(", "));
const allText = Object.values(TRANSLATIONS)
  .flatMap((table) => Object.entries(table))
  .filter(([k]) => k.startsWith("friends.") || k.startsWith("help.featured") || k.startsWith("help.friend") || k === "help.recommend")
  .map(([, v]) => v)
  .join("\n");
check("no em dash in the We Recommend strings", !allText.includes(String.fromCharCode(0x2014)));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
