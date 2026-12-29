// Browser regression check. Install Playwright in a development environment first.
// From listenbruecke/: npm ci && npm run test:ui
// PLAYWRIGHT_MODULE may point to an existing Playwright installation.
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

// Public provider metadata supplied by the registry endpoint. No account secrets.
const providerSpecs = [
  { id: "monsieur_cuisine", name: "Monsieur Cuisine", icon: "pot", className: "cuisine-icon" },
  { id: "bring", name: "Bring!", icon: "shopping", className: "bring-icon" },
  { id: "alexa", name: "Amazon Alexa", icon: "alexa", className: "alexa-icon" },
  { id: "homeassistant", name: "Home Assistant", icon: "home", className: "ha-icon" },
  { id: "google_keep", name: "Google Keep", icon: "google", className: "google-icon", fields: [
    { name: "email", label: "Google-E-Mail-Adresse", type: "email", required: true },
    { name: "master_token", label: "Master-Token", type: "password", required: true },
  ], hints: ["Der Master-Token erlaubt weitreichenden Kontozugriff."], docs_url: "https://gkeepapi.readthedocs.io/en/latest/#authenticating" },
  { id: "cookidoo", name: "Cookidoo", icon: "cookidoo", className: "cookidoo-icon", fields: [
    { name: "email", label: "E-Mail-Adresse", type: "email", required: true },
    { name: "password", label: "Passwort", type: "password", required: true },
    { name: "country", label: "Land", type: "text", required: true, default: "de" },
    { name: "language", label: "Sprache", type: "text", required: true, default: "de-DE" },
  ] },
].map((spec) => ({ description: "Optionaler Anbieter", auth_kind: "credentials", ...spec }));

