// The update dialog when a release cannot be applied in place (#720).
//
// A release that changes the Python dependencies cannot be applied by the
// one-click update, which keeps the installed runtime. The dialog then offers
// only Download, and has to say that this download is a full package rather
// than an update, or a missing "Update now" reads as a broken update.
import { expect, test } from "@playwright/test";
import { stubTauri } from "./helpers.mjs";

const ASSETS = [
  "StemDeck-Windows-x64.NVIDIA.zip",
  "StemDeck-Windows-x64-app.zip",
  "StemDeck-Windows-x64-app.zip.sha256",
  "StemDeck-Windows-x64-runtime-version.json",
].map((name) => ({ name, browser_download_url: `https://example.invalid/${name}` }));

const LINUX_ASSETS = [
  "StemDeck-Linux-x64.NVIDIA.tar.gz",
  "StemDeck-Linux-x64-app.tar.gz",
  "StemDeck-Linux-x64-app.tar.gz.sha256",
  "StemDeck-Linux-x64-runtime-version.json",
  "StemDeck-Linux-x64-requires.json",
].map((name) => ({ name, browser_download_url: `https://example.invalid/${name}` }));

async function installedAppOffered(page, check, { os = "windows", assets = ASSETS, body = "notes" } = {}) {
  await stubTauri(page);
  // After stubTauri's script: an NVIDIA install on `os`, and the updater's
  // answer for this release. Every check_app_update query is recorded.
  await page.addInitScript(({ answer, target }) => {
    window.__updateQueries = [];
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "build_target") return Promise.resolve({ os: target, arch: "x64", gpu: "nvidia" });
      if (cmd === "check_app_update") {
        window.__updateQueries.push(args.query);
        return Promise.resolve(answer);
      }
      return invoke(cmd, args);
    };
  }, { answer: check, target: os });
  await page.route("**/api/health**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ name: "StemDeck", status: "ok", version: "0.18.1", ffmpeg_configured: true }),
    }));
  await page.route("https://api.github.com/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        tag_name: "v0.19.0",
        draft: false,
        prerelease: false,
        body,
        html_url: "https://example.invalid",
        assets,
      }),
    }));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator("#notifBtn").click();
  await page.locator("#notifReleaseCard").click();
  await expect(page.locator("#releaseDialog")).toBeVisible();
}

test.describe("update dialog", () => {
  test("a release that needs a new runtime says it is a full download", async ({ page }) => {
    await installedAppOffered(page, {
      supported: false,
      reason: "python dependencies changed (py3.12-aaaaaaaaaaaaaaaa -> py3.12-bbbbbbbbbbbbbbbb)",
    });
    const note = page.locator("#releaseFullDownload");
    await expect(note).toBeVisible();
    await expect(note).toContainText("full download");
    await expect(page.locator("#releaseDownloadApp")).toBeHidden();
    await expect(page.locator("#releaseDownload")).toHaveAttribute(
      "href",
      "https://example.invalid/StemDeck-Windows-x64.NVIDIA.zip",
    );
  });

  test("any other reason for no in-app update says nothing about a full download", async ({ page }) => {
    await installedAppOffered(page, { supported: false, reason: "this install is not writable by the current user" });
    await expect(page.locator("#releaseDownload")).toBeVisible();
    await expect(page.locator("#releaseFullDownload")).toBeHidden();
  });

  test("a release that updates in place offers Update now and no note", async ({ page }) => {
    await installedAppOffered(page, { supported: true, appSha256: "0".repeat(64) });
    await expect(page.locator("#releaseDownloadApp")).toBeVisible();
    await expect(page.locator("#releaseFullDownload")).toBeHidden();
    await expect(page.locator("#releaseNeedsLibrary")).toBeHidden();
  });
});

