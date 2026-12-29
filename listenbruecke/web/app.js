"use strict";

(() => {
  let PROVIDERS = [];
  const VIEWS = { overview: "Übersicht", connections: "Verbindungen", lists: "Listen & Abgleich", events: "Protokoll" };
  const state = {
    session: null,
    status: null,
    settings: null,
    events: [],
    authenticated: false,
    refreshing: false,
    syncing: false,
    settingsDirty: false,
    toastTimer: null,
    alexaAuth: { running: false, complete: false, error: null },
    alexaSubmitting: false,
    alexaPollBusy: false,
    alexaPollTimer: null,
    alexaAuthGeneration: 0,
    integration: null,
    integrationError: null,
    integrationCreating: false,
    integrationSecretGeneration: 0,
  };
  const $ = (id) => document.getElementById(id);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const setText = (id, value) => { $(id).textContent = value; };
  const providerById = (id) => state.status?.providers?.find((provider) => provider.id === id);
  const icon = (name) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#icon-${name}`);
    svg.append(use);
    svg.setAttribute("aria-hidden", "true");
    return svg;
  };

  function errorMessage(detail) {
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      return detail.map((entry) => typeof entry === "string" ? entry : entry?.msg || "Bitte prüfe deine Eingaben.").join(" ");
    }
    return "Die Anfrage konnte nicht abgeschlossen werden. Bitte versuche es erneut.";
  }

  async function api(path, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeout || 60000);
    try {
      const response = await fetch(`api/${path}`, {
        method: options.method || "GET",
        credentials: "same-origin",
        headers: options.body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
      let payload = {};
      if (response.status !== 204) {
        try { payload = await response.json(); }
        catch { throw new Error("Der Server hat keine gültige Antwort geliefert. Bitte prüfe, ob Listenbrücke läuft."); }
      }
      if (!response.ok) {
        if (response.status === 401 && state.authenticated) {
          state.authenticated = false;
          showAuth({ authenticated: false, setup_required: false, ingress: false });
        }
        throw new Error(errorMessage(payload.detail || payload.message));
      }
      return payload;
    } catch (error) {
      if (error.name === "AbortError") throw new Error("Der Server antwortet gerade nicht. Bitte prüfe die Verbindung und versuche es erneut.");
      if (error instanceof TypeError) throw new Error("Listenbrücke ist nicht erreichbar. Bitte prüfe deine Netzwerkverbindung.");
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  function toast(message, isError = false) {
    clearTimeout(state.toastTimer);
    setText("toast-message", message);
    $("toast").classList.toggle("error", isError);
    $("toast").querySelector("use").setAttribute("href", isError ? "#icon-info" : "#icon-check");
    $("toast").hidden = false;
    state.toastTimer = setTimeout(() => { $("toast").hidden = true; }, isError ? 10000 : 6500);
  }

  async function busy(button, text, operation) {
    if (button.disabled) return;
    const label = button.querySelector("[data-label]");
    const previousText = label?.textContent;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    if (label) label.textContent = text;
    try { return await operation(); }
    catch (error) { toast(error.message, true); }
    finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      if (label) label.textContent = previousText;
      if (button.matches("[data-sync-button]")) renderOverview();
    }
  }

  function dateTime(value, fallback = "Noch keiner") {
    if (!value) return fallback;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Zeitpunkt nicht verfügbar";
    return new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
  }

  function connectionState(provider) {
    if (!state.status) return { label: "Wird geladen", className: "pending" };
    if (provider?.connected) return { label: "Verbunden", className: "success" };
    if (provider?.error) return { label: "Prüfung nötig", className: "error" };
    if (provider?.configured) return { label: "Gespeichert", className: "pending" };
    return { label: "Nicht eingerichtet", className: "neutral" };
  }

  function setPill(element, info) {
    element.textContent = info.label;
    element.className = `pill ${info.className}`;
  }

  async function loadProviders() {
    if (PROVIDERS.length) return;
    const result = await api("providers");
    if (!Array.isArray(result.providers) || !result.providers.length) throw new Error("Die Anbieter konnten nicht geladen werden.");
    PROVIDERS = result.providers;
    for (const provider of PROVIDERS) {
      if (!$("connection-" + provider.id)) createConnectionForm(provider);
    }
    createProviderCards();
  }

  function createConnectionForm(provider) {
    const panel = document.createElement("section");
    panel.className = "panel connection-panel";
    panel.id = "connection-" + provider.id;
    const heading = document.createElement("div");
    heading.className = "connection-heading";
    const mark = document.createElement("span");
    mark.className = "provider-icon " + provider.className;
    mark.append(icon(provider.icon));
    const title = document.createElement("div");
    const name = document.createElement("h2");
    name.textContent = provider.name;
    const description = document.createElement("p");
    description.textContent = provider.description;
    title.append(name, description);
    const pill = document.createElement("span");
    pill.className = "pill neutral";
    pill.dataset.providerPill = provider.id;
    pill.textContent = "Nicht eingerichtet";
    heading.append(mark, title, pill);
    const error = document.createElement("p");
    error.className = "provider-error inline-error";
    error.dataset.providerError = provider.id;
    error.setAttribute("role", "status");
    error.hidden = true;
    panel.append(heading, error);
    for (const hint of provider.hints || []) {
      const note = document.createElement("p");
      note.className = "form-hint provider-hint";
      note.textContent = hint;
      panel.append(note);
    }
    if (provider.docs_url) {
      const help = document.createElement("a");
      const url = new URL(provider.docs_url, window.location.href);
      if (url.protocol === "https:") {
        help.href = url.href;
        help.target = "_blank";
        help.rel = "noopener noreferrer";
        help.className = "text-link provider-help";
        help.textContent = "Anleitung zur Anmeldung";
        help.append(icon("external"));
        panel.append(help);
      }
    }
    const form = document.createElement("form");
    form.id = provider.id + "-form";
    form.className = "connection-form";
    const row = document.createElement("div");
    row.className = "field-row provider-fields";
    for (const field of provider.fields || []) {
      const group = document.createElement("div");
      group.className = "field";
      const label = document.createElement("label");
      label.htmlFor = provider.id + "-" + field.name;
      label.textContent = field.label;
      const input = document.createElement(field.options ? "select" : "input");
      input.id = label.htmlFor;
      input.name = field.name;
      input.required = Boolean(field.required);
      input.autocomplete = field.autocomplete || "off";
      if (field.options) {
        for (const option of field.options) {
          const entry = document.createElement("option");
          entry.value = typeof option === "string" ? option : option.value;
          entry.textContent = typeof option === "string" ? option : option.label;
          input.append(entry);
        }
      } else {
        input.type = ["email", "password", "text"].includes(field.type) ? field.type : "text";
        if (field.placeholder) input.placeholder = field.placeholder;
      }
      if (field.default !== undefined) input.defaultValue = input.value = field.default;
      group.append(label, input);
      row.append(group);
    }
    const actions = document.createElement("div");
    actions.className = "form-actions";
    const save = document.createElement("button");
    save.type = "submit";
    save.className = "button primary";
    save.append(icon("link"));
    const saveLabel = document.createElement("span");
    saveLabel.dataset.label = "";
    saveLabel.textContent = "Speichern & testen";
    save.append(saveLabel);
    const test = document.createElement("button");
    test.type = "button";
    test.className = "button secondary";
    test.dataset.test = provider.id;
    const testLabel = document.createElement("span");
    testLabel.dataset.label = "";
    testLabel.textContent = "Verbindung testen";
    test.append(testLabel);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button danger";
    remove.dataset.disconnect = provider.id;
    remove.textContent = "Zugang entfernen";
    remove.hidden = true;
    actions.append(save, test, remove);
    form.append(row, actions);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const credentials = Object.fromEntries(new FormData(form));
      await busy(save, "Verbindung wird geprüft …", () => saveAndTest(provider.id, credentials, form));
    });
    const lastTest = document.createElement("p");
    lastTest.className = "last-test";
    lastTest.dataset.lastTest = provider.id;
    lastTest.textContent = "Noch nicht geprüft";
    panel.append(form, lastTest);
    $("ha-integration").before(panel);
  }

  function createProviderCards() {
    for (const provider of PROVIDERS) {
      const card = $("provider-card-template").content.firstElementChild.cloneNode(true);
      card.dataset.providerCard = provider.id;
      card.querySelector(".provider-icon").classList.add(provider.className);
      card.querySelector(".provider-icon use").setAttribute("href", `#icon-${provider.icon}`);
      card.querySelector("h3").textContent = provider.name;
      card.querySelector(".provider-card-description").textContent = provider.description;
      card.querySelector(".provider-card-link").addEventListener("click", (event) => {
        const target = event.currentTarget.hash === "#lists" ? "list-" + provider.id : "connection-" + provider.id;
        setTimeout(() => $(target).scrollIntoView({ block: "center", behavior: "smooth" }), 30);
      });
      const participation = document.createElement("p");
      participation.className = "form-hint provider-participation";
      participation.dataset.providerParticipation = provider.id;
      $("connection-" + provider.id).append(participation);
      $("provider-cards").append(card);
      const row = $("list-selector-template").content.firstElementChild.cloneNode(true);
      row.querySelector(".provider-icon").classList.add(provider.className);
      row.querySelector(".provider-icon use").setAttribute("href", `#icon-${provider.icon}`);
      row.querySelector(".list-provider-name").textContent = provider.name;
      const selectId = `list-${provider.id}`;
      const label = row.querySelector("label");
      label.setAttribute("for", selectId);
      label.textContent = "Einkaufsliste";
      const select = row.querySelector("select");
      select.id = selectId;
      select.name = provider.id;
      select.setAttribute("aria-label", `Einkaufsliste für ${provider.name}`);
      $("list-selectors").append(row);
    }
  }

  function renderProviders() {
    for (const meta of PROVIDERS) {
      const provider = providerById(meta.id);
      const info = connectionState(provider);
      const card = document.querySelector(`[data-provider-card="${meta.id}"]`);
      setPill(card.querySelector(".pill"), info);
      const selected = selectedTargets().some((target) => target.provider === meta.id);
      const needsSelection = provider?.connected && !selected;
      card.querySelector(".provider-card-link").href = needsSelection ? "#lists" : "#connections";
      card.querySelector(".provider-card-link span").textContent = needsSelection ? "Zum Abgleich auswählen" : provider?.connected ? "Verbindung ansehen" : provider?.configured ? "Verbindung prüfen" : "Jetzt verbinden";
      const participation = document.querySelector(`[data-provider-participation="${meta.id}"]`);
      participation.hidden = !provider?.configured;
      participation.textContent = needsSelection ? "Verbunden, aber noch nicht im Abgleich. Unter „Listen & Abgleich“ die Einkaufsliste auswählen und die Einstellungen speichern."
        : selected ? state.settings?.enabled ? "Diese Einkaufsliste ist für den automatischen Abgleich ausgewählt." : "Diese Einkaufsliste ist ausgewählt. Der automatische Abgleich ist pausiert."
        : "Dieses Konto nimmt noch nicht am Abgleich teil.";
      setPill(document.querySelector(`[data-provider-pill="${meta.id}"]`), info);
      const error = document.querySelector(`[data-provider-error="${meta.id}"]`);
      error.textContent = typeof provider?.error === "string" ? provider.error : "";
      error.hidden = !error.textContent;
      const testButton = document.querySelector(`[data-test="${meta.id}"]`);
      if (!testButton.hasAttribute("aria-busy")) testButton.disabled = !provider?.configured;
      document.querySelector(`[data-disconnect="${meta.id}"]`).hidden = !provider?.configured;
      document.querySelector(`[data-last-test="${meta.id}"]`).textContent = provider?.last_test ? `Zuletzt geprüft: ${dateTime(provider.last_test)}` : "Noch nicht geprüft";
    }
    const addon = Boolean(state.session?.ingress || state.status?.mode === "addon" || state.status?.mode === "add-on");
    $("ha-addon").hidden = !addon;
    $("ha-form").hidden = addon;
    if (addon) {
      document.querySelector('[data-disconnect="homeassistant"]').hidden = true;
      const testButton = document.querySelector('[data-test="homeassistant"]');
      if (!testButton.hasAttribute("aria-busy")) testButton.disabled = false;
    }
    $$("input", $("ha-form")).forEach((input) => { input.disabled = addon; });
    $("logout").hidden = Boolean(state.session?.ingress);
    renderAlexaAuth();
    renderIntegration();
  }

  function integrationState(data) {
    return {
      enabled: data?.enabled === true,
      instance_id: typeof data?.instance_id === "string" ? data.instance_id : "",
      suggested_url: typeof data?.suggested_url === "string" ? data.suggested_url : "",
      token_configured: data?.token_configured === true,
      last_seen: typeof data?.last_seen === "string" ? data.last_seen : null,
    };
  }

  function clearIntegrationToken() {
    state.integrationSecretGeneration += 1;
    $("integration-token").value = "";
    $("integration-secret").hidden = true;
    $("integration-copy-token").disabled = true;
  }

  function renderIntegration() {
    const integration = state.integration;
    const addon = Boolean(state.session?.ingress || state.status?.mode === "addon" || state.status?.mode === "add-on");
    $("integration-url").value = integration?.suggested_url || (addon ? "" : window.location.origin);
    $("integration-copy-url").disabled = !$("integration-url").value;
    $("integration-copy-token").disabled = !$("integration-token").value;
    $("integration-rotation").hidden = !integration?.token_configured;
    $("integration-create-token").disabled = state.integrationCreating;
    $("integration-error").textContent = state.integrationError || "";
    $("integration-error").hidden = !state.integrationError;
    const info = state.integrationError ? { label: "Prüfung nötig", className: "error" }
      : !integration ? { label: "Wird geladen", className: "pending" }
      : integration.last_seen ? { label: "Kontakt bestätigt", className: "success" }
      : integration.token_configured ? { label: "Bereit zum Verbinden", className: "pending" }
      : { label: "Noch nicht eingerichtet", className: "neutral" };
    setPill($("integration-pill"), info);
    setText("integration-last-seen", integration?.last_seen ? `Letzter Zugriff aus Home Assistant: ${dateTime(integration.last_seen)}` : "Noch kein Zugriff aus Home Assistant bestätigt.");
    setText("integration-list-hint", integration?.enabled ? "Deine gemeinsame Einkaufsliste ist aktiviert und zählt beim Abgleich bereits mit. Wähle mindestens eine Anbieter-Liste dazu." : "Deine gemeinsame Einkaufsliste kann nach dem Verbinden in Home Assistant verwendet werden.");
  }

  async function copyIntegrationField(id) {
    const value = $(id).value;
    if (!value) return;
    let scratch;
    try {
      if (navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(value); }
        catch { throw new Error("clipboard_unavailable"); }
      } else {
        scratch = document.createElement("textarea");
        scratch.className = "sr-only";
        scratch.value = value;
        scratch.readOnly = true;
        document.body.append(scratch);
        scratch.focus();
        scratch.select();
        if (!document.execCommand("copy")) throw new Error("clipboard_unavailable");
      }
      toast(id === "integration-token" ? "Verbindungsschlüssel kopiert." : "Adresse kopiert.");
    } catch {
      $(id).focus();
      $(id).select();
      toast("Automatisches Kopieren ist hier nicht verfügbar. Bitte den markierten Inhalt manuell kopieren.");
    } finally {
      scratch?.remove();
    }
  }

  function renderAlexaAuth() {
    const auth = state.alexaAuth;
    const active = state.alexaSubmitting || auth.running;
    const button = $("alexa-auth-start");
    $$("input", $("alexa-form")).forEach((input) => { input.disabled = active; });
    button.disabled = active;
    button.querySelector("[data-label]").textContent = active ? "Anmeldung läuft …" : "Anmelden & verbinden";
    if (active) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
    const notice = $("alexa-auth-notice");
    notice.hidden = !active && !auth.complete && !auth.error;
    notice.className = `notice alexa-auth-notice${auth.error ? " error" : auth.complete && !active ? " success" : ""}`;
    notice.querySelector("use").setAttribute("href", auth.error ? "#icon-info" : auth.complete && !active ? "#icon-check" : "#icon-clock");
    setText("alexa-auth-message", auth.error || (active ? "Die Amazon-Anmeldung läuft. Du kannst diese Seite neu laden; der Fortschritt wird wieder angezeigt." : auth.complete ? providerById("alexa")?.connected ? "Amazon Alexa ist verbunden. Du kannst deine Einkaufsliste auswählen." : "Amazon-Anmeldung abgeschlossen. Prüfe jetzt die Verbindung." : ""));
    for (const control of $$('[data-test="alexa"], [data-disconnect="alexa"]')) {
      if (!control.hasAttribute("aria-busy")) control.disabled = active || !providerById("alexa")?.configured;
    }
    const provider = providerById("alexa");
    const info = active ? { label: "Anmeldung läuft", className: "pending" } : auth.error && !provider?.connected ? { label: "Anmeldung prüfen", className: "error" } : connectionState(provider);
    setPill(document.querySelector('[data-provider-pill="alexa"]'), info);
    const card = document.querySelector('[data-provider-card="alexa"]');
    if (!card) return;
    setPill(card.querySelector(".pill"), info);
    const needsSelection = provider?.connected && !selectedTargets().some((target) => target.provider === "alexa");
    card.querySelector(".provider-card-link").href = !active && needsSelection ? "#lists" : "#connections";
    card.querySelector(".provider-card-link span").textContent = active ? "Anmeldung ansehen" : needsSelection ? "Zum Abgleich auswählen" : provider?.connected ? "Verbindung ansehen" : provider?.configured ? "Verbindung prüfen" : "Jetzt verbinden";
  }

  function resetAlexaAuth() {
    state.alexaAuthGeneration += 1;
    clearTimeout(state.alexaPollTimer);
    state.alexaPollTimer = null;
    state.alexaSubmitting = false;
    state.alexaAuth = { running: false, complete: false, error: null };
  }

  async function pollAlexaAuth({ quiet = false } = {}) {
    if (!state.authenticated || state.alexaPollBusy || state.alexaSubmitting) return;
    clearTimeout(state.alexaPollTimer);
    state.alexaPollTimer = null;
    state.alexaPollBusy = true;
    const generation = state.alexaAuthGeneration;
    const wasRunning = state.alexaAuth.running;
    try {
      const result = await api("connections/alexa/auth/status", { timeout: 15000 });
      if (!state.authenticated || generation !== state.alexaAuthGeneration) return;
      if (typeof result.running !== "boolean" || typeof result.complete !== "boolean" || !(result.error === null || typeof result.error === "string")) throw new Error("Der Anmeldestatus ist momentan nicht verfügbar. Bitte versuche es erneut.");
      state.alexaAuth = { running: result.running, complete: result.complete, error: result.error };
      renderAlexaAuth();
      if (!result.running && (result.complete || result.error)) {
        await refresh();
        if (wasRunning && !quiet) toast(result.error || "Amazon-Anmeldung abgeschlossen.", Boolean(result.error));
      }
    } catch (error) {
      if (state.authenticated && generation === state.alexaAuthGeneration && wasRunning) {
        state.alexaAuth.error = "Der Anmeldestatus ist momentan nicht erreichbar. Listenbrücke prüft ihn erneut.";
        renderAlexaAuth();
      }
    } finally {
      state.alexaPollBusy = false;
      if (state.authenticated && state.alexaAuth.running && !state.alexaSubmitting) state.alexaPollTimer = setTimeout(() => pollAlexaAuth(), 2000);
    }
  }

  function selectedTargets() {
    return state.settings?.targets || [];
  }

  function minimumExternalTargets() {
    return state.integration?.enabled ? 1 : 2;
  }

  function hasTargets() {
    return selectedTargets().filter((target) => target.list_id).length >= minimumExternalTargets();
  }

  function connectionsReady() {
    return PROVIDERS.filter((meta) => providerById(meta.id)?.connected).length >= minimumExternalTargets()
      && selectedTargets().every((target) => !target.list_id || providerById(target.provider)?.connected);
  }

  function renderOverview() {
    const connectedCount = PROVIDERS.filter((meta) => providerById(meta.id)?.connected).length;
    const sync = state.status?.sync || {};
    const enabled = Boolean(sync.enabled);
    const running = Boolean(sync.running);
    const ready = connectionsReady();
    const minimum = minimumExternalTargets();
    setText("nav-connection-count", String(connectedCount));
    setText("setup-progress", `${connectedCount} verbunden`);
    setText("app-version", state.status?.version ? `Version ${state.status.version}` : "Listenbrücke");
    setText("app-mode", state.status?.mode === "addon" || state.session?.ingress ? "HA-Add-on" : "Selbst gehostet");
    $("global-dot").className = `status-dot ${running ? "live" : sync.last_error ? "error" : enabled && ready ? "live" : ""}`;
    setText("global-status", running ? "Abgleich läuft" : enabled ? !ready ? "Verbindung fehlt" : sync.last_error ? "Abgleich prüfen" : "Abgleich aktiv" : "Abgleich pausiert");
    setText("global-description", running ? "Deine Listen werden abgeglichen" : enabled ? `Prüfung alle ${sync.interval_seconds || 60} Sekunden` : `${connectedCount} Konten verbunden`);
    setPill($("sync-pill"), { label: running ? "Läuft" : enabled ? sync.last_error ? "Hinweis" : "Aktiv" : "Pausiert", className: running ? "pending" : enabled ? sync.last_error ? "pending" : "success" : "neutral" });
    setText("last-run", dateTime(sync.last_run, "Noch kein Durchlauf"));
    setText("last-success", dateTime(sync.last_success));
    setText("current-interval", sync.interval_seconds ? `${sync.interval_seconds} Sekunden` : "Noch nicht festgelegt");
    setText("items-synced", sync.last_run && Number.isFinite(sync.items_synced) ? String(sync.items_synced) : "–");
    $("sync-last-error").textContent = typeof sync.last_error === "string" ? sync.last_error : "";
    $("sync-last-error").hidden = !$("sync-last-error").textContent;
    $("step-connect").classList.toggle("done", ready);
    $("step-lists").classList.toggle("done", hasTargets());
    $("step-enable").classList.toggle("done", enabled);
    document.querySelector("#step-connect p").textContent = minimum === 1 ? "Mindestens einen Anbieter sicher anmelden." : "Mindestens zwei Dienste sicher anmelden.";
    const button = $("welcome-action");
    if (!ready) {
      setText("welcome-kicker", "DEINE LISTEN ZUSAMMENBRINGEN");
      $("welcome-title").replaceChildren(document.createTextNode("Einmal verbinden."), document.createElement("br"), document.createTextNode("Gemeinsam einkaufen."));
      setText("welcome-description", minimum === 1 ? "Deine gemeinsame Home-Assistant-Liste ist aktiviert. Verbinde mindestens einen Anbieter und wähle seine Einkaufsliste aus." : "Verbinde mindestens zwei Konten, wähle deine Einkaufslisten und starte den automatischen Abgleich.");
      button.replaceChildren(document.createTextNode("Verbindungen einrichten"), icon("arrow"));
      button.href = "#connections";
    } else if (!enabled) {
      setText("welcome-kicker", "DEINE KONTEN SIND BEREIT");
      $("welcome-title").replaceChildren(document.createTextNode("Die Verbindung steht."), document.createElement("br"), document.createTextNode("Dein Einkauf kann losgehen."));
      setText("welcome-description", "Wähle deine Einkaufslisten und schalte den regelmäßigen Abgleich ein, sobald alles passt.");
      button.replaceChildren(document.createTextNode("Listen & Abgleich einstellen"), icon("arrow"));
      button.href = "#lists";
    } else {
      setText("welcome-kicker", "DEIN AUTOMATISCHER ABGLEICH IST AKTIV");
      $("welcome-title").replaceChildren(document.createTextNode("Deine Listen."), document.createElement("br"), document.createTextNode("Ein gemeinsamer Einkauf."));
      setText("welcome-description", sync.last_error ? "Beim letzten Abgleich gab es einen Hinweis. Prüfe das Protokoll, um mehr zu erfahren." : "Listenbrücke prüft regelmäßig deine ausgewählten Listen. Den letzten Stand findest du unten.");
      button.replaceChildren(document.createTextNode("Protokoll ansehen"), icon("arrow"));
      button.href = "#events";
    }
    $$('[data-sync-button]').forEach((syncButton) => {
      syncButton.disabled = state.syncing || running || state.alexaAuth.running || state.alexaSubmitting || !ready || !hasTargets();
      syncButton.title = running ? "Der Abgleich läuft bereits." : !ready ? minimum === 1 ? "Verbinde mindestens einen Anbieter und prüfe die ausgewählten Verbindungen." : "Verbinde mindestens zwei Konten und prüfe die ausgewählten Verbindungen." : !hasTargets() ? minimum === 1 ? "Wähle mindestens eine Anbieter-Liste aus und speichere die Einstellungen." : "Wähle mindestens zwei Einkaufslisten aus und speichere die Einstellungen." : "Ausgewählte Listen jetzt abgleichen";
    });
  }

  function renderLists(applySettings = false) {
    for (const meta of PROVIDERS) {
      const select = $("list-" + meta.id);
      const provider = providerById(meta.id);
      const lists = Array.isArray(provider?.lists) ? provider.lists : [];
      const configuredValue = selectedTargets().find((target) => target.provider === meta.id)?.list_id || "";
      const chosenValue = applySettings ? configuredValue : state.settingsDirty ? select.value : select.value || configuredValue;
      const placeholder = document.createElement("option");
      placeholder.value = "";
      select.required = false;
      placeholder.textContent = meta.id === "homeassistant" ? "Keine zusätzliche HA-Liste" : "Nicht abgleichen";
      const options = [placeholder];
      for (const list of lists) {
        if (list.id === undefined || list.id === null) continue;
        const option = document.createElement("option");
        option.value = String(list.id);
        option.textContent = typeof list.name === "string" ? list.name : String(list.id);
        option.disabled = !provider?.connected;
        options.push(option);
      }
      if (chosenValue && !options.some((option) => option.value === String(chosenValue))) {
        const missingOption = document.createElement("option");
        missingOption.value = String(chosenValue);
        missingOption.textContent = "Gespeicherte Liste ist momentan nicht verfügbar";
        missingOption.disabled = true;
        options.push(missingOption);
      }
      select.replaceChildren(...options);
      select.value = String(chosenValue);
      select.disabled = !provider?.connected && !chosenValue;
    }
    const minimum = minimumExternalTargets();
    const ready = PROVIDERS.filter((meta) => providerById(meta.id)?.connected && providerById(meta.id)?.lists?.length).length >= minimum;
    setText("lists-description", minimum === 1 ? "Deine gemeinsame Home-Assistant-Liste ist bereits dabei. Wähle mindestens eine Anbieter-Liste dazu." : "Wähle mindestens zwei Einkaufslisten aus. Die übrigen Dienste kannst du bei Bedarf ergänzen.");
    setText("list-readiness", minimum === 1 ? ready ? "Die gemeinsame Home-Assistant-Liste zählt bereits mit. Wähle mindestens eine Anbieter-Liste dazu." : "Verbinde mindestens einen Anbieter. Deine gemeinsame Home-Assistant-Liste zählt bereits mit." : ready ? "Wähle mindestens zwei Listen aus. Die übrigen Dienste kannst du bei Bedarf ergänzen." : "Verbinde mindestens zwei Konten und prüfe die Verbindungen, damit ihre verfügbaren Listen hier erscheinen.");
    if (applySettings && state.settings) {
      $("sync-enabled").checked = Boolean(state.settings.enabled);
      $("sync-interval").value = state.settings.interval_seconds || 60;
      $("sync-deletions").checked = Boolean(state.settings.propagate_deletions);
      state.settingsDirty = false;
    }
  }

  function renderEvents() {
    const container = $("event-list");
    if (!state.events.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const heading = document.createElement("h3");
      heading.textContent = "Hier beginnt deine Verbindung.";
      const description = document.createElement("p");
      description.textContent = "Sobald du ein Konto prüfst oder Listen abgleichst, erscheinen die Ereignisse hier.";
      empty.append(icon("activity"), heading, description);
      container.replaceChildren(empty);
      return;
    }
    const rows = state.events.slice().sort((left, right) => {
      const difference = new Date(right.time).getTime() - new Date(left.time).getTime();
      return Number.isFinite(difference) ? difference : 0;
    }).map((event) => {
      const row = document.createElement("div");
      row.className = "event-row";
      const time = document.createElement("time");
      time.className = "event-time";
      time.textContent = dateTime(event.time, "–");
      if (event.time) time.dateTime = String(event.time);
      const level = document.createElement("span");
      const normalizedLevel = String(event.level || "info").toLowerCase();
      const labels = { error: "Fehler", warning: "Hinweis", warn: "Hinweis", success: "Erfolgreich", info: "Info", debug: "Detail" };
      setPill(level, { label: labels[normalizedLevel] || "Info", className: normalizedLevel === "error" ? "error" : normalizedLevel === "success" ? "success" : ["warning", "warn"].includes(normalizedLevel) ? "pending" : "neutral" });
      const message = document.createElement("span");
      message.className = "event-message";
      message.textContent = typeof event.message === "string" ? event.message : "Ereignis ohne Nachricht";
      row.append(time, level, message);
      return row;
    });
    container.replaceChildren(...rows);
  }

  function route() {
    clearIntegrationToken();
    const requested = window.location.hash.slice(1) || "overview";
    const view = Object.hasOwn(VIEWS, requested) ? requested : "overview";
    for (const id of Object.keys(VIEWS)) $("view-" + id).hidden = id !== view;
    for (const item of $$("[data-nav]")) {
      if (item.dataset.nav === view) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    setText("breadcrumb-current", VIEWS[view]);
    document.title = `${VIEWS[view]} · Listenbrücke`;
  }

  function showAuth(session) {
    clearIntegrationToken();
    state.integration = null;
    state.integrationError = null;
    resetAlexaAuth();
    state.session = session;
    state.authenticated = false;
    $("boot").hidden = true;
    $("app").hidden = true;
    $("auth-screen").hidden = false;
    $("auth-form").reset();
    $$(".connection-panel form").forEach((form) => form.reset());
    $("mc-auth-fallback").hidden = true;
    $("mc-auth-fallback").removeAttribute("href");
    $("auth-error").hidden = true;
    const setup = Boolean(session.setup_required);
    setText("auth-title", setup ? "Willkommen bei Listenbrücke." : "Willkommen zurück.");
    setText("auth-description", setup ? "Lege ein Passwort fest, um deine Konten und Einstellungen zu schützen." : "Melde dich mit deinem Listenbrücke-Passwort an.");
    $("auth-confirm-group").hidden = !setup;
    $("auth-confirm").required = setup;
    $("auth-confirm").disabled = !setup;
    $("auth-password").autocomplete = setup ? "new-password" : "current-password";
    $("auth-password").minLength = setup ? 12 : 1;
    $("auth-password").placeholder = setup ? "Mindestens 12 Zeichen" : "Dein Passwort";
    $("auth-submit").querySelector("[data-label]").textContent = setup ? "Listenbrücke einrichten" : "Anmelden";
    $("auth-password").focus();
  }

  async function showApp(session) {
    await loadProviders();
    state.session = session;
    state.authenticated = true;
    $("boot").hidden = true;
    $("auth-screen").hidden = true;
    $("app").hidden = false;
    route();
    renderProviders();
    await refresh({ includeSettings: true });
    await pollAlexaAuth({ quiet: true });
  }

  async function refresh({ includeSettings = false, quiet = false } = {}) {
    if (state.refreshing || !state.authenticated) return;
    state.refreshing = true;
    $("refresh-status").setAttribute("aria-busy", "true");
    try {
      const [status, settings, integration] = await Promise.all([
        api("status", { timeout: 20000 }),
        includeSettings || !state.settings ? api("settings", { timeout: 20000 }) : Promise.resolve(null),
        api("integration", { timeout: 15000 }).then((data) => ({ data })).catch((error) => ({ error: error.message })),
      ]);
      if (!status || !Array.isArray(status.providers) || typeof status.sync !== "object") throw new Error("Der Status des Servers ist unvollständig. Bitte versuche es erneut.");
      state.status = status;
      if (settings) state.settings = settings;
      const applySettings = Boolean(settings) || !state.settingsDirty;
      if (!settings && !state.settingsDirty && state.settings) {
        state.settings = {
          ...state.settings,
          enabled: Boolean(status.sync.enabled),
          interval_seconds: Number.isInteger(status.sync.interval_seconds) ? status.sync.interval_seconds : state.settings.interval_seconds,
          targets: Array.isArray(status.sync.targets) ? status.sync.targets : state.settings.targets,
          propagate_deletions: typeof status.sync.propagate_deletions === "boolean" ? status.sync.propagate_deletions : state.settings.propagate_deletions,
        };
      }
      if (integration.data) {
        state.integration = integrationState(integration.data);
        state.integrationError = null;
      } else state.integrationError = integration.error;
      if (Array.isArray(status.events)) state.events = status.events;
      $("server-error").hidden = true;
      renderProviders();
      renderLists(applySettings);
      renderOverview();
      renderEvents();
      setText("last-refreshed", `Aktualisiert um ${new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" }).format(new Date())} Uhr`);
    } catch (error) {
      if (state.authenticated) {
        $("server-error").textContent = error.message;
        $("server-error").hidden = false;
        if (!quiet) toast(error.message, true);
      }
    } finally {
      state.refreshing = false;
      $("refresh-status").removeAttribute("aria-busy");
    }
  }

  async function testProvider(id) {
    const result = await api(`connections/${id}/test`, { method: "POST", body: {} });
    await refresh();
    const provider = result?.provider || result;
    if (provider?.connected === false || provider?.error) throw new Error(errorMessage(provider.error || "Die Verbindung konnte nicht hergestellt werden."));
    const name = PROVIDERS.find((entry) => entry.id === id)?.name || "Konto";
    const selected = selectedTargets().some((target) => target.provider === id);
    toast(`${name}: Verbindung erfolgreich geprüft.` + (!selected ? " Wähle die Einkaufsliste unter „Listen & Abgleich“ aus und speichere die Einstellungen." : !state.settings?.enabled ? " Der automatische Abgleich ist pausiert. Aktiviere ihn unter „Listen & Abgleich“." : ""));
    return result;
  }

  async function saveAndTest(id, credentials, form) {
    try {
      await api(`connections/${id}`, { method: "PUT", body: credentials });
      form?.reset();
      await testProvider(id);
    } finally {
      form?.reset();
      await refresh();
    }
  }

  async function runSync(button) {
    if (state.syncing) return;
    await busy(button, "Listen werden abgeglichen …", async () => {
      state.syncing = true;
      renderOverview();
      try {
        const result = await api("sync", { method: "POST", body: {}, timeout: 120000 });
        const counts = [];
        if (!result.accepted) {
          if (Number.isFinite(result.added)) counts.push(`${result.added} hinzugefügt`);
          if (Number.isFinite(result.updated)) counts.push(`${result.updated} aktualisiert`);
          if (Number.isFinite(result.removed)) counts.push(`${result.removed} entfernt`);
          if (Number.isFinite(result.conflicts) && result.conflicts > 0) counts.push(`${result.conflicts} Konflikte`);
        }
        const message = [typeof result.message === "string" ? result.message : result.accepted ? "Der Abgleich wurde gestartet. Den Fortschritt findest du in der Übersicht." : result.ok === false ? "Der Abgleich konnte nicht vollständig abgeschlossen werden." : "Der Abgleich ist abgeschlossen.", counts.join(" · ")].filter(Boolean).join(" ");
        $("sync-result").textContent = message;
        $("sync-result").className = `banner${result.ok === false || result.conflicts > 0 ? " warning" : ""}`;
        $("sync-result").hidden = false;
        toast(message);
      } finally {
        state.syncing = false;
        await refresh();
        renderOverview();
      }
    });
  }

  $("auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const setup = Boolean(state.session?.setup_required);
    const password = $("auth-password").value;
    if (setup && password !== $("auth-confirm").value) {
      setText("auth-error", "Die beiden Passwörter stimmen noch nicht überein.");
      $("auth-error").hidden = false;
      $("auth-confirm").focus();
      return;
    }
    await busy($("auth-submit"), setup ? "Wird eingerichtet …" : "Wird angemeldet …", async () => {
      try {
        $("auth-error").hidden = true;
        await api(setup ? "setup" : "login", { method: "POST", body: { password } });
        $("auth-form").reset();
        const session = await api("session");
        if (!session.authenticated) throw new Error("Die Anmeldung wurde noch nicht bestätigt. Bitte versuche es erneut.");
        await showApp(session);
      } catch (error) {
        $("auth-password").value = "";
        $("auth-confirm").value = "";
        $("auth-error").textContent = error.message;
        $("auth-error").hidden = false;
        $("auth-password").focus();
      }
    });
  });

  $("bring-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const credentials = { email: $("bring-email").value.trim(), password: $("bring-password").value };
    await busy(form.querySelector('[type="submit"]'), "Verbindung wird geprüft …", () => saveAndTest("bring", credentials, form));
  });

  $("ha-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const credentials = { url: $("ha-url").value.trim().replace(/\/+$/, ""), token: $("ha-token").value.trim() };
    await busy(form.querySelector('[type="submit"]'), "Verbindung wird geprüft …", () => saveAndTest("homeassistant", credentials, form));
  });

  $("ha-auto-connect").addEventListener("click", (event) => busy(event.currentTarget, "Verbindung wird geprüft …", () => saveAndTest("homeassistant", { auto: true })));

  $("alexa-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (state.alexaSubmitting || state.alexaAuth.running) return;
    resetAlexaAuth();
    const generation = state.alexaAuthGeneration;
    const credentials = { email: $("alexa-email").value.trim(), password: $("alexa-password").value, code: $("alexa-code").value.trim() };
    state.alexaSubmitting = true;
    state.alexaAuth.running = true;
    renderAlexaAuth();
    const request = api("connections/alexa/auth/start", { method: "POST", body: credentials });
    // The request body has been serialized. Keep no password or one-time code
    // in the visible form while the background login is running.
    $("alexa-password").value = "";
    $("alexa-code").value = "";
    credentials.password = "";
    credentials.code = "";
    try {
      const result = await request;
      if (generation !== state.alexaAuthGeneration || !state.authenticated) return;
      if (result.running !== true) throw new Error("Die Amazon-Anmeldung konnte nicht gestartet werden. Bitte versuche es erneut.");
    } catch (error) {
      if (generation === state.alexaAuthGeneration && state.authenticated) {
        state.alexaAuth = { running: false, complete: false, error: error.message };
        toast(error.message, true);
      }
    } finally {
      if (generation === state.alexaAuthGeneration) {
        $("alexa-password").value = "";
        $("alexa-code").value = "";
        state.alexaSubmitting = false;
        renderAlexaAuth();
        if (state.alexaAuth.running) await pollAlexaAuth();
      }
    }
  });

  $("mc-auth-start").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const newTab = window.open("about:blank", "_blank");
    if (newTab) newTab.opener = null;
    await busy(button, "Anmeldung wird geöffnet …", async () => {
      try {
        const result = await api("connections/monsieur_cuisine/auth/start", { method: "POST", body: {} });
        const url = new URL(result.authorization_url);
        if (!["https:", "http:"].includes(url.protocol)) throw new Error("Die Anmeldeadresse ist ungültig. Bitte versuche es erneut.");
        const fallback = $("mc-auth-fallback");
        fallback.href = url.href;
        fallback.hidden = false;
        if (newTab) newTab.location.href = url.href;
        toast("Die Lidl-Anmeldung ist geöffnet. Übernimm anschließend den Code aus dem Browserhelfer.");
      } catch (error) {
        newTab?.close();
        throw error;
      }
    });
  });

  $("mc-auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    await busy(form.querySelector('[type="submit"]'), "Anmeldung wird übernommen …", async () => {
      let credentials;
      try { credentials = JSON.parse($("mc-auth-code").value.trim()); }
      catch { throw new Error("Bitte füge den vollständigen JSON-Code aus dem Browserhelfer ein."); }
      if (typeof credentials?.code !== "string" || typeof credentials?.state !== "string" || !credentials.code || !credentials.state) throw new Error("Der Anmeldecode muss die beiden Felder „code“ und „state“ enthalten.");
      try {
        await api("connections/monsieur_cuisine/auth/complete", { method: "POST", body: { code: credentials.code, state: credentials.state } });
        form.reset();
        await testProvider("monsieur_cuisine");
      } finally {
        form.reset();
        await refresh();
      }
    });
  });

  document.addEventListener("click", (event) => {
    const test = event.target.closest?.("[data-test]");
    if (test) busy(test, "Wird geprüft …", () => testProvider(test.dataset.test));
    const remove = event.target.closest?.("[data-disconnect]");
    if (remove) busy(remove, "Zugang wird entfernt …", async () => {
      const id = remove.dataset.disconnect;
      await api(`connections/${id}`, { method: "DELETE", body: {} });
      if (id === "alexa") resetAlexaAuth();
      await refresh();
      toast("Der gespeicherte Zugang wurde entfernt.");
    });
  });

  $("settings-form").addEventListener("input", () => { state.settingsDirty = true; });
  $("settings-form").addEventListener("change", () => { state.settingsDirty = true; });
  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    await busy($("settings-save"), "Wird gespeichert …", async () => {
      const targets = PROVIDERS.map((meta) => ({ provider: meta.id, list_id: $("list-" + meta.id).value })).filter((target) => target.list_id);
      const enabled = $("sync-enabled").checked;
      if (enabled && targets.length < minimumExternalTargets()) throw new Error(minimumExternalTargets() === 1 ? "Wähle mindestens eine Anbieter-Liste aus. Deine gemeinsame Home-Assistant-Liste zählt bereits mit." : "Wähle mindestens zwei Einkaufslisten aus, um den automatischen Abgleich einzuschalten.");
      if (!targets.every((target) => providerById(target.provider)?.connected)) throw new Error("Prüfe zuerst die ausgewählten Verbindungen oder nimm deren Listen aus dem Abgleich.");
      const settings = { enabled, interval_seconds: Number($("sync-interval").value), targets, propagate_deletions: $("sync-deletions").checked };
      await api("settings", { method: "PUT", body: settings });
      state.settings = settings;
      state.settingsDirty = false;
      await refresh({ includeSettings: true });
      toast(enabled ? "Einstellungen gespeichert. Der automatische Abgleich ist eingeschaltet." : "Einstellungen gespeichert. Der automatische Abgleich ist pausiert.");
    });
  });

  $$('[data-sync-button]').forEach((button) => button.addEventListener("click", () => runSync(button)));
  $("refresh-status").addEventListener("click", () => busy($("refresh-status"), "", () => refresh()));
  $("refresh-events").addEventListener("click", () => busy($("refresh-events"), "Wird aktualisiert …", async () => {
    const result = await api("events");
    state.events = Array.isArray(result) ? result : Array.isArray(result.events) ? result.events : [];
    renderEvents();
    toast("Das Protokoll ist aktuell.");
  }));
  $("integration-create-token").addEventListener("click", () => busy($("integration-create-token"), "Schlüssel wird erstellt …", async () => {
    clearIntegrationToken();
    const generation = state.integrationSecretGeneration;
    state.integrationCreating = true;
    state.integrationError = null;
    renderIntegration();
    try {
      const result = await api("integration/token", { method: "POST", body: {} });
      if (typeof result.token !== "string" || !result.token || result.token.length > 4096) throw new Error("Der Verbindungsschlüssel konnte nicht angezeigt werden. Bitte erstelle einen neuen Schlüssel.");
      state.integration = integrationState({ ...state.integration, enabled: true, token_configured: true, instance_id: result.instance_id, suggested_url: result.suggested_url });
      const display = generation === state.integrationSecretGeneration && state.authenticated;
      if (display) {
        $("integration-token").value = result.token;
        $("integration-secret").hidden = false;
      }
      result.token = "";
      await refresh();
      if (state.authenticated) toast(display ? "Verbindungsschlüssel erstellt. Kopiere ihn jetzt in deine Home-Assistant-Integration." : "Schlüssel erstellt. Die einmalige Anzeige wurde beim Seitenwechsel geschlossen.");
    } catch (error) {
      state.integrationError = error.message;
      throw error;
    } finally {
      state.integrationCreating = false;
      renderIntegration();
      renderLists();
      renderOverview();
    }
  }));
  $("integration-copy-url").addEventListener("click", () => copyIntegrationField("integration-url"));
  $("integration-copy-token").addEventListener("click", () => copyIntegrationField("integration-token"));
  $("logout").addEventListener("click", () => busy($("logout"), "", async () => {
    await api("logout", { method: "POST", body: {} });
    state.status = null;
    state.settings = null;
    state.events = [];
    showAuth({ authenticated: false, setup_required: false, ingress: false });
  }));
  $("toast-close").addEventListener("click", () => { $("toast").hidden = true; clearTimeout(state.toastTimer); });
  window.addEventListener("hashchange", () => { route(); window.scrollTo({ top: 0 }); });
  document.addEventListener("click", (event) => {
    if (event.target.closest?.('a[href^="#"]')) clearIntegrationToken();
  }, true);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.authenticated) refresh({ quiet: true }); });
  window.addEventListener("pagehide", clearIntegrationToken);

  route();
  renderProviders();
  renderLists();
  renderEvents();
  api("session", { timeout: 20000 }).then((session) => session.authenticated ? showApp(session) : showAuth(session)).catch((error) => {
    $("boot").replaceChildren(icon("info"), document.createTextNode(error.message));
  });
  setInterval(() => { if (!document.hidden && state.authenticated) refresh({ quiet: true }); }, 10000);
})();
