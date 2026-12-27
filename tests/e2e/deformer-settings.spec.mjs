// DeFormer in Settings: its one row in Models (static/js/deformerSetup.js,
// deformerView.js), with its terms said in full, the terms box that Use this
// folder needs, each refusal in the page's own words and which of its two
// weights files the folder holds; and "Use DeFormer for all stems" in
// Separation (separationSettings.js), which writes all five choices.
//
// GET /api/models, /api/models/deformer and the per-stem fields of
// /api/settings are answered here, so no weights are needed and nothing is
// written to the shared backend. The words are pinned in
// tests/js/deformer-view.test.mjs; the routes in tests/test_deformer_api.py.

import { test, expect } from "@playwright/test";
import { seedLibrary, fulfillFromServer } from "./helpers.mjs";

const STEMS5 = ["vocals", "drums", "bass", "guitar", "piano"];
const SOURCE = { author: "Meta AI (Tal, Adi)", url: "https://huggingface.co/facebook/DeFormer" };
const entry = (id, name, state) => ({
  id, group: "separation", use: "stems", name, stems: STEMS5, license: "CC BY-NC 4.0", source: SOURCE,
  state, size_bytes: null, download_bytes: null, available: true, downloadable: false,
});
const DEMUCS = {
  id: "htdemucs_6s", group: "separation", use: "stems", name: "HT Demucs 6 stems",
  stems: ["vocals", "drums", "bass", "guitar", "piano", "other"], license: "MIT", state: "downloaded",
  size_bytes: 54_996_327, download_bytes: 54_996_327, available: true, downloadable: true,
};
const FILES = {
  deformer_m: { file: "deformer_m.pt", size: 610_106_807, ready: false },
  deformer_s: { file: "deformer_s.pt", size: 184_163_829, ready: false },
};
const NOT_SET = {
  folder: null, state: "not_set", error: null, terms_accepted: false, installable: true,
  models: FILES, suggested_folder: "/data/models/deformer", anywhere: true,
};
const FOLDER = "/home/me/deformer";
// The status each refusal comes with (app/api/config.py _DEFORMER_REFUSALS).
const REFUSALS = {
  terms: [400, "Tick the box to accept the terms first."],
  outside: [403, "From another device, only a folder inside StemDeck's models folder can be chosen."],
  network: [422, "Choose a folder on this computer, not a network location."],
  not_a_folder: [422, "That folder does not exist. Type its full path."],
  missing_files: [422, "The folder must hold deformer_m.pt or deformer_s.pt, as downloaded from Hugging Face."],
  unknown_weights: [422, "A weights file in that folder is not the published DeFormer file. Download it again from Hugging Face."],
};

/** Answer the Models list and DeFormer's setup. A save makes only S ready. */
async function stubModels(page, { setup = NOT_SET, refuse = null } = {}) {
  const seen = { posts: [], deletes: 0 };
  let current = setup;
  await page.route("**/api/models", (route) => {
    const sReady = current.models?.deformer_s?.ready === true;
    const mReady = current.models?.deformer_m?.ready === true;
    return route.fulfill({ json: {
      models: [DEMUCS, entry("deformer_m", "DeFormer-M", mReady ? "downloaded" : "not_set"), entry("deformer_s", "DeFormer-S", sReady ? "downloaded" : "not_set")],
      remove: false,
    } });
  });
  await page.route(/\/api\/my-models(\/.*)?$/, (route) => route.fulfill({ status: 404, json: { detail: "Not Found" } }));
  await page.route("**/api/models/deformer", async (route) => {
    const method = route.request().method();
    if (method === "POST") {
      seen.posts.push(route.request().postDataJSON());
      if (refuse) {
        const [status] = REFUSALS[refuse];
        return route.fulfill({ status, json: { detail: "server words, never shown", code: refuse } });
      }
      current = {
        ...current, folder: FOLDER, state: "ready", terms_accepted: true,
        models: { ...FILES, deformer_s: { ...FILES.deformer_s, ready: true } },
      };
      return route.fulfill({ json: current });
    }
    if (method === "DELETE") {
      seen.deletes += 1;
      current = { ...current, folder: null, state: "not_set", models: FILES };
      return route.fulfill({ json: current });
    }
    return route.fulfill({ json: current });
  });
  return seen;
}