// The notes are GitHub markdown: the download table, the numbered index and
// the priority badges have to render, not show as pipes and brackets (#1297).
// The renderer itself is covered in tests/js/release-notes-render.test.mjs;
// this checks the dialog uses it and that a badge with no network shows text.
test.describe("update dialog notes", () => {
  test("a table, a numbered index and a badge render in the dialog", async ({ page }) => {
    // No test reaches the internet: the badge request fails, as it does offline.
    await page.route("https://img.shields.io/**", (route) => route.abort());
    await installedAppOffered(page, { supported: true, appSha256: "0".repeat(64) }, {
      body: [
        "1. [Which file do I download?](#which-file-do-i-download)",
        "   - [Fixes](#fixes)",
        "",
        "---",
        "",
        "| Your setup | Download |",
        "|---|---|",
        "| **Windows**, NVIDIA GPU | [`StemDeck-Windows-x64.NVIDIA.zip`](https://example.invalid/StemDeck-Windows-x64.NVIDIA.zip) |",
        "",
        "| Priority | Issue |",
        "|---|---|",
        "| ![Medium](https://img.shields.io/badge/Medium-B38600?style=flat-square) | #1 |",
      ].join("\n"),
    });
    const notes = page.locator("#releaseNotes");
    await expect(notes.locator("ol > li > ul > li")).toHaveText("Fixes");
    await expect(notes.locator("hr")).toHaveCount(1);
    await expect(notes.locator("table")).toHaveCount(2);
    const link = notes.locator('table a[href="https://example.invalid/StemDeck-Windows-x64.NVIDIA.zip"]');
    await expect(link.locator("code")).toHaveText("StemDeck-Windows-x64.NVIDIA.zip");
    await expect(notes.locator('a[href^="#"]')).toHaveCount(0);
    await expect(notes).not.toContainText("](#");
    await expect(notes).not.toContainText("|---|");
    // The failed badge is replaced by its alt text.
    await expect(notes.locator("img")).toHaveCount(0);
    await expect(notes.locator("table").nth(1).locator("td").first()).toHaveText("Medium");
  });
});

// Linux: a release whose executable links a library this machine lacks would
// not start after the swap, and there is no rollback (#1148). The shell checks
// the release's library list; the dialog names what to install.
test.describe("update dialog on Linux", () => {
  test("the query carries the release's library list", async ({ page }) => {
    await installedAppOffered(page, { supported: true, appSha256: "0".repeat(64) }, { os: "linux", assets: LINUX_ASSETS });
    await expect(page.locator("#releaseDownloadApp")).toBeVisible();
    const queries = await page.evaluate(() => window.__updateQueries);
    expect(queries.at(-1).requiresUrl).toBe("https://example.invalid/StemDeck-Linux-x64-requires.json");
  });

  test("a missing library is named with what to install, and no update is offered", async ({ page }) => {
    await installedAppOffered(page, {
      supported: false,
      reason: "this update needs libasound.so.2, which is not installed",
      missingLibraries: ["libasound.so.2"],
    }, { os: "linux", assets: LINUX_ASSETS });
    const note = page.locator("#releaseNeedsLibrary");
    await expect(note).toBeVisible();
    await expect(note).toContainText("libasound.so.2");
    await expect(note).toContainText("libasound2 (Debian, Ubuntu), alsa-lib (Fedora, Arch)");
    await expect(page.locator("#releaseDownloadApp")).toBeHidden();
    await expect(page.locator("#releaseFullDownload")).toBeHidden();
  });

  test("a library with no known package points at the README", async ({ page }) => {
    await installedAppOffered(page, {
      supported: false,
      reason: "this update needs libexample.so.3, which is not installed",
      missingLibraries: ["libexample.so.3"],
    }, { os: "linux", assets: LINUX_ASSETS });
    await expect(page.locator("#releaseNeedsLibrary")).toContainText("README-LINUX.txt");
  });

  test("a Linux release without a library list is not applied in place", async ({ page }) => {
    await installedAppOffered(page, { supported: true, appSha256: "0".repeat(64) }, {
      os: "linux",
      assets: LINUX_ASSETS.filter((a) => !a.name.endsWith("-requires.json")),
    });
    await expect(page.locator("#releaseDownload")).toBeVisible();
    await expect(page.locator("#releaseDownloadApp")).toBeHidden();
    expect(await page.evaluate(() => window.__updateQueries.length)).toBe(0);
  });
});
