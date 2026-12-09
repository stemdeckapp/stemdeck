// Settings > Models, MuScriptor's row (static/js/muscriptorSetup.js,
// muscriptorView.js): its terms said in full, the folder of the weights the
// person downloaded, the terms box that Use this folder needs, a refusal in
// the page's own words, the limit said to another device, and the desktop
// app's folder picker.
//
// GET /api/models and /api/transcribe/muscriptor are answered here, so no
// weights are needed and nothing is written to the shared backend. The words
// are pinned in tests/js/muscriptor-view.test.mjs; the routes in
// tests/test_muscriptor_engine.py.

import { test, expect } from "@playwright/test";
import { seedLibrary, stubTauri } from "./helpers.mjs";

const MU_ENTRY = {
  id: "muscriptor", group: "transcription", use: "midi_user", name: "MuScriptor",
  stems: ["vocals", "drums", "bass", "guitar", "piano", "other"], license: "CC BY-NC 4.0",
  source: { author: "Kyutai and Mirelo", url: "https://huggingface.co/MuScriptor" },
  state: "not_set", size_bytes: null, download_bytes: null, available: true, downloadable: false,
};
const NOT_SET = {
  folder: null, state: "not_set", error: null, size: null, model_bytes: null, terms_accepted: false,
  suggested_folder: "/data/models/muscriptor", anywhere: true,
};
const FOLDER = "/home/me/muscriptor-small";

