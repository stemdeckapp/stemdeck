// The About box: its closing line, and the way to the source code.
//
// StemDeck is AGPL-3.0-only and its server version is used over a network, so
// a user has to be able to find the source (AGPL section 13): the GitHub
// button leads to it. The sources and licenses themselves are in NOTICE.md.

import { test, expect } from "@playwright/test";
import { openStudio } from "./helpers.mjs";

const REPO = "https://github.com/stemdeckapp/stemdeck";

test("the About box shows its line, and GitHub leads to the source code", async ({ page }) => {
  await openStudio(page);
  await page.locator("#aboutBtn").click();
  const about = page.locator("#aboutDialog");
  await expect(about.locator(".about-motto")).toHaveText("Always allow yourself to be creative");
  await expect(about.locator(".about-credits, .about-license")).toHaveCount(0);
  await expect(about.locator("#aboutVersion")).toBeVisible();
  const link = about.getByRole("link", { name: "GitHub" });
  await expect(link).toHaveAttribute("href", REPO);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", /noopener/);
});

test("the About line follows the interface language", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("stemdeck.language", JSON.stringify("de")));
  await openStudio(page);
  await page.locator("#aboutBtn").click();
  await expect(page.locator("#aboutDialog .about-motto")).toHaveText("Erlaube dir immer, kreativ zu sein");
});
