/* Finance Hub Shell Enhancements: Compact Density, Theme Toggle, Slide-Over Drawer & Quick-Jump (⌘K). */
(function(){
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

  // --- Density (default: compact) ---
  function currentDensity(){
    try { return localStorage.getItem("fhDensity") === "standard" ? "standard" : "compact"; }
    catch { return "compact"; }
  }
  function applyDensity(mode){
    const safe = mode === "standard" ? "standard" : "compact";
    document.body.classList.toggle("density-compact", safe === "compact");
    document.body.classList.toggle("density-standard", safe === "standard");
    try { localStorage.setItem("fhDensity", safe); } catch {}
    document.querySelectorAll("[data-fh-density-label]").forEach(el => {
      el.textContent = safe === "compact" ? "Kompakt" : "Standard";
    });
  }
  function toggleDensity(){
    applyDensity(currentDensity() === "compact" ? "standard" : "compact");
  }

  // --- Theme (default: dark, supports light & system) ---
  function currentTheme(){
    try {
      const v = localStorage.getItem("fhTheme");
      return v === "light" || v === "system" ? v : "dark";
    } catch { return "dark"; }
  }
  function resolveTheme(pref){
    if(pref === "system") return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
    return pref;
  }
  function applyTheme(pref){
    const safe = pref === "light" || pref === "system" ? pref : "dark";
    const resolved = resolveTheme(safe);
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePref = safe;
    const meta = document.querySelector('meta[name="theme-color"]');
    if(meta) meta.setAttribute("content", resolved === "light" ? "#f4f6fb" : "#080d19");
    try { localStorage.setItem("fhTheme", safe); } catch {}
    const labels = { dark: "Dunkel", light: "Hell", system: "System" };
    document.querySelectorAll("[data-fh-theme-label]").forEach(el => {
      el.textContent = labels[safe] || "Dunkel";
    });
  }
  function cycleTheme(){
    const order = ["dark", "light", "system"];
    const next = order[(order.indexOf(currentTheme()) + 1) % order.length];
    applyTheme(next);
  }
  window.matchMedia?.("(prefers-color-scheme: light)").addEventListener?.("change", () => {
    if(currentTheme() === "system") applyTheme("system");
  });

  // --- Slide-Over Detail Drawer ---
  let lastFocused = null;
  function ensureDrawer(){
    let el = document.getElementById("fh-drawer");
    if(el) return el;
    el = document.createElement("div");
    el.id = "fh-drawer";
    el.className = "fh-drawer";
    el.hidden = true;
    el.innerHTML =
      '<div class="fh-drawer-backdrop" data-fh-drawer-close="1"></div>' +
      '<aside class="fh-drawer-panel" role="dialog" aria-modal="true" aria-labelledby="fh-drawer-title">' +
        '<header class="fh-drawer-head">' +
          '<div><p class="fh-drawer-kicker" id="fh-drawer-kicker"></p><h2 id="fh-drawer-title"></h2></div>' +
          '<button type="button" class="fh-icon-btn" data-fh-drawer-close="1" aria-label="Detailbereich schließen">✕</button>' +
        '</header>' +
        '<div class="fh-drawer-body" id="fh-drawer-body"></div>' +
        '<footer class="fh-drawer-foot" id="fh-drawer-foot"></footer>' +
      '</aside>';
    document.body.appendChild(el);
    el.addEventListener("click", e => {
      if(e.target.closest?.("[data-fh-drawer-close]")) closeDrawer();
    });
    return el;
  }
  function openDrawer(opts){
    const el = ensureDrawer();
    lastFocused = document.activeElement;
    document.getElementById("fh-drawer-kicker").textContent = opts.kicker || "Details";
    document.getElementById("fh-drawer-title").textContent = opts.title || "";
    document.getElementById("fh-drawer-body").innerHTML = opts.bodyHtml || "";
    const foot = document.getElementById("fh-drawer-foot");
    foot.innerHTML = opts.footerHtml || '<button type="button" class="button secondary" data-fh-drawer-close="1">Schließen</button>';
    el.hidden = false;
    document.body.classList.add("fh-drawer-open");
    el.querySelector(".fh-icon-btn")?.focus();
  }
  function closeDrawer(){
    const el = document.getElementById("fh-drawer");
    if(!el || el.hidden) return;
    el.hidden = true;
    document.body.classList.remove("fh-drawer-open");
    if(lastFocused && typeof lastFocused.focus === "function") lastFocused.focus();
  }

  // --- Quick-Jump Command Palette (⌘K) ---
  let cmdItemsCache = [];
  let cmdActiveIndex = 0;

  function ensureCmdk(){
    let el = document.getElementById("fh-cmdk");
    if(el) return el;
    el = document.createElement("div");
    el.id = "fh-cmdk";
    el.className = "fh-cmdk";
    el.hidden = true;
    el.innerHTML =
      '<div class="fh-cmdk-backdrop" data-fh-cmdk-close="1"></div>' +
      '<div class="fh-cmdk-dialog" role="dialog" aria-modal="true" aria-label="Schnellsprung">' +
        '<div class="fh-cmdk-input-row">' +
          '<span class="fh-cmdk-icon" aria-hidden="true">⌕</span>' +
          '<input id="fh-cmdk-input" type="search" autocomplete="off" spellcheck="false" placeholder="Bereich, Ticker (z. B. CRM), Aktion oder Upload suchen …">' +
          '<kbd class="fh-kbd">ESC</kbd>' +
        '</div>' +
        '<div class="fh-cmdk-list" id="fh-cmdk-list" role="listbox"></div>' +
      '</div>';
    document.body.appendChild(el);
    el.addEventListener("click", e => {
      if(e.target.closest?.("[data-fh-cmdk-close]")) closeCmdk();
      const row = e.target.closest?.("[data-cmdk-idx]");
      if(row) runCmdkItem(Number(row.dataset.cmdkIdx));
    });
    const input = el.querySelector("#fh-cmdk-input");
    input.addEventListener("input", () => {
      cmdActiveIndex = 0;
      renderCmdkList(input.value);
    });
    input.addEventListener("keydown", e => {
      if(e.key === "ArrowDown"){ e.preventDefault(); cmdActiveIndex = Math.min(cmdItemsCache.length - 1, cmdActiveIndex + 1); highlightCmdk(); }
      else if(e.key === "ArrowUp"){ e.preventDefault(); cmdActiveIndex = Math.max(0, cmdActiveIndex - 1); highlightCmdk(); }
      else if(e.key === "Enter" && cmdItemsCache[cmdActiveIndex]){ e.preventDefault(); runCmdkItem(cmdActiveIndex); }
    });
    return el;
  }

  function gatherCmdkItems(){
    const nav = [
      { group: "Fokus", title: "Übersicht", sub: "Nettovermögen, Aktionsfokus & Verlauf", href: "#/overview" },
      { group: "Fokus", title: "Prüfen · Aufgaben-Inbox", sub: "Offene Buchungen, KI-Vorschläge & Maßnahmen", href: "#/review" },
      { group: "Fokus", title: "Monatsabschluss (5-Minuten-Flow)", sub: "Geführter 4-Schritt-Abschluss für den aktuellen Monat", href: "#/month-close" },
      { group: "Geld & Portfolio", title: "Cashflow & Ausgaben", sub: "Monatsausgaben, Kategorien & Buchungen", href: "#/spending" },
      { group: "Geld & Portfolio", title: "Vermögen & Bestände", sub: "Konten, Depots, Gold live & Vorsorge", href: "#/assets" },
      { group: "Geld & Portfolio", title: "Investment-Cockpit", sub: "Aktive Preiszonen-Signale & Thesen", href: "?analysisView=investment-newsletters#/analyses" },
      { group: "Geld & Portfolio", title: "Krypto & §22 Steuer", sub: "Solana Staking-Rewards & Steuerstatus", href: "?analysisView=crypto-origin-tax#/analyses" },
      { group: "Strategie & Betrieb", title: "Planen · Entscheidungslabor (FIRE)", sub: "20-Jahres-Szenarien & Sparhebel", href: "#/decision-lab" },
      { group: "Strategie & Betrieb", title: "Analysen · Ausgabenstruktur", sub: "Jahresvergleich & Ausgabenklassen", href: "#/analyses" },
      { group: "Strategie & Betrieb", title: "System & Datenstatus", sub: "Sync-Ampeln, Backups & Browserzugänge", href: "#/data-status" },
      { group: "Uploads", title: "Kreditkartenabrechnung (PDF)", sub: "Miles & More / Karten-PDF lokal prüfen", href: "#/card-documents" },
      { group: "Uploads", title: "Sutor Riester PDF", sub: "Monatlichen Depotauszug prüfen", href: "#/sutor-riester" },
      { group: "Uploads", title: "DRV Renteninformation", sub: "Renten-PDF hochladen & übernehmen", href: "#/pension-documents" }
    ];
    const extra = typeof window.FinanceCmdkProvider === "function" ? (window.FinanceCmdkProvider() || []) : [];
    const prefs = [
      { group: "Ansicht", title: "Ansichtsdichte umschalten (" + (currentDensity() === "compact" ? "→ Standard" : "→ Kompakt") + ")", sub: "Kompakt oder luftigeres Standard-Layout", action: toggleDensity },
      { group: "Ansicht", title: "Farbschema wechseln (Dunkel / Hell / System)", sub: "Aktuell: " + currentTheme(), action: cycleTheme }
    ];
    return [...nav, ...extra, ...prefs];
  }

  function renderCmdkList(query){
    const q = String(query || "").trim().toLocaleLowerCase("de-DE");
    const all = gatherCmdkItems();
    cmdItemsCache = all.filter(it => !q || (it.title + " " + it.sub + " " + it.group).toLocaleLowerCase("de-DE").includes(q)).slice(0, 12);
    const list = document.getElementById("fh-cmdk-list");
    if(!list) return;
    if(!cmdItemsCache.length){
      list.innerHTML = '<div class="fh-cmdk-empty">Keine Treffer für „' + esc(query) + '“.</div>';
      return;
    }
    list.innerHTML = cmdItemsCache.map((it, idx) =>
      '<button type="button" class="fh-cmdk-item' + (idx === cmdActiveIndex ? ' is-active' : '') + '" role="option" aria-selected="' + String(idx === cmdActiveIndex) + '" data-cmdk-idx="' + idx + '">' +
        '<div><strong>' + esc(it.title) + '</strong><span>' + esc(it.sub || '') + '</span></div>' +
        '<em class="fh-cmdk-group">' + esc(it.group) + '</em>' +
      '</button>'
    ).join("");
  }

  function highlightCmdk(){
    document.querySelectorAll("#fh-cmdk-list .fh-cmdk-item").forEach((el, idx) => {
      el.classList.toggle("is-active", idx === cmdActiveIndex);
      el.setAttribute("aria-selected", String(idx === cmdActiveIndex));
      if(idx === cmdActiveIndex) el.scrollIntoView({ block: "nearest" });
    });
  }

  function runCmdkItem(idx){
    const item = cmdItemsCache[idx];
    if(!item) return;
    closeCmdk();
    if(typeof item.action === "function"){ item.action(); return; }
    if(item.href){
      if(item.href.startsWith("?")){
        const hashIdx = item.href.indexOf("#");
        const query = item.href.slice(0, hashIdx);
        const hash = item.href.slice(hashIdx);
        history.pushState(null, "", query + hash);
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      }else{
        location.hash = item.href;
      }
    }
  }

  function openCmdk(){
    const el = ensureCmdk();
    lastFocused = document.activeElement;
    el.hidden = false;
    cmdActiveIndex = 0;
    const input = document.getElementById("fh-cmdk-input");
    input.value = "";
    renderCmdkList("");
    setTimeout(() => input.focus(), 10);
  }
  function closeCmdk(){
    const el = document.getElementById("fh-cmdk");
    if(!el || el.hidden) return;
    el.hidden = true;
    if(lastFocused && typeof lastFocused.focus === "function") lastFocused.focus();
  }

  // Global keyboard shortcuts
  document.addEventListener("keydown", e => {
    if((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k"){
      e.preventDefault();
      const el = document.getElementById("fh-cmdk");
      if(el && !el.hidden) closeCmdk(); else openCmdk();
    }else if(e.key === "Escape"){
      closeCmdk();
      closeDrawer();
    }
  });

  // Init immediately once DOM ready
  function init(){
    applyDensity(currentDensity());
    applyTheme(currentTheme());
  }
  if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();

  window.FinanceShell = { toggleDensity, cycleTheme, currentDensity, currentTheme };
  window.FinanceDrawer = { open: openDrawer, close: closeDrawer };
  window.FinanceCmdk = { open: openCmdk, close: closeCmdk };
})();