async function stubServer(page, { setup = NOT_SET, refuse = null } = {}) {
  const seen = { posts: [], deletes: 0, models: 0 };
  let current = setup;
  await page.route("**/api/models", (route) => {
    seen.models += 1;
    const entry = current.state === "ready"
      ? { ...MU_ENTRY, state: "downloaded", size_bytes: 412_000_000 }
      : MU_ENTRY;
    return route.fulfill({ json: { models: [entry], remove: false } });
  });
  await page.route(/\/api\/my-models(\/.*)?$/, (route) => route.fulfill({ status: 404, json: { detail: "Not Found" } }));
  await page.route("**/api/transcribe/muscriptor", async (route) => {
    const method = route.request().method();
    if (method === "POST") {
      seen.posts.push(route.request().postDataJSON());
      if (refuse) return route.fulfill({ status: refuse.status, json: { detail: "server words, never shown", code: refuse.code } });
      current = { ...current, folder: FOLDER, state: "ready", size: "small", model_bytes: 412_000_000, terms_accepted: true };
      return route.fulfill({ json: current });
    }
    if (method === "DELETE") {
      seen.deletes += 1;
      current = { ...current, folder: null, state: "not_set", size: null, model_bytes: null };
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
  const row = page.locator('.models-row[data-model="muscriptor"]');
  await expect(row).toBeVisible();
  return row;
}

test("the row says the terms in full, and Use waits for a folder and the box", async ({ page }) => {
  await stubServer(page);
  const row = await openModels(page);
  await expect(row.locator(".models-state")).toHaveText("Not set up");
  const terms = row.locator(".models-muscriptor-term");
  await expect(terms).toHaveCount(4);
  await expect(terms.nth(0)).toContainText("CC BY-NC 4.0");
  await expect(terms.nth(0)).toContainText("non-commercial");
  await expect(terms.nth(0)).toContainText("primarily for research");
  await expect(terms.nth(1)).toContainText("rights to the music");
  await expect(terms.nth(2)).toContainText("does not supply these weights");
  await expect(terms.nth(3)).toHaveText("MuScriptor: Rouard et al. 2026, arXiv 2607.08168.");
  const use = row.locator(".models-muscriptor-use");
  await expect(use).toBeDisabled();
  await row.locator(".models-muscriptor-folder").fill(FOLDER);
  await expect(use).toBeDisabled();
  await row.locator(".models-muscriptor-accept-input").check();
  await expect(use).toBeEnabled();
  // A browser has no folder picker: the field is the way.
  await expect(row.locator(".models-muscriptor-choose")).toBeHidden();
});

test("Use this folder sends the folder with the terms, then says the model is ready", async ({ page }) => {
  const seen = await stubServer(page);
  const row = await openModels(page);
  await row.locator(".models-muscriptor-folder").fill(`  ${FOLDER}  `);
  await row.locator(".models-muscriptor-accept-input").check();
  await row.locator(".models-muscriptor-use").click();
  await expect(row.locator(".models-muscriptor-msg")).toHaveText("Ready: the small model in this folder.");
  expect(seen.posts).toEqual([{ folder: FOLDER, accept_terms: true }]);
  // The list reads its state again: the badge follows.
  await expect(page.locator('.models-row[data-model="muscriptor"] .models-state')).toHaveText("Downloaded, 412 MB");
  // The terms box is ticked again for the next folder.
  await expect(page.locator(".models-muscriptor-accept-input")).not.toBeChecked();
  await page.locator(".models-muscriptor-forget").click();
  await expect(page.locator(".models-muscriptor-msg")).toHaveText("StemDeck no longer uses this folder. Its files were not touched.");
  expect(seen.deletes).toBe(1);
});

test("a refusal says why in the page's words, never the server's", async ({ page }) => {
  await stubServer(page, { refuse: { status: 422, code: "missing_files" } });
  const row = await openModels(page);
  await row.locator(".models-muscriptor-folder").fill(FOLDER);
  await row.locator(".models-muscriptor-accept-input").check();
  await row.locator(".models-muscriptor-use").click();
  const msg = row.locator(".models-muscriptor-msg");
  await expect(msg).toHaveText("The folder must hold model.safetensors and config.json, as downloaded from Hugging Face.");
  await expect(msg).not.toContainText("server words");
});

test("from another device the row says where the folder must be", async ({ page }) => {
  await stubServer(page, { setup: { ...NOT_SET, anywhere: false } });
  const row = await openModels(page);
  await expect(row.locator(".models-muscriptor-where")).toHaveText(
    "From another device, only a folder inside /data/models/muscriptor can be chosen.",
  );
  await expect(row.locator(".models-muscriptor-folder")).toHaveAttribute("placeholder", "For example /data/models/muscriptor");
});

test("typing the folder keeps its focus and every key while a download repaints the list", async ({ page }) => {
  await stubServer(page);
  // A built-in model downloading: the list repaints every half second.
  let bytes = 0;
  const running = () => ({ state: "running", model: "ymt3", phase: "download", bytes: (bytes += 1_000_000), total: 561_544_628, error_code: null });
  await page.unroute("**/api/models");
  await page.route("**/api/models", (route) => route.fulfill({
    json: {
      models: [
        { ...MU_ENTRY },
        { ...MU_ENTRY, id: "ymt3", use: "midi_multi", name: "YourMT3+", license: "Apache-2.0", state: "not_downloaded", download_bytes: 561_544_628, downloadable: true },
      ],
      remove: false,
      download: running(),
    },
  }));
  await page.route("**/api/models/download", (route) => route.fulfill({ json: running() }));
  const row = await openModels(page);
  const input = row.locator(".models-muscriptor-folder");
  await input.click();
  // Slower than the polls: several repaints happen while it is typed.
  await input.pressSequentially("/models/muscriptor-small", { delay: 120 });
  await expect(input).toHaveValue("/models/muscriptor-small");
  await expect(input).toBeFocused();
  expect(bytes).toBeGreaterThan(3_000_000);
});

test("the desktop app's Choose folder fills the field from the system's picker", async ({ page }) => {
  await stubTauri(page);
  await page.addInitScript(() => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "plugin:dialog|open") {
        window.__e2e.calls.push({ cmd, args });
        return Promise.resolve("C:\\Models\\muscriptor-medium");
      }
      return invoke(cmd, args);
    };
  });
  await stubServer(page);
  const row = await openModels(page);
  const choose = row.locator(".models-muscriptor-choose");
  await expect(choose).toBeVisible();
  await choose.click();
  await expect(row.locator(".models-muscriptor-folder")).toHaveValue("C:\\Models\\muscriptor-medium");
  const calls = await page.evaluate(() => window.__e2e.callsFor("plugin:dialog|open"));
  expect(calls).toHaveLength(1);
  expect(calls[0].args.options.directory).toBe(true);
});