async function openModels(page) {
  await seedLibrary(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator("#settingsBtn").click();
  await page.locator('.settings-tab[data-tab="models"]').click();
  const row = page.locator('.models-row[data-model="deformer"]');
  await expect(row).toBeVisible();
  return row;
}

test("one DeFormer row: its terms in full, and Use waits for a folder and the box", async ({ page }) => {
  await stubModels(page);
  const row = await openModels(page);
  // Both models are one row, never two.
  await expect(page.locator('.models-row[data-model="deformer_m"], .models-row[data-model="deformer_s"]')).toHaveCount(0);
  await expect(row.locator(".models-name")).toHaveText("DeFormer");
  await expect(row.locator(".models-purpose")).toHaveText(
    "Separates a song into stems with the DeFormer model: drums, bass, vocals, piano and guitar, with the extra instruments planned. You download its weights yourself.",
  );
  await expect(row.locator(".models-licence")).toHaveText("Licence: CC BY-NC 4.0.");
  const link = row.locator(".models-source a");
  await expect(link).toHaveAttribute("href", "https://huggingface.co/facebook/DeFormer");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(row.locator(".models-state")).toHaveText("Not set up");
  await expect(row.locator("button.models-download")).toHaveCount(0);
  const terms = row.locator(".models-deformer-term");
  await expect(terms).toHaveText([
    "DeFormer is released by Meta under CC BY-NC 4.0: for non-commercial use only.",
    "StemDeck does not supply these weights and never downloads them. Accept their terms on Hugging Face (huggingface.co/facebook/DeFormer), download deformer_m.pt (610 MB) or deformer_s.pt (184 MB), and choose the folder that holds them.",
    "DeFormer: Tal and Adi, ICLR 2027, arXiv 2612.27220.",
  ]);
  await expect(row.locator(".models-deformer-folder")).toHaveAttribute("placeholder", "For example /data/models/deformer");
  // No folder yet: no file lines, no Forget.
  await expect(row.locator(".models-deformer-files")).toBeHidden();
  await expect(row.locator(".models-deformer-forget")).toBeHidden();
  const use = row.locator(".models-deformer-use");
  await expect(use).toBeDisabled();
  await row.locator(".models-deformer-folder").fill(FOLDER);
  await expect(use).toBeDisabled();
  await row.locator(".models-deformer-accept-input").check();
  await expect(use).toBeEnabled();
  await row.locator(".models-deformer-accept-input").uncheck();
  await expect(use).toBeDisabled();
});

test("Use this folder sends the folder with the terms, then shows which file is ready", async ({ page }) => {
  const seen = await stubModels(page);
  const row = await openModels(page);
  await row.locator(".models-deformer-folder").fill(`  ${FOLDER}  `);
  await row.locator(".models-deformer-accept-input").check();
  await row.locator(".models-deformer-use").click();
  await expect(row.locator(".models-deformer-msg")).toHaveText("Ready. Choose DeFormer for the stems in Settings, Separation. Experimental: no complete separation has been run with it yet.");
  expect(seen.posts).toEqual([{ folder: FOLDER, accept_terms: true }]);
  await expect(row.locator(".models-deformer-file")).toHaveText([
    "deformer_m.pt (610 MB): not in this folder",
    "deformer_s.pt (184 MB): checked and ready",
  ]);
  // The list reads its state again: the badge follows.
  await expect(page.locator('.models-row[data-model="deformer"] .models-state')).toHaveText("Ready");
  // The terms box is ticked again for the next folder.
  await expect(page.locator(".models-deformer-accept-input")).not.toBeChecked();
  await page.locator(".models-deformer-forget").click();
  await expect(page.locator(".models-deformer-msg")).toHaveText("StemDeck no longer uses this folder. Its files were not touched.");
  expect(seen.deletes).toBe(1);
  await expect(page.locator(".models-deformer-files")).toBeHidden();
});

test("a ready folder opened again shows its files and Forget", async ({ page }) => {
  await stubModels(page, { setup: {
    ...NOT_SET, folder: FOLDER, state: "ready", terms_accepted: true,
    models: { deformer_m: { ...FILES.deformer_m, ready: true }, deformer_s: { ...FILES.deformer_s, ready: true } },
  } });
  const row = await openModels(page);
  await expect(row.locator(".models-state")).toHaveText("Ready");
  await expect(row.locator(".models-deformer-folder")).toHaveValue(FOLDER);
  await expect(row.locator(".models-deformer-file")).toHaveText([
    "deformer_m.pt (610 MB): checked and ready",
    "deformer_s.pt (184 MB): checked and ready",
  ]);
  await expect(row.locator(".models-deformer-forget")).toBeVisible();
});

for (const [code, [status, sentence]] of Object.entries(REFUSALS)) {
  test(`a ${code} refusal (${status}) says why in the page's words`, async ({ page }) => {
    await stubModels(page, { refuse: code });
    const row = await openModels(page);
    await row.locator(".models-deformer-folder").fill(FOLDER);
    await row.locator(".models-deformer-accept-input").check();
    await row.locator(".models-deformer-use").click();
    const msg = row.locator(".models-deformer-msg");
    await expect(msg).toHaveText(sentence);
    await expect(msg).not.toContainText("server words");
    await expect(msg).toHaveAttribute("data-kind", "error");
  });
}

test("from another device the row says where the folder must be", async ({ page }) => {
  await stubModels(page, { setup: { ...NOT_SET, anywhere: false } });
  const row = await openModels(page);
  await expect(row.locator(".models-deformer-where")).toHaveText(
    "From another device, only a folder inside /data/models/deformer can be chosen.",
  );
});

// ── Settings, Separation ──

const catalogModel = (id, available) => ({
  name: id === "deformer_m" ? "DeFormer-M" : "DeFormer-S", engine: "deformer", license: "CC BY-NC 4.0",
  download_bytes: 0, cpu_rtf: id === "deformer_m" ? 8 : 3, gpu_rtf: 0.3, available, downloaded: available,
  note_key: `settings.stemModels.note.${id}`, brought: true, requires_terms: true, terms_accepted: available,
  installable: true, weights_file: `${id}.pt`, weights_bytes: id === "deformer_m" ? 610_106_807 : 184_163_829,
});

/** Answer /api/settings with DeFormer in every stem's list; `ready` names the
 *  DeFormers set up. A model choice is answered here and recorded. */
async function stubSeparation(page, { ready = [], fits = true } = {}) {
  const state = {
    saved: Object.fromEntries(STEMS5.map((s) => [s, "auto"])),
    posts: [],
    base: null,
    deformer: {
      deformer_cpu: false,
      deformer_vram_limit_gb: null,
      deformer_ram_limit_gb: null,
      deformer_vram_limit_range: null,
      deformer_ram_limit_range: [12, 64],
    },
  };
  const fields = () => {
    const models = {
      htdemucs_6s: { name: "HTDemucs 6s", engine: "demucs", license: "MIT", download_bytes: 54_996_327, cpu_rtf: 0.5, gpu_rtf: 0.068, available: true, downloaded: true, brought: false, requires_terms: false },
      deformer_m: { ...catalogModel("deformer_m", ready.includes("deformer_m")), fits },
      deformer_s: { ...catalogModel("deformer_s", ready.includes("deformer_s")), fits },
    };
    const resolved = Object.fromEntries(STEMS5.map((s) => {
      const v = state.saved[s];
      return [s, v !== "auto" && models[v]?.available ? v : "htdemucs_6s"];
    }));
    return {
      ...state.deformer,
      demucs_device_resolved: "cpu",
      demucs_devices_available: ["cpu"],
      separation_quality: "standard",
      stem_models: { ...state.saved },
      stem_models_resolved: resolved,
      stem_models_recommended: Object.fromEntries(STEMS5.map((s) => [s, "htdemucs_6s"])),
      stem_models_reason: "cpu",
      stem_model_catalog: {
        stems: [
          ...STEMS5.map((s) => ({ stem: s, choices: ["htdemucs_6s", "deformer_m", "deformer_s"] })),
          { stem: "lead_backing", fixed: "uvr_karaoke_2", available: true },
          { stem: "other", fixed: "residual" },
        ],
        models,
        min_vram_mb: 4096,
      },
    };
  };
  await page.route(/\/api\/my-models(\/.*)?$/, (route) => route.fulfill({ status: 404, json: { detail: "Not Found" } }));
  await page.route("**/api/settings", async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return fulfillFromServer(route, (json, res) => {
        state.base = json;
        return { response: res, json: { ...state.base, ...fields() } };
      });
    }
    const body = JSON.parse(req.postData() || "{}");
    if (!("stem_models" in body) && !Object.keys(body).some((k) => k.startsWith("deformer_"))) return route.continue();
    state.posts.push(body);
    Object.assign(state.saved, body.stem_models || {});
    for (const key of Object.keys(body)) if (key.startsWith("deformer_")) state.deformer[key] = body[key];
    return route.fulfill({ json: { ...state.base, ...fields() } });
  });
  return state;
}

