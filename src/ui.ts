import { createHash } from "node:crypto";
import type { SessionRole } from "./browser-sessions.js";
import { readFileSync } from "node:fs";
const assetHash = (file: string) => createHash("sha256").update(readFileSync(new URL(`../assets/${file}`, import.meta.url))).digest("hex").slice(0, 16);

function connectedAppUrl(publicBaseUrl: string | undefined, port: number): string {
  const url = new URL(publicBaseUrl || "http://localhost:8080");
  url.port = String(port);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function renderUi(publicBaseUrl?: string, role?: SessionRole, oidcEnabled = false): string {
  const actualUrl = connectedAppUrl(publicBaseUrl, 5006);
  const ghostfolioUrl = connectedAppUrl(publicBaseUrl, 3333);
  return `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#080d19">
  <link rel="icon" type="image/png" href="/assets/finance-hub-mark.png">
  <title>Übersicht · Finance Hub</title>
  <link rel="stylesheet" href="/assets/app.css?v=${assetHash("app.css")}">
</head>
<body class="density-compact" data-role="${role ?? "guest"}">
  <a class="skip-link" href="#main-content">Zum Inhalt springen</a>
  <div class="app">
    <aside class="sidebar" aria-label="Hauptnavigation">
      <div class="brand"><img src="/assets/finance-hub-mark.png" alt="" width="34" height="34" fetchpriority="high"><div><strong>Finance Hub</strong><span>Privater Finanzbereich</span></div></div>
      <button class="cmdk-trigger" type="button" data-fh-click="openCmdk()" aria-label="Schnellsprung öffnen"><span>⌕ Schnellsprung …</span><kbd>⌘K</kbd></button>
      <nav><ul class="nav-list" id="desktop-nav"></ul></nav>
      <div class="nav-spacer"></div>
      <div class="side-prefs" aria-label="Darstellung">
        <button class="side-pref-btn" type="button" data-fh-click="toggleDensity()" title="Ansichtsdichte umschalten"><span>Dichte</span><strong data-fh-density-label>Kompakt</strong></button>
        <button class="side-pref-btn" type="button" data-fh-click="cycleTheme()" title="Farbschema wechseln"><span>Theme</span><strong data-fh-theme-label>Dunkel</strong></button>
      </div>
      <div class="side-links" aria-label="Verbundene Anwendungen">
        <a class="nav-item" href="${actualUrl}" target="_blank" rel="noopener noreferrer" title="Actual Budget in einem neuen Tab öffnen">Actual Budget</a>
        <a class="nav-item" href="${ghostfolioUrl}" target="_blank" rel="noopener noreferrer" title="Ghostfolio in einem neuen Tab öffnen">Ghostfolio</a>
      </div>
    </aside>
    <main class="content" id="main-content">
      <div class="content-inner">
        <header class="page-header">
          <div><p class="eyebrow" id="page-eyebrow" hidden>Finance Hub</p><h1 id="page-title">Übersicht</h1><p class="subtitle" id="page-subtitle">Finanzen, Vermögen und offene Punkte auf einen Blick.</p>${role === "viewer" ? '<span class="viewer-badge">Nur lesen</span>' : ""}</div>
          <div class="header-actions">
            <button class="button quiet header-cmdk-btn" type="button" data-fh-click="openCmdk()" aria-label="Schnellsprung öffnen" title="Schnellsprung (⌘K / Strg+K)"><span aria-hidden="true">⌕</span><span class="desktop-label">⌘K</span></button>
            <button class="button quiet" id="refresh-button" type="button" data-fh-click="headerAction()" aria-label="Übersicht aktualisieren">
              <span aria-hidden="true">↻</span><span class="desktop-label">Aktualisieren</span>
            </button>
          </div>
        </header>
        <div id="message" class="notice" role="status" aria-live="polite"></div>
        <section class="token-request" id="token-request" aria-hidden="true" aria-labelledby="token-request-title">
          <h2 id="token-request-title">Zugang zum Finance Hub</h2>
          <p>Bestätige deinen Zugang mit dem Verwaltungstoken. Ohne Vertrauensoption gilt der Zugang acht Stunden.</p>
          ${oidcEnabled ? '<a class="button oidc-login" href="/auth/oidc/login">Anmelden mit Pocket ID</a>' : ""}
          <form id="token-form">
            <label for="token-input">Verwaltungstoken</label>
            <div class="token-request-row">
              <input id="token-input" type="password" autocomplete="off" spellcheck="false" required>
              <button class="button" type="submit">Daten laden</button>
            </div>
            <label class="trusted-browser-option"><input id="remember-browser" name="remember-browser" type="checkbox" autocomplete="off"> <span>Diesem Browser 90 Tage vertrauen</span></label>
            <p>Nur auf deinem eigenen Gerät wählen. Unter Status kannst du jeden Zugang einzeln widerrufen. Der Verwaltungstoken wird nicht im Browser gespeichert.</p>
          </form>
        </section>
        <div id="dashboard" aria-busy="true">
          <section class="wealth-overview" aria-label="Vermögensübersicht">
            <div><div class="skeleton" style="width:52%;height:18px">Lädt</div><div class="skeleton" style="width:72%;height:48px;margin-top:10px">Lädt</div></div>
            <div class="skeleton" style="width:100%;height:28px">Lädt</div>
          </section>
        </div>
      </div>
    </main>
    <nav class="mobile-nav" id="mobile-nav" aria-label="Mobile Hauptnavigation"></nav>
  </div>
<script src="/assets/ui-actions.js?v=${assetHash("ui-actions.js")}" defer></script>
<script src="/assets/shell-enhancements.js?v=${assetHash("shell-enhancements.js")}" defer></script>
<script src="/assets/month-check.js?v=${assetHash("month-check.js")}" defer></script>
<script src="/assets/month-close.js?v=${assetHash("month-close.js")}" defer></script>
<script src="/assets/saved-views.js?v=${assetHash("saved-views.js")}" defer></script>
<script src="/assets/card-upload.js?v=${assetHash("card-upload.js")}" defer></script>
<script src="/assets/payment-paths.js?v=${assetHash("payment-paths.js")}" defer></script>
<script src="/assets/app.js?v=${assetHash("app.js")}" defer></script>
</body>
</html>`;
}
