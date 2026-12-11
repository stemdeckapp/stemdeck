// A library row is a job (#1273).
//
// Importing one file twice with different stems makes two jobs on the server,
// and both have the source `local:<file name>`. The library used to treat the
// source as the song's identity: the second upload deleted the first's row, so
// when the first job finished there was no row to complete, and on the next
// launch the startup sync re-adopted it and deleted the second's row in turn.
// The Queue (which reads the server) showed both jobs; the Library showed one.
//
// The e2e backend never separates, so the two uploads are stubbed at the
// network edge: the POST that creates each job, the job's own state, the
// registry list, and the queue that tells the page a job has finished.
import { test, expect } from "@playwright/test";

import {
  allowOnlineSources,
  fixtureTrack,
  readCatalogState,
  seedCatalogState,
  stubExportEndpoints,
  stubUpdateCheck,
  fulfillFromServer,
} from "./helpers.mjs";

test.use({ viewport: { width: 1600, height: 900 } });

const FIRST = "e2e0a0000001";
const SECOND = "e2e0a0000002";
const SOURCE = "local:my song";
const STEMS = { [FIRST]: ["vocals"], [SECOND]: ["vocals", "drums"] };

// A real, empty WAV: the extension is what the drop filter reads.
const WAV = Buffer.concat([
  Buffer.from("RIFF"), Buffer.from([36, 0, 0, 0]), Buffer.from("WAVEfmt "),
  Buffer.from([16, 0, 0, 0, 1, 0, 1, 0, 68, 172, 0, 0, 136, 88, 1, 0, 2, 0, 16, 0]),
  Buffer.from("data"), Buffer.from([0, 0, 0, 0]),
]);

const serverJob = (id) => ({
  job_id: id,
  status: "done",
  title: "my song",
  source_url: SOURCE,
  selected_stems: STEMS[id],
  stems: [],
  duration: 6,
  created_at: 1700000000 + Number(id.slice(-1)),
});

/** The job states, the registry list and a queue the test drives by hand. */
async function stubServer(page, { postIds = [], listed = [] } = {}) {
  const queue = { running: null };
  const ids = [...postIds];
  // The jobs the registry lists: those the page has created, plus any given.
  const created = [...listed];
  await page.route("**/api/queue", (route) =>
    route.fulfill({
      json: {
        running: queue.running ? { job_id: queue.running, status: "separating", stage: "Separating", progress: 0.4, title: "my song" } : null,
        queued: [],
        paused: false,
        max_pending_uploads: 5,
        max_pending_urls: 50,
        capacity_left_uploads: 5,
        capacity_left_urls: 50,
      },
    }));
  await page.route("**/api/queue/events", (route) => route.abort());
  await page.route(/\/api\/jobs\/e2e0a000000\d$/, (route) =>
    route.fulfill({ json: serverJob(new URL(route.request().url()).pathname.split("/").pop()) }));
  await page.route((url) => url.pathname === "/api/jobs", (route) => {
    if (route.request().method() === "POST") {
      const id = ids.shift();
      created.push(id);
      return route.fulfill({ json: { job_id: id, source_url: SOURCE } });
    }
    return fulfillFromServer(route, (jobs) => ({ json: [...jobs, ...created.map(serverJob)] }));
  });
  const read = () => page.evaluate(async () => (await import("/js/queue.js")).refreshQueue());
  return {
    /** The job runs, then leaves the queue: the page completes its row. */
    finish: async (id) => {
      queue.running = id;
      await read();
      queue.running = null;
      await read();
    },
  };
}

async function drop(page, name) {
  const handle = await page.evaluateHandle(
    ([n, data]) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(data)], n, { type: "audio/wav" }));
      return dt;
    },
    [name, [...WAV]],
  );
  await page.dispatchEvent("body", "dragover", { dataTransfer: handle });
  await page.dispatchEvent("body", "drop", { dataTransfer: handle });
}

const row = (page, id) => page.locator(`.cat-item[data-id="${id}"]`);
const status = async (page, id) => (await readCatalogState(page)).tracks[id]?.status;

async function ready(page) {
  await stubExportEndpoints(page);
  await stubUpdateCheck(page);
  await allowOnlineSources(page);
}

test.describe("a library row is a job", () => {
  test("two uploads of one file with different stems stay two rows through finishing and a reload", async ({ page }) => {
    await ready(page);
    const server = await stubServer(page, { postIds: [FIRST, SECOND] });
    // An empty library, and no job on the server list until each is uploaded.
    await seedCatalogState(page, {
      folders: [
        { id: "f-unsorted", name: "Unsorted", items: [], color: null },
        { id: "trash", name: "Trash", items: [], color: null },
      ],
      tracks: {},
    }, { once: true });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".url-wrap");

    // All stems are on at first, so a press on one chip narrows the row to
    // that stem (main.js handleStemChoiceClick). The first upload is Vocals
    // alone; the second adds Drums.
    const chip = (stem) => page.locator(`#stemChips .stem-choice[data-stem="${stem}"]`);
    await chip("vocals").evaluate((el) => el.click());
    await drop(page, "my song.wav");
    await page.locator("#submit").click();
    await expect(row(page, FIRST).first()).toBeVisible();

    await chip("drums").evaluate((el) => el.click());
    await drop(page, "my song.wav");
    await page.locator("#submit").click();
    await expect(row(page, SECOND).first()).toBeVisible();

    // Both rows, whatever their source: the second did not take the first's.
    await expect(row(page, FIRST)).toHaveCount(1);
    await expect(row(page, SECOND)).toHaveCount(1);
    let state = await readCatalogState(page);
    expect(state.tracks[FIRST].sourceUrl).toBe(SOURCE);
    expect(state.tracks[SECOND].sourceUrl).toBe(SOURCE);
    expect(state.tracks[FIRST].selectedStems).not.toEqual(state.tracks[SECOND].selectedStems);

    // The first job finishes while the second's row exists: its row completes.
    await server.finish(FIRST);
    await expect.poll(() => status(page, FIRST)).toBe("done");
    await server.finish(SECOND);
    await expect.poll(() => status(page, SECOND)).toBe("done");
    await expect(row(page, FIRST)).toHaveCount(1);
    await expect(row(page, SECOND)).toHaveCount(1);

    // A restart: the startup sync must neither lose nor swap either row.
    const synced = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/jobs" && r.request().method() === "GET",
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await synced;
    await page.waitForTimeout(500);
    await expect(row(page, FIRST)).toHaveCount(1);
    await expect(row(page, SECOND)).toHaveCount(1);
    state = await readCatalogState(page);
    // The server's seeded fixture jobs are adopted too; only these two matter.
    expect(Object.keys(state.tracks)).toEqual(expect.arrayContaining([FIRST, SECOND]));
  });

  test("a job the library lost to the old replace comes back at startup without removing its twin", async ({ page }) => {
    // The library of a user the old behaviour hit: both jobs are on the server,
    // only the second has a row.
    await ready(page);
    await stubServer(page, { listed: [FIRST, SECOND] });
    await seedCatalogState(page, {
      folders: [
        { id: "f-unsorted", name: "Unsorted", items: [SECOND], color: null },
        { id: "trash", name: "Trash", items: [], color: null },
      ],
      tracks: { [SECOND]: { ...fixtureTrack(SECOND, "my song"), stems: STEMS[SECOND], sourceUrl: SOURCE } },
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(row(page, FIRST).first()).toBeVisible();
    await expect(row(page, SECOND)).toHaveCount(1);
    const state = await readCatalogState(page);
    expect(Object.keys(state.tracks)).toEqual(expect.arrayContaining([FIRST, SECOND]));
  });
});