async function openSeparation(page) {
  await seedLibrary(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator("#settingsBtn").click();
  await page.locator('.settings-tab[data-tab="separation"]').click();
  await expect(page.locator('.settings-pane[data-pane="separation"]')).toBeVisible();
}

const allBtn = (page) => page.locator(".set-stem-models-deformer");
const note = (page) => page.locator(".set-stem-models-deformer-note");
const select = (page, stem) => page.locator(`select.set-stem-model[data-stem="${stem}"]`);

test("no DeFormer set up: the button is disabled and says why, and the lists grey it", async ({ page }) => {
  const state = await stubSeparation(page);
  await openSeparation(page);
  await expect(allBtn(page)).toBeVisible();
  await expect(allBtn(page)).toHaveText("Use DeFormer for all stems");
  await expect(allBtn(page)).toBeDisabled();
  await expect(note(page)).toHaveText("Set up DeFormer in Settings, Models first. Its weights are your own download.");
  const opt = select(page, "guitar").locator('option[value="deformer_m"]');
  await expect(opt).toHaveText("DeFormer-M (Set up in Models)");
  await expect(opt).toBeDisabled();
  expect(state.posts).toEqual([]);
});

test("a computer DeFormer does not fit: the button is disabled and the row warns with the numbers", async ({ page }) => {
  const state = await stubSeparation(page, { ready: ["deformer_m"], fits: false });
  state.saved.vocals = "deformer_m";
  await openSeparation(page);
  await expect(allBtn(page)).toBeDisabled();
  await expect(note(page)).toContainText("16 GB of memory (24 GB for DeFormer-M), or Run DeFormer on the processor turned on and 48 GB of system memory");
  await expect(page.locator("#setStemModel-vocals-warn")).toContainText("DeFormer does not run on this computer");
  expect(state.posts).toEqual([]);
});

test("Use DeFormer for all stems writes DeFormer-M to all five stems", async ({ page }) => {
  const state = await stubSeparation(page, { ready: ["deformer_m", "deformer_s"] });
  await openSeparation(page);
  await expect(note(page)).toHaveText("DeFormer is set up, but no stem uses it.");
  await expect(allBtn(page)).toBeEnabled();
  await allBtn(page).click();
  await expect(page.locator(".stem-models-msg")).toHaveText("Saved. It applies to the next track.");
  expect(state.posts).toEqual([{ stem_models: Object.fromEntries(STEMS5.map((s) => [s, "deformer_m"])) }]);
  for (const stem of STEMS5) await expect(select(page, stem)).toHaveValue("deformer_m");
  // Every stem on DeFormer: nothing more to say.
  await expect(note(page)).toBeHidden();
});

test("only DeFormer-S set up: the button writes S", async ({ page }) => {
  const state = await stubSeparation(page, { ready: ["deformer_s"] });
  await openSeparation(page);
  await allBtn(page).click();
  await expect(page.locator(".stem-models-msg")).toHaveText("Saved. It applies to the next track.");
  expect(state.posts).toEqual([{ stem_models: Object.fromEntries(STEMS5.map((s) => [s, "deformer_s"])) }]);
});

test("DeFormer for some stems only: the note says an extra instrument runs DeFormer on the whole song", async ({ page }) => {
  await stubSeparation(page, { ready: ["deformer_m"] });
  await openSeparation(page);
  await select(page, "vocals").selectOption("deformer_m");
  await expect(note(page)).toHaveText("Picking an extra instrument runs DeFormer on the whole song, so every stem comes from it.");
  await expect(page.locator("#setStemModel-vocals-note")).toContainText("The larger DeFormer model");
});

test("the processor switch starts off and posts when turned on", async ({ page }) => {
  const state = await stubSeparation(page);
  await openSeparation(page);
  const box = page.locator(".set-deformer-cpu");
  await expect(box).not.toBeChecked();
  await page.locator(".set-deformer-limits .settings-switch").click();
  await expect.poll(() => state.posts.at(-1)).toEqual({ deformer_cpu: true });
  await expect(box).toBeChecked();
});

test("a memory limit posts a number inside its range, and empty is automatic", async ({ page }) => {
  const state = await stubSeparation(page);
  await openSeparation(page);
  const ram = page.locator(".set-deformer-ram");
  await expect(page.locator(".set-deformer-vram")).toBeDisabled();
  await ram.fill("65");
  await ram.blur();
  await expect(ram).toHaveValue("");
  expect(state.posts).toHaveLength(0);
  await ram.fill("40");
  await ram.blur();
  await expect.poll(() => state.posts.at(-1)).toEqual({ deformer_ram_limit_gb: 40 });
  await ram.fill("");
  await ram.blur();
  await expect.poll(() => state.posts.at(-1)).toEqual({ deformer_ram_limit_gb: null });
});
