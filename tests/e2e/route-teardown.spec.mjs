// A route handler that fetches the real answer must not fail a test that has
// already passed.
//
// A test ends as soon as its last assertion passes, and the page can still
// have a request out: a background library sync, the reads a reload started.
// The handler for it keeps running while Playwright closes the browser
// context, and BrowserContext.close() disposes the context's request context
// before it closes the pages. A handler that reads the body in that window
// gets "Response has been disposed", and Playwright reports the throw as the
// test's failure (seen on CI in panel-toggles and settings-scroll, both passing
// on retry). fulfillFromServer in helpers.mjs ends the request there instead.
//
// Each test here holds a handler at one step (after route.fetch(), or before
// route.fulfill()), closes the context, and only then lets the handler go on.
// That is the state teardown leaves a handler in, made certain instead of
// left to timing.

import { test, expect } from "@playwright/test";
import { contextClosing, fulfillFromServer } from "./helpers.mjs";

/** A promise and the function that settles it. */
function signal() {
  let settle;
  const settled = new Promise((resolve) => { settle = resolve; });
  return { settle, settled };
}

/**
 * Route /api/health on a fresh context and run `handle(route, hold)` for it.
 * The handler calls `hold()` at the step under test; the context is closed
 * while it waits there, and the handler goes on once the close is done. What
 * the handler resolves or throws is returned.
 */
async function closeWhileHeld(browser, baseURL, handle) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  const reached = signal();
  const release = signal();
  const outcome = signal();
  const hold = async () => {
    reached.settle();
    await release.settled;
  };
  await page.route("**/api/health", (route) =>
    handle(route, hold).then(
      (value) => outcome.settle({ value }),
      (error) => outcome.settle({ error }),
    ));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  // The page asks on its own as well; this makes sure one read is out.
  page.evaluate(() => fetch("/api/health")).catch(() => {});
  await reached.settled;
  await context.close();
  release.settle();
  return outcome.settled;
}

/** route.fetch(), then wait at `hold`: the body is fetched and not yet read. */
const fetchThenHold = (route, hold) => async () => {
  const response = await route.fetch();
  await hold();
  return response;
};

test("reading a fetched body after the context closes throws without the helper", async ({ browser, baseURL }) => {
  // The failure itself, so this spec shows what the helper is for and fails
  // loudly if Playwright ever stops disposing the body on close.
  const { error } = await closeWhileHeld(browser, baseURL, async (route, hold) => {
    const response = await fetchThenHold(route, hold)();
    const body = await response.json();
    await route.fulfill({ response, json: body });
  });
  expect(String(error)).toContain("Response has been disposed");
  expect(contextClosing(error)).toBe(true);
});

test("fulfillFromServer ends the request when the context closes before the read", async ({ browser, baseURL }) => {
  let edited = false;
  const { value, error } = await closeWhileHeld(browser, baseURL, (route, hold) =>
    fulfillFromServer(route, (body, response) => {
      edited = true;
      return { response, json: body };
    }, { fetch: fetchThenHold(route, hold) }));
  expect(error).toBeUndefined();
  expect(value).toBeUndefined();
  // The body was gone, so there was nothing to edit.
  expect(edited).toBe(false);
});

test("fulfillFromServer ends the request when the context closes before the answer", async ({ browser, baseURL }) => {
  // The body was read and edited; the page went away before it was answered.
  let edited = false;
  const { value, error } = await closeWhileHeld(browser, baseURL, (route, hold) =>
    fulfillFromServer(route, async (body, response) => {
      edited = true;
      await hold();
      return { response, json: body };
    }));
  expect(error).toBeUndefined();
  expect(value).toBeUndefined();
  expect(edited).toBe(true);
});

test("fulfillFromServer still throws a real error", async ({ page }) => {
  // A page that is open and a body that is not JSON: nothing is closing, so
  // the failure has to reach the test.
  const outcome = signal();
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.route(/\/js\/donateLinks\.js\?e2e$/, (route) =>
    fulfillFromServer(route, (body, response) => ({ response, json: body })).then(
      () => outcome.settle({}),
      (error) => outcome.settle({ error }),
    ).finally(() => route.abort().catch(() => {})));
  page.evaluate(() => fetch("/js/donateLinks.js?e2e")).catch(() => {});
  const { error } = await outcome.settled;
  expect(error).toBeInstanceOf(SyntaxError);
  expect(contextClosing(error)).toBe(false);
});

test("fulfillFromServer answers as usual while the page is open", async ({ page }) => {
  await page.route("**/api/health", (route) =>
    fulfillFromServer(route, (body, response) => ({ response, json: { ...body, e2e_marker: "edited" } })));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const health = await page.evaluate(async () => (await fetch("/api/health")).json());
  expect(health.e2e_marker).toBe("edited");
  expect(health.status).toBe("ok");
});