test("local setup, provider connections, optional HA list, sync, and ingress layout", { timeout: 60000 }, async () => {
  const prefix = "/ingress/browser-test/";
  const server = http.createServer(async (request, response) => {
    const filename = new URL(request.url, "http://localhost").pathname.slice(prefix.length) || "index.html";
    if (!["index.html", "styles.css", "app.js", "icon.svg"].includes(filename)) {
      response.writeHead(404).end();
      return;
    }
    const content = await readFile(path.join(__dirname, "..", "web", filename));
    response.writeHead(200, { "Content-Type": filename.endsWith("html") ? "text/html" : filename.endsWith("css") ? "text/css" : filename.endsWith("svg") ? "image/svg+xml" : "application/javascript" }).end(content);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  const calls = [];
  let acceptNextSync = false;
  let session = { authenticated: false, setup_required: true, ingress: false };
  let settings = { enabled: false, interval_seconds: 60, targets: [], propagate_deletions: false };
  const providers = [
    { id: "bring", name: "Bring!", configured: false, connected: false, error: null, lists: [], last_test: null },
    { id: "monsieur_cuisine", name: "Monsieur Cuisine", configured: false, connected: false, error: null, lists: [], last_test: null },
    { id: "homeassistant", name: "Home Assistant", configured: false, connected: false, error: null, lists: [], last_test: null },
    { id: "alexa", name: "Amazon Alexa", configured: false, connected: false, error: null, lists: [], last_test: null },
  ];
  providers.push(...providerSpecs.filter((spec) => !providers.some((provider) => provider.id === spec.id)).map(({ id, name }) => ({ id, name, configured: false, connected: false, error: null, lists: [], last_test: null })));
  const status = { version: "test", mode: "standalone", providers, sync: { enabled: false, interval_seconds: 60, last_run: null, last_success: null, last_error: null, items_synced: 0 }, events: [] };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname.slice((prefix + "api/").length);
    const method = request.method();
    const body = request.postDataJSON();
    calls.push({ endpoint, method, body, contentType: request.headers()["content-type"] });
    const respond = (json, code = 200) => route.fulfill({ status: code, contentType: "application/json", body: JSON.stringify(json) });
    if (endpoint === "providers") return respond({ providers: providerSpecs });
    if (endpoint === "session") return respond(session);
    if (endpoint === "setup" || endpoint === "login") {
      session = { authenticated: true, setup_required: false, ingress: false };
      return respond({ ok: true });
    }
    if (endpoint === "logout") { session.authenticated = false; return respond({ ok: true }); }
    if (endpoint === "status") return respond(status);
    if (endpoint === "events") return respond(status.events);
    if (endpoint === "integration") return respond({ enabled: false, instance_id: "synthetic-instance", suggested_url: "", token_configured: false, last_seen: null });
    if (endpoint === "connections/alexa/auth/status") return respond({ running: false, complete: false, error: null });
    if (endpoint === "settings") {
      if (method === "PUT") { settings = body; status.sync.enabled = body.enabled; status.sync.interval_seconds = body.interval_seconds; }
      return respond(settings);
    }
    if (endpoint === "sync") {
      if (acceptNextSync) {
        status.sync.running = true;
        acceptNextSync = false;
        return respond({ ok: true, accepted: true, added: 0, updated: 0, removed: 0, conflicts: 0, message: "Der Abgleich wurde gestartet. Den Fortschritt findest du in der Übersicht." }, 202);
      }
      status.sync.last_run = "2026-11-09T20:00:00Z";
      status.sync.last_success = "2026-11-09T20:00:00Z";
      status.events.push({ time: "2026-11-09T20:00:00Z", level: "success", message: "Testabgleich abgeschlossen." });
      return respond({ ok: true, added: 2, updated: 1, removed: 0, conflicts: 0, message: "Testabgleich abgeschlossen." });
    }
    if (endpoint === "connections/monsieur_cuisine/auth/start") return respond({ authorization_url: origin + "/test-lidl-login" });
    const match = endpoint.match(/^connections\/(bring|monsieur_cuisine|homeassistant|google_keep|cookidoo)(?:\/(test|auth\/complete))?$/);
    if (match) {
      const provider = providers.find((entry) => entry.id === match[1]);
      if (method === "DELETE") { provider.configured = false; provider.connected = false; provider.lists = []; return respond({ ok: true }); }
      if (method === "PUT" || match[2] === "auth/complete") { provider.configured = true; return respond({ ok: true }); }
      if (match[2] === "test") {
        provider.connected = true;
        provider.last_test = "2026-11-09T19:00:00Z";
        provider.lists = provider.id === "homeassistant" ? [] : [{ id: provider.id + "-test-list", name: "Test-Einkaufsliste" }];
        return respond(provider);
      }
    }
    return respond({ detail: "Unbekannte Testanfrage: " + endpoint }, 404);
  });

  try {
    await page.goto(origin + prefix);
    await page.locator("#auth-title").filter({ hasText: "Willkommen bei Listenbrücke" }).waitFor();
    await page.locator("#auth-password").fill("synthetic-password-123");
    await page.locator("#auth-confirm").fill("different-password-123");
    await page.locator("#auth-submit").click();
    assert.match(await page.locator("#auth-error").textContent(), /stimmen/);
    assert.equal(calls.filter((call) => call.endpoint === "setup").length, 0);
    await page.locator("#auth-confirm").fill("synthetic-password-123");
    await page.locator("#auth-submit").click();
    await page.locator("#app").waitFor({ state: "visible" });
    await page.locator("#last-refreshed").filter({ hasText: "Aktualisiert" }).waitFor();
    assert.match(await page.locator("#last-run").textContent(), /Noch kein/);
    assert.equal(await page.locator("[data-provider-card]").count(), 6);
    assert.equal(await page.locator("#nav-connection-count").textContent(), "0");
    assert.equal(await page.locator("[data-sync-button]").first().isDisabled(), true);
    await page.screenshot({ path: process.env.UI_SCREENSHOT || "/tmp/listenbruecke-overview.png", fullPage: true });

    await page.locator('[data-nav="connections"]').click();
    await page.locator("#bring-email").fill("synthetic@example.invalid");
    await page.locator("#bring-password").fill("synthetic-bring-password");
    await page.locator('#bring-form button[type="submit"]').click();
    await page.locator('[data-provider-pill="bring"]').filter({ hasText: "Verbunden" }).waitFor();
    assert.equal(await page.locator("#bring-password").inputValue(), "");
    assert.deepEqual(calls.find((call) => call.endpoint === "connections/bring" && call.method === "PUT").body, { email: "synthetic@example.invalid", password: "synthetic-bring-password" });

    assert.equal(await page.locator("#cookidoo-country").inputValue(), "de");
    assert.equal(await page.locator("#cookidoo-language").inputValue(), "de-DE");
    await page.locator("#google_keep-email").fill("synthetic@example.invalid");
    await page.locator("#google_keep-master_token").fill("synthetic-master-token");
    await page.locator('#google_keep-form button[type="submit"]').click();
    await page.locator('[data-provider-pill="google_keep"]').filter({ hasText: "Verbunden" }).waitFor();
    assert.equal(await page.locator("#google_keep-master_token").inputValue(), "");
    assert.deepEqual(calls.find((call) => call.endpoint === "connections/google_keep" && call.method === "PUT").body, { email: "synthetic@example.invalid", master_token: "synthetic-master-token" });
    await page.locator("#cookidoo-email").fill("synthetic@example.invalid");
    await page.locator("#cookidoo-password").fill("synthetic-cookidoo-password");
    await page.locator('#cookidoo-form button[type="submit"]').click();
    await page.locator('[data-provider-pill="cookidoo"]').filter({ hasText: "Verbunden" }).waitFor();
    assert.equal(await page.locator("#cookidoo-password").inputValue(), "");
    assert.match(await page.locator('[data-provider-participation="cookidoo"]').textContent(), /noch nicht im Abgleich/);
    assert.equal(await page.locator('[data-provider-card="cookidoo"] .provider-card-link').getAttribute("href"), "#lists");
    assert.match(await page.locator("#toast-message").textContent(), /Einkaufsliste.*aus.*speichere/);
    assert.deepEqual(calls.find((call) => call.endpoint === "connections/cookidoo" && call.method === "PUT").body, { email: "synthetic@example.invalid", password: "synthetic-cookidoo-password", country: "de", language: "de-DE" });

    const popupPromise = page.waitForEvent("popup");
    await page.locator("#mc-auth-start").click();
    const popup = await popupPromise;
    await page.locator("#mc-auth-fallback").waitFor({ state: "visible" });
    assert.equal(await page.locator("#mc-auth-fallback").getAttribute("href"), origin + "/test-lidl-login");
    await popup.close();
    await page.locator("#mc-auth-code").fill(JSON.stringify({ code: "synthetic-code", state: "synthetic-state" }));
    await page.locator('#mc-auth-form button[type="submit"]').click();
    await page.locator('[data-provider-pill="monsieur_cuisine"]').filter({ hasText: "Verbunden" }).waitFor();
    assert.equal(await page.locator("#mc-auth-code").inputValue(), "");
    await page.locator("#ha-url").fill("http://homeassistant.invalid:8123/");
    await page.locator("#ha-token").fill("synthetic-ha-token");
    await page.locator('#ha-form button[type="submit"]').click();
    await page.locator('[data-provider-pill="homeassistant"]').filter({ hasText: "Verbunden" }).waitFor();
    assert.equal(await page.locator("#ha-token").inputValue(), "");

    await page.locator('[data-nav="lists"]').click();
    await page.locator("#list-monsieur_cuisine").selectOption("monsieur_cuisine-test-list");
    await page.locator("#list-bring").selectOption("bring-test-list");
    assert.equal(await page.locator("#list-homeassistant").inputValue(), "");
    assert.equal(await page.locator("#list-google_keep").inputValue(), "");
    assert.equal(await page.locator("#list-cookidoo").inputValue(), "");
    assert.equal(await page.locator("#sync-deletions").isChecked(), false);
    await page.locator("#sync-enabled").check();
    await page.locator("#settings-save").click();
    await page.locator("#toast-message").filter({ hasText: "eingeschaltet" }).waitFor();
    const savedSettings = calls.find((call) => call.endpoint === "settings" && call.method === "PUT").body;
    assert.equal(savedSettings.targets.length, 2);
    assert.equal(savedSettings.propagate_deletions, false);
    await page.locator("#list-monsieur_cuisine").selectOption("");
    await page.locator("#refresh-status").click();
    await page.waitForFunction(() => !document.getElementById("refresh-status").disabled);
    assert.equal(await page.locator("#list-monsieur_cuisine").inputValue(), "", "Polling must preserve an unsaved cleared selection");
    await page.locator("#list-monsieur_cuisine").selectOption("monsieur_cuisine-test-list");
    await page.locator('#view-lists [data-sync-button]').click();
    await page.locator("#sync-result").filter({ hasText: "2 hinzugefügt" }).waitFor();
    acceptNextSync = true;
    await page.locator('#view-lists [data-sync-button]').click();
    await page.locator("#sync-result").filter({ hasText: "wurde gestartet" }).waitFor();
    await page.waitForFunction(() => !document.querySelector('#view-lists [data-sync-button]').hasAttribute("aria-busy"));
    assert.equal((await page.locator("#sync-result").textContent()).includes("0 hinzugefügt"), false);
    assert.equal(await page.locator('#view-lists [data-sync-button]').isDisabled(), true);
    assert.equal(await page.locator("#sync-pill").textContent(), "Läuft");
    status.sync.running = false;
    await page.locator("#refresh-status").click();
    await page.waitForFunction(() => !document.getElementById("refresh-status").disabled);
    assert.equal(await page.locator('#view-lists [data-sync-button]').isDisabled(), false);
    assert.equal(await page.locator("#sync-pill").textContent(), "Aktiv");

    status.events.push({ time: "2026-11-09T20:01:00Z", level: "warning", message: '<img src=x onerror="window.syntheticXss=true">' });
    await page.locator('[data-nav="events"]').click();
    await page.locator("#refresh-events").click();
    await page.locator(".event-message").filter({ hasText: "<img" }).waitFor();
    assert.equal(await page.locator("#event-list img").count(), 0);
    assert.equal(await page.evaluate(() => window.syntheticXss), undefined);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await page.locator('[data-nav="overview"]').click();
    await page.screenshot({ path: "/tmp/listenbruecke-mobile.png", fullPage: true });
    for (const view of ["connections", "lists", "events"]) {
      await page.locator(`[data-nav="${view}"]`).click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, view + " should fit a mobile screen");
    }

    await page.locator("#logout").click();
    await page.locator("#auth-screen").waitFor({ state: "visible" });
    await page.locator("#auth-password").fill("synthetic-password-123");
    await page.locator("#auth-submit").click();
    await page.locator("#app").waitFor({ state: "visible" });
    assert.equal(calls.some((call) => call.endpoint === "login"), true);

    status.mode = "addon";
    session.ingress = true;
    providers.find((provider) => provider.id === "homeassistant").configured = false;
    await page.reload();
    await page.locator('[data-nav="connections"]').click();
    await page.locator("#ha-addon").waitFor({ state: "visible" });
    assert.equal(await page.locator("#ha-form").isVisible(), false);
    assert.equal(await page.locator("#logout").isVisible(), false);
    assert.equal(await page.locator('[data-disconnect="homeassistant"]').isVisible(), false);
    assert.equal(await page.locator('[data-test="homeassistant"]').isDisabled(), false);
    await page.locator("#ha-auto-connect").click();
    await page.locator("#toast-message").filter({ hasText: "Home Assistant: Verbindung erfolgreich" }).waitFor();
    assert.equal(calls.some((call) => call.endpoint === "connections/homeassistant" && call.body?.auto === true), true);
    await page.locator('[data-disconnect="bring"]').click();
    await page.locator('[data-provider-pill="bring"]').filter({ hasText: "Nicht eingerichtet" }).waitFor();
    const disconnect = calls.find((call) => call.endpoint === "connections/bring" && call.method === "DELETE");
    assert.deepEqual(disconnect.body, {});
    assert.equal(disconnect.contentType, "application/json");
    assert.deepEqual(browserErrors, []);
    assert.ok(calls.every((call) => !call.endpoint.includes("ingress/")), "All API URLs must preserve the ingress prefix");
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Alexa login clears secrets, resumes polling, reports failures, and syncs with Bring alone", { timeout: 60000 }, async () => {
  const prefix = "/ingress/alexa-test/";
  const server = http.createServer(async (request, response) => {
    const filename = new URL(request.url, "http://localhost").pathname.slice(prefix.length) || "index.html";
    if (!["index.html", "styles.css", "app.js", "icon.svg"].includes(filename)) return response.writeHead(404).end();
    const content = await readFile(path.join(__dirname, "..", "web", filename));
    response.writeHead(200, { "Content-Type": filename.endsWith("html") ? "text/html" : filename.endsWith("css") ? "text/css" : filename.endsWith("svg") ? "image/svg+xml" : "application/javascript" }).end(content);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  const providers = ["monsieur_cuisine", "bring", "alexa", "homeassistant"].map((id) => ({ id, name: id, configured: id === "bring", connected: id === "bring", error: null, lists: id === "bring" ? [{ id: "bring-list", name: "Test-Einkauf" }] : [], last_test: null }));
  const alexa = providers.find((provider) => provider.id === "alexa");
  const status = { version: "0.3.0", mode: "standalone", providers, sync: { enabled: false, interval_seconds: 60, running: false, last_run: null, last_success: null, last_error: null, items_synced: 0 }, events: [] };
  let settings = { enabled: false, interval_seconds: 60, targets: [], propagate_deletions: false };
  let auth = { running: false, complete: false, error: null };
  const starts = [];
  const calls = [];
  let releaseStart;
  let receiveStart;
  let startError = null;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname.slice((prefix + "api/").length);
    const body = request.postDataJSON();
    calls.push({ endpoint, method: request.method() });
    const respond = (data, code = 200) => route.fulfill({ status: code, contentType: "application/json", body: JSON.stringify(data) });
    if (endpoint === "providers") return respond({ providers: providerSpecs });
    if (endpoint === "session") return respond({ authenticated: true, setup_required: false, ingress: false });
    if (endpoint === "status") return respond(status);
    if (endpoint === "events") return respond([]);
    if (endpoint === "integration") return respond({ enabled: false, instance_id: "synthetic-instance", suggested_url: "", token_configured: false, last_seen: null });
    if (endpoint === "settings") {
      if (request.method() === "PUT") { settings = body; status.sync.enabled = body.enabled; status.sync.interval_seconds = body.interval_seconds; }
      return respond(settings);
    }
    if (endpoint === "connections/alexa/auth/status") return respond(auth);
    if (endpoint === "connections/alexa/auth/start") {
      starts.push(body);
      receiveStart?.();
      if (startError) return respond({ detail: startError }, 400);
      auth = { running: true, complete: false, error: null };
      await new Promise((resolve) => { releaseStart = resolve; });
      return respond({ running: true }, 202);
    }
    if (endpoint === "connections/alexa/test") return respond(alexa);
    if (endpoint === "connections/alexa" && request.method() === "DELETE") {
      assert.deepEqual(body, {});
      alexa.connected = false; alexa.configured = false; alexa.lists = [];
      auth = { running: false, complete: false, error: null };
      status.sync.enabled = false;
      return respond(alexa);
    }
    if (endpoint === "sync") return respond({ ok: true, added: 1, updated: 0, removed: 0, conflicts: 0, message: "Testabgleich abgeschlossen." });
    return respond({ detail: "Unbekannte Testanfrage." }, 404);
  });

  async function fillAlexa(code = "123456") {
    await page.locator("#alexa-email").fill("synthetic@example.invalid");
    await page.locator("#alexa-password").fill("synthetic-alexa-password");
    await page.locator("#alexa-code").fill(code);
  }

  try {
    await page.goto(origin + prefix);
    await page.locator("#last-refreshed").filter({ hasText: "Aktualisiert" }).waitFor();
    assert.equal(await page.locator("#nav-connection-count").textContent(), "1");
    const cards = await page.locator("[data-provider-card]").evaluateAll((elements) => elements.map((element) => ({ x: element.getBoundingClientRect().x, y: element.getBoundingClientRect().y })));
    assert.equal(cards[0].y, cards[1].y);
    assert.equal(cards[2].y, cards[3].y);
    assert.ok(cards[2].y > cards[0].y, "Four provider cards should form two desktop rows");
    await page.locator('[data-nav="connections"]').click();
    assert.equal(await page.locator("#alexa-code").getAttribute("autocomplete"), "one-time-code");
    assert.equal(await page.locator("#alexa-code").getAttribute("inputmode"), "numeric");
    await fillAlexa("12345");
    await page.locator("#alexa-auth-start").click();
    assert.equal(starts.length, 0, "An incomplete Authenticator code must not be sent");
    await page.locator("#alexa-code").fill("123456");
    const firstStart = new Promise((resolve) => { receiveStart = resolve; });
    await page.locator("#alexa-auth-start").click();
    await firstStart;
    assert.deepEqual(starts[0], { email: "synthetic@example.invalid", password: "synthetic-alexa-password", code: "123456" });
    assert.equal(await page.locator("#alexa-password").inputValue(), "", "Password must clear before the POST response");
    assert.equal(await page.locator("#alexa-code").inputValue(), "", "Code must clear before the POST response");
    assert.equal(await page.locator("#alexa-auth-start").isDisabled(), true);
    releaseStart();
    await page.locator("#alexa-auth-message").filter({ hasText: "Anmeldung läuft" }).waitFor();
    await page.reload();
    await page.locator('[data-nav="connections"]').click();
    await page.locator("#alexa-auth-message").filter({ hasText: "Anmeldung läuft" }).waitFor();
    assert.equal(await page.locator("#alexa-auth-start").isDisabled(), true);
    assert.equal(await page.locator("#alexa-password").inputValue(), "");
    assert.equal(await page.locator("#alexa-code").inputValue(), "");
    assert.deepEqual(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length })), { local: 0, session: 0 });

    await page.locator('[data-nav="lists"]').click();
    await page.locator("#sync-interval").fill("90");
    await page.locator("#list-bring").selectOption("bring-list");
    alexa.configured = true; alexa.connected = true; alexa.lists = [{ id: "alexa-list", name: "Test-Alexa-Einkauf" }];
    auth = { running: false, complete: true, error: null };
    await page.locator('#list-alexa option[value="alexa-list"]').waitFor({ state: "attached" });
    assert.equal(await page.locator("#sync-interval").inputValue(), "90", "Auth polling must preserve unsaved settings");
    assert.equal(await page.locator("#list-bring").inputValue(), "bring-list");
    assert.equal(await page.locator("#nav-connection-count").textContent(), "2");
    await page.locator("#list-alexa").selectOption("alexa-list");
    await page.locator("#sync-enabled").check();
    await page.locator("#settings-save").click();
    await page.locator("#toast-message").filter({ hasText: "eingeschaltet" }).waitFor();
    assert.deepEqual(settings.targets, [{ provider: "bring", list_id: "bring-list" }, { provider: "alexa", list_id: "alexa-list" }]);
    assert.equal(settings.interval_seconds, 90);
    assert.equal(await page.locator('#view-lists [data-sync-button]').isDisabled(), false);
    await page.locator('#view-lists [data-sync-button]').click();
    await page.locator("#sync-result").filter({ hasText: "1 hinzugefügt" }).waitFor();
    await page.locator('[data-nav="overview"]').click();
    await page.locator("#toast-close").click();
    await page.mouse.move(1430, 1090);
    await page.screenshot({ path: "/tmp/listenbruecke-0.3-overview.png", fullPage: true, animations: "disabled" });

    await page.locator('[data-nav="connections"]').click();
    await page.locator('[data-test="alexa"]').click();
    await page.locator("#toast-message").filter({ hasText: "Amazon Alexa: Verbindung erfolgreich" }).waitFor();
    await fillAlexa();
    const failedStart = new Promise((resolve) => { receiveStart = resolve; });
    await page.locator("#alexa-auth-start").click();
    await failedStart;
    assert.equal(await page.locator("#alexa-password").inputValue(), "");
    assert.equal(await page.locator("#alexa-code").inputValue(), "");
    releaseStart();
    auth = { running: false, complete: false, error: "Die Amazon-Anmeldung ist fehlgeschlagen. Bitte prüfe den Einmalcode." };
    await page.locator("#alexa-auth-message").filter({ hasText: "fehlgeschlagen" }).waitFor();
    assert.equal(await page.locator("#alexa-auth-start").isDisabled(), false);
    assert.equal(await page.locator("#alexa-auth-notice").evaluate((element) => element.classList.contains("error")), true);

    startError = "Die Anmeldung konnte nicht gestartet werden. Bitte erneut versuchen.";
    await fillAlexa();
    await page.locator("#alexa-auth-start").click();
    await page.locator("#alexa-auth-message").filter({ hasText: "nicht gestartet" }).waitFor();
    assert.equal(await page.locator("#alexa-password").inputValue(), "", "Password must also clear after a rejected start");
    assert.equal(await page.locator("#alexa-code").inputValue(), "");
    assert.equal(await page.locator("#alexa-auth-start").isDisabled(), false);
    assert.notEqual(await page.locator('[data-provider-pill="alexa"]').textContent(), "Anmeldung läuft");
    await page.locator('[data-disconnect="alexa"]').click();
    await page.locator('[data-provider-pill="alexa"]').filter({ hasText: "Nicht eingerichtet" }).waitFor();
    assert.equal(await page.locator("#alexa-auth-notice").isVisible(), false);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      for (const view of ["overview", "connections", "lists"]) {
        await page.locator(`[data-nav="${view}"]`).click();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${view} should fit ${width}px`);
      }
    }
    assert.equal(calls.some((call) => call.endpoint === "connections/alexa/test"), true);
    assert.deepEqual(browserErrors, []);
  } finally {
    releaseStart?.();
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("native HA pairing shows keys only after creation and enables a single provider safely", { timeout: 60000 }, async () => {
  const prefix = "/ingress/pairing-test/";
  const server = http.createServer(async (request, response) => {
    const filename = new URL(request.url, "http://localhost").pathname.slice(prefix.length) || "index.html";
    if (!["index.html", "styles.css", "app.js", "icon.svg"].includes(filename)) return response.writeHead(404).end();
    const content = await readFile(path.join(__dirname, "..", "web", filename));
    response.writeHead(200, { "Content-Type": filename.endsWith("html") ? "text/html" : filename.endsWith("css") ? "text/css" : filename.endsWith("svg") ? "image/svg+xml" : "application/javascript" }).end(content);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const status = { version: "0.3.0", mode: "standalone", providers: ["monsieur_cuisine", "bring", "alexa", "homeassistant"].map((id) => ({ id, configured: id === "bring", connected: id === "bring", error: null, lists: id === "bring" ? [{ id: "bring-list", name: "Test-Einkauf" }] : [], last_test: null })), sync: { enabled: false, interval_seconds: 60, running: false, last_run: null, last_success: null, last_error: null, items_synced: 0 }, events: [] };
  let settings = { enabled: false, interval_seconds: 60, targets: [], propagate_deletions: false };
  const integration = { enabled: false, instance_id: "synthetic-instance", suggested_url: "", token_configured: false, last_seen: null, token: "MUST-NEVER-BE-DISPLAYED-FROM-GET" };
  const calls = [];
  let rejectToken = true;
  let holdToken = false;
  let releaseToken;
  let receiveToken;
  let tokensCreated = 0;
  let ingress = false;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname.slice((prefix + "api/").length);
    calls.push({ endpoint, method: request.method(), body: request.postDataJSON() });
    const respond = (data, code = 200) => route.fulfill({ status: code, contentType: "application/json", body: JSON.stringify(data) });
    if (endpoint === "providers") return respond({ providers: providerSpecs });
    if (endpoint === "session") return respond({ authenticated: true, setup_required: false, ingress });
    if (endpoint === "status") return respond(status);
    if (endpoint === "events") return respond([]);
    if (endpoint === "connections/alexa/auth/status") return respond({ running: false, complete: false, error: null });
    if (endpoint === "integration") return respond(integration);
    if (endpoint === "integration/token") {
      assert.deepEqual(request.postDataJSON(), {});
      if (rejectToken) return respond({ detail: "Der Verbindungsschlüssel konnte nicht erstellt werden. Bitte erneut versuchen." }, 400);
      tokensCreated += 1;
      integration.enabled = true;
      integration.token_configured = true;
      integration.suggested_url = "http://listenbruecke-addon.invalid:8099";
      const token = "SYNTHETIC-PAIRING-KEY-" + tokensCreated;
      receiveToken?.();
      if (holdToken) await new Promise((resolve) => { releaseToken = resolve; });
      return respond({ token, instance_id: integration.instance_id, suggested_url: integration.suggested_url });
    }
    if (endpoint === "settings") {
      if (request.method() === "PUT") { settings = request.postDataJSON(); status.sync.enabled = settings.enabled; status.sync.interval_seconds = settings.interval_seconds; }
      return respond(settings);
    }
    if (endpoint === "sync") return respond({ ok: true, added: 0, updated: 0, removed: 0, conflicts: 0, message: "Testabgleich abgeschlossen." });
    return respond({ detail: "Unbekannte Testanfrage." }, 404);
  });

  try {
    await page.goto(origin + prefix);
    await page.locator("#last-refreshed").filter({ hasText: "Aktualisiert" }).waitFor();
    await page.locator('[data-nav="connections"]').click();
    assert.equal(await page.locator("#integration-url").inputValue(), origin, "Standalone installs should suggest their own origin");
    assert.equal(await page.locator("#integration-token").inputValue(), "");
    assert.equal(await page.locator("#integration-secret").isVisible(), false);
    assert.equal((await page.locator("body").textContent()).includes(integration.token), false);
    assert.equal(await page.locator("#integration-token").getAttribute("type"), "password");
    assert.equal(await page.locator('#ha-integration a[href="https://github.com/xerx12/listenbruecke"]').count(), 1);
    await page.locator('[data-nav="lists"]').click();
    await page.locator("#list-bring").selectOption("bring-list");
    await page.locator("#sync-interval").fill("90");
    await page.locator("#sync-enabled").check();
    await page.locator("#settings-save").click();
    await page.locator("#toast-message").filter({ hasText: "mindestens zwei" }).waitFor();
    assert.equal(calls.filter((call) => call.endpoint === "settings" && call.method === "PUT").length, 0);

    await page.locator('[data-nav="connections"]').click();
    await page.locator("#integration-create-token").click();
    await page.locator("#integration-error").filter({ hasText: "nicht erstellt" }).waitFor();
    assert.equal(await page.locator("#integration-token").inputValue(), "");
    assert.equal(await page.locator("#integration-secret").isVisible(), false);
    rejectToken = false;
    await page.locator("#integration-create-token").click();
    await page.locator("#integration-secret").waitFor({ state: "visible" });
    assert.equal(await page.locator("#integration-token").inputValue(), "SYNTHETIC-PAIRING-KEY-1");
    assert.equal(await page.locator("#integration-url").inputValue(), integration.suggested_url);
    assert.equal(await page.locator("#integration-rotation").isVisible(), true);
    assert.match(await page.locator("#integration-rotation").textContent(), /ersetzt den bisherigen/);
    await page.locator("#integration-copy-token").click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "SYNTHETIC-PAIRING-KEY-1");
    await page.locator("#integration-copy-url").click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), integration.suggested_url);
    await page.locator("#refresh-status").click();
    await page.waitForFunction(() => !document.getElementById("refresh-status").disabled);
    assert.equal(await page.locator("#integration-token").inputValue(), "SYNTHETIC-PAIRING-KEY-1", "Polling must not replace the key with an echoed GET field");
    assert.deepEqual(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length })), { local: 0, session: 0 });
    await page.locator('[data-nav="lists"]').click();
    assert.equal(await page.locator("#integration-token").inputValue(), "", "Navigation must clear the one-time key");
    assert.equal(await page.locator("#integration-secret").isVisible(), false);
    assert.equal(await page.locator("#sync-interval").inputValue(), "90", "Pairing refresh must preserve unsaved settings");
    assert.equal(await page.locator("#list-bring").inputValue(), "bring-list");
    assert.match(await page.locator("#list-readiness").textContent(), /zählt bereits mit/);
    await page.locator("#settings-save").click();
    await page.locator("#toast-message").filter({ hasText: "eingeschaltet" }).waitFor();
    assert.deepEqual(settings.targets, [{ provider: "bring", list_id: "bring-list" }]);
    assert.equal(await page.locator('#view-lists [data-sync-button]').isDisabled(), false);
    await page.locator('#view-lists [data-sync-button]').click();
    await page.locator("#sync-result").filter({ hasText: "Testabgleich" }).waitFor();

    await page.locator('[data-nav="connections"]').click();
    holdToken = true;
    const requested = new Promise((resolve) => { receiveToken = resolve; });
    await page.locator("#integration-create-token").click();
    await requested;
    await page.locator('[data-nav="overview"]').click();
    releaseToken();
    await page.waitForFunction(() => !document.getElementById("integration-create-token").disabled);
    await page.locator('[data-nav="connections"]').click();
    assert.equal(await page.locator("#integration-token").inputValue(), "", "A late response after navigation must not restore a secret");
    holdToken = false;
    await page.locator("#integration-create-token").click();
    await page.locator("#integration-secret").waitFor({ state: "visible" });
    assert.equal(await page.locator("#integration-token").inputValue(), "SYNTHETIC-PAIRING-KEY-3");
    status.mode = "addon"; ingress = true;
    integration.last_seen = "2026-11-09T20:00:00Z";
    await page.reload();
    await page.locator("#last-refreshed").filter({ hasText: "Aktualisiert" }).waitFor();
    assert.equal(await page.locator("#integration-token").inputValue(), "", "Reload must never restore a key");
    assert.equal(await page.locator("#integration-url").inputValue(), integration.suggested_url, "Add-on mode must use the backend address");
    assert.match(await page.locator("#integration-last-seen").textContent(), /Letzter Zugriff/);
    assert.equal(await page.locator("#integration-pill").textContent(), "Kontakt bestätigt");
    await page.locator("#ha-integration").screenshot({ path: "/tmp/listenbruecke-ha-pairing.png", animations: "disabled" });
    assert.equal(calls.some((call) => call.endpoint.startsWith("connections/") && call.method === "POST"), false, "Pairing must not trigger vendor connection tests");
    for (const width of [1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Pairing should fit ${width}px`);
    }
    assert.deepEqual(errors, []);
  } finally {
    releaseToken?.();
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Home Assistant brand PNGs render from the original local vector", async () => {
  const assets = [
    ["/addon-icon.png", path.join(__dirname, "..", "icon.png"), 256],
    ["/addon-logo.png", path.join(__dirname, "..", "logo.png"), 512],
    ...[["icon.png", 256], ["icon@2x.png", 512], ["logo.png", 512], ["logo@2x.png", 1024]].map(([name, size]) => ["/brand/" + name, path.join(__dirname, "..", "..", "custom_components", "listenbruecke", "brand", name), size]),
  ];
  const server = http.createServer(async (request, response) => {
    if (request.url === "/") return response.writeHead(200, { "Content-Type": "text/html" }).end(assets.map(([url], index) => `<img id="brand-${index}" src="${url}" alt="Synthetische Grafikprüfung">`).join(""));
    const asset = assets.find(([url]) => url === request.url);
    if (!asset) return response.writeHead(404).end();
    response.writeHead(200, { "Content-Type": "image/png" }).end(await readFile(asset[1]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.goto(origin + "/");
    await page.waitForFunction(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0));
    for (let index = 0; index < assets.length; index++) {
      assert.deepEqual(await page.locator("#brand-" + index).evaluate((image) => [image.naturalWidth, image.naturalHeight]), [assets[index][2], assets[index][2]]);
    }
    const pixels = await page.locator("#brand-0").evaluate((image) => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d"); context.drawImage(image, 0, 0);
      return { corner: [...context.getImageData(0, 0, 1, 1).data], mint: [...context.getImageData(128, 26, 1, 1).data] };
    });
    assert.equal(pixels.corner[3], 0);
    assert.deepEqual(pixels.mint, [211, 237, 179, 255]);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
