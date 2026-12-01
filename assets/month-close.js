/* Guided 4-Step "5-Minuten-Monatsabschluss" Workflow (#/month-close). */
(function(){
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const moneyWhole = minor => new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(Number(minor || 0) / 100);
  const signedWhole = minor => new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR", maximumFractionDigits: 0, signDisplay: "always" }).format(Number(minor || 0) / 100);
  const fmtDate = iso => {
    if(!iso) return "–";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
  };

  let state = {
    step: 1,
    status: null,
    monthCheck: null,
    review: null,
    overview: null,
    busy: false,
    call: null,
    msg: null
  };

  function closingMonth(){
    return state.monthCheck?.period?.month
      || state.review?.window?.endMonth
      || new Date().toISOString().slice(0, 7);
  }

  function monthLabel(ym){
    const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ""));
    if(!m) return String(ym || "");
    return new Intl.DateTimeFormat("de-DE", { month: "long", year: "numeric", timeZone: "UTC" })
      .format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)));
  }

  function stepStatus(){
    const sources = state.status?.sources || [];
    const activeSources = sources.filter(s => s.enabled && s.kind !== "manual");
    const sourcesOk = activeSources.length > 0 && activeSources.every(s => s.state === "SUCCESS");
    const highOpen = state.review?.counts?.suggestedHigh || 0;
    const uncat = state.review?.counts?.uncategorized ?? null;
    const bookingsDone = uncat !== null && uncat === 0;
    const mcStatus = state.monthCheck?.summary?.status;
    const checkOk = mcStatus === "ok" || mcStatus === "complete";
    const ym = closingMonth();
    const alreadyClosed = (state.review?.monthCloses || []).some(c => c.month === ym);
    return {
      1: sourcesOk,
      2: bookingsDone || (highOpen === 0 && (uncat ?? 1) <= 10),
      3: checkOk,
      4: alreadyClosed
    };
  }

  function render(){
    const root = document.getElementById("dashboard");
    if(!root) return;
    const ym = closingMonth();
    const done = stepStatus();
    const steps = [
      { n: 1, title: "Datenstand & Uploads", ok: done[1] },
      { n: 2, title: "Buchungen & KI klären", ok: done[2] },
      { n: 3, title: "Abgleich & Ausgaben", ok: done[3] },
      { n: 4, title: "Monat einfrieren", ok: done[4] }
    ];

    const stepper = '<section class="mc-stepper" aria-label="Schritte des Monatsabschlusses">' +
      steps.map(st => {
        const active = state.step === st.n;
        return '<button type="button" class="mc-step-card' + (active ? ' is-active' : '') + (st.ok ? ' is-done' : '') + '" data-mc-step="' + st.n + '">' +
          '<div class="mc-step-head"><span class="mc-step-num">' + (st.ok ? '✓' : st.n) + '</span><em>' + (st.ok ? 'Erledigt' : active ? 'Aktiv' : 'Offen') + '</em></div>' +
          '<strong>' + esc(st.title) + '</strong>' +
        '</button>';
      }).join("") +
    '</section>';

    let body = "";
    if(state.step === 1){
      const sources = (state.status?.sources || []).filter(s => s.enabled);
      const rows = sources.map(s => {
        const ok = s.state === "SUCCESS";
        const tone = ok ? "ok" : s.state === "ERROR" ? "critical" : "warning";
        return '<div class="mc-flow-row"><div><strong>' + esc(s.label || s.id) + '</strong><span>' + esc(s.message || (s.lastSuccessAt ? 'Zuletzt ' + fmtDate(s.lastSuccessAt) : 'Manuell')) + '</span></div><span class="signal-pill ' + (tone === "ok" ? "signal-entry" : tone === "critical" ? "signal-invalidation" : "signal-target") + '">' + esc(ok ? "Aktuell" : s.state) + '</span></div>';
      }).join("") || '<p class="muted">Keine Quelleninformationen geladen.</p>';
      body = '<h2>1. Datenstand &amp; Dokumente für ' + esc(monthLabel(ym)) + '</h2>' +
        '<p class="mc-flow-sub">Prüfe kurz, ob alle automatischen Bank-/Depot-Abrufe und monatlichen PDFs vorhanden sind.</p>' +
        '<div class="mc-flow-list">' + rows + '</div>' +
        '<div class="mc-flow-links">' +
          '<a class="button secondary" href="#/card-documents">Kreditkarten-PDF prüfen</a>' +
          '<a class="button secondary" href="#/sutor-riester">Sutor Riester PDF</a>' +
          '<a class="button secondary" href="#/pension-documents">DRV Renteninfo</a>' +
          '<a class="button quiet" href="#/data-status">Zum vollständigen Datenstatus</a>' +
        '</div>';
    }else if(state.step === 2){
      const counts = state.review?.counts || {};
      const high = counts.suggestedHigh || 0;
      const aiSugg = counts.aiSuggested || 0;
      const aiAuto = counts.aiAutoAppliedRecent || 0;
      const uncat = counts.uncategorized ?? 0;
      const isViewer = document.body.dataset.role === "viewer";
      body = '<h2>2. Offene Buchungen &amp; KI-Vorschläge aufräumen</h2>' +
        '<p class="mc-flow-sub">Sichere Vorschläge aus Historie, PayPal-Memos und KI direkt hier im Stapel übernehmen; unklare Buchungen in der Inbox prüfen.</p>' +
        '<div class="mc-kpi-row">' +
          '<div><span>Offene Buchungen</span><strong>' + uncat + '</strong></div>' +
          '<div><span>Sichere Vorschläge</span><strong>' + high + '</strong></div>' +
          '<div><span>KI zur Validierung</span><strong>' + aiSugg + '</strong></div>' +
          '<div><span>KI automatisch gebucht</span><strong>' + aiAuto + '</strong></div>' +
        '</div>' +
        '<div class="mc-flow-links">' +
          (high > 0 && !isViewer ? '<button type="button" class="button" id="mc-step-batch-btn">Alle ' + Math.min(high, 200) + ' sicheren Vorschläge übernehmen</button>' : '') +
          '<a class="button secondary" href="#/review">Aufgaben-Inbox öffnen (' + uncat + ')</a>' +
        '</div>';
    }else if(state.step === 3){
      const mc = state.monthCheck;
      const accounts = mc?.accounts || [];
      const diffAccounts = accounts.filter(a => a.status && a.status !== "ok");
      const topCats = (state.overview?.spending?.categories || []).slice(0, 5);
      body = '<h2>3. Kontoabgleich &amp; Ausgaben-Überblick (' + esc(monthLabel(ym)) + ')</h2>' +
        '<p class="mc-flow-sub">Saldenabgleich aus dem Monatscheck kombiniert mit den größten Ausgabenblöcken.</p>' +
        (mc
          ? '<div class="mc-flow-banner ' + (diffAccounts.length ? 'is-warn' : 'is-ok') + '">' +
              '<strong>' + (diffAccounts.length ? diffAccounts.length + ' Konten mit Hinweis/Abweichung' : 'Alle ' + accounts.length + ' geprüften Konten sind abgeglichen ✓') + '</strong>' +
              '<span>' + esc(mc.summary?.detail || mc.summary?.headline || '') + '</span>' +
            '</div>'
          : '<p class="muted">Monatscheck-Daten sind momentan nicht verfügbar.</p>') +
        (topCats.length ? '<div class="mc-flow-list">' + topCats.map(c => '<div class="mc-flow-row"><div><strong>' + esc(c.label) + '</strong></div><strong>' + moneyWhole(c.amountMinor) + '</strong></div>').join("") + '</div>' : '') +
        '<div class="mc-flow-links"><a class="button secondary" href="?reviewTab=month-check#/review">Detail-Monatscheck öffnen</a><a class="button quiet" href="#/spending">Zu Cashflow &amp; Ausgaben</a></div>';
    }else{
      const closes = state.review?.monthCloses || [];
      const existing = closes.find(c => c.month === ym);
      const ov = state.overview;
      const isViewer = document.body.dataset.role === "viewer";
      body = '<h2>4. Monatsfazit &amp; Stand einfrieren (' + esc(monthLabel(ym)) + ')</h2>' +
        '<p class="mc-flow-sub">Fasse den Monat zusammen und friere den geprüften Stand dauerhaft im Archiv ein.</p>' +
        '<div class="mc-kpi-row">' +
          '<div><span>Gesamtvermögen</span><strong>' + (ov ? moneyWhole(ov.totalMinor) : '–') + '</strong></div>' +
          '<div><span>Ausgaben Monat</span><strong>' + (ov?.spending ? moneyWhole(ov.spending.totalMinor) : '–') + '</strong></div>' +
          '<div><span>Offene Buchungen</span><strong>' + (state.review?.counts?.uncategorized ?? '–') + '</strong></div>' +
          '<div><span>Status ' + esc(ym) + '</span><strong>' + (existing ? 'Fixiert ✓' : 'Offen') + '</strong></div>' +
        '</div>' +
        (existing?.snapshot
          ? '<div class="mc-flow-banner is-ok"><strong>Bereits abgeschlossen am ' + esc(fmtDate(existing.closedAt)) + '</strong><span>Ist ' + signedWhole(existing.snapshot.actualNetMinor) + ' · Plan ' + signedWhole(existing.snapshot.expectedNetMinor) + (existing.note ? ' · ' + esc(existing.note) : '') + '</span></div>'
          : '') +
        (!isViewer
          ? '<form class="mc-close-form" id="mc-close-form">' +
              '<label>Abschlussmonat<input id="mc-close-month" type="month" value="' + esc(ym) + '" required></label>' +
              '<label>Notiz (optional)<input id="mc-close-note" type="text" maxlength="200" placeholder="z. B. Kreditkarte &amp; Sparpläne komplett" value="' + esc(existing?.note || '') + '"></label>' +
              '<label class="check-label"><input id="mc-close-payroll" type="checkbox"' + (existing?.checklist?.payrollReviewed ? ' checked' : '') + '> Gehaltsmonate geprüft</label>' +
              '<label class="check-label"><input id="mc-close-card" type="checkbox"' + (existing?.checklist?.cardReviewed ? ' checked' : '') + '> Kreditkarte geprüft / notiert</label>' +
              '<button type="submit" class="button" id="mc-close-submit">' + (existing ? 'Monatsstand aktualisieren' : 'Monat ' + esc(ym) + ' abschließen') + '</button>' +
            '</form>'
          : '');
    }

    const navBar = '<div class="mc-flow-nav">' +
      '<button type="button" class="button secondary" id="mc-prev-step"' + (state.step <= 1 ? ' disabled' : '') + '>← Zurück</button>' +
      '<span class="mc-flow-progress">Schritt ' + state.step + ' von 4</span>' +
      '<button type="button" class="button" id="mc-next-step"' + (state.step >= 4 ? ' disabled' : '') + '>Weiter →</button>' +
    '</div>';

    root.innerHTML = stepper + '<section class="mc-flow-panel">' + body + navBar + '</section>';
    root.setAttribute("aria-busy", "false");

    root.querySelectorAll("[data-mc-step]").forEach(btn => {
      btn.addEventListener("click", () => { state.step = Number(btn.dataset.mcStep); render(); });
    });
    document.getElementById("mc-prev-step")?.addEventListener("click", () => { if(state.step > 1){ state.step -= 1; render(); } });
    document.getElementById("mc-next-step")?.addEventListener("click", () => { if(state.step < 4){ state.step += 1; render(); } });

    document.getElementById("mc-step-batch-btn")?.addEventListener("click", async () => {
      const btn = document.getElementById("mc-step-batch-btn");
      if(!state.review || !state.call) return;
      const items = (state.review.uncategorized || [])
        .filter(l => l.suggestion && l.suggestion.confidence === "high")
        .slice(0, 200)
        .map(l => ({ lineId: l.id, categoryKey: l.suggestion.categoryKey, payeeName: l.suggestedPayee || undefined }));
      if(!items.length) return;
      btn.disabled = true;
      state.msg?.("Sichere Vorschläge werden in Actual übernommen …");
      try{
        const updated = await state.call("/api/dashboard/review/transactions/batch", {
          method: "PUT",
          body: JSON.stringify({ items })
        });
        state.review = updated;
        state.msg?.((updated.batchApplied ?? items.length) + " Buchungen erfolgreich übernommen.");
        render();
      }catch(err){
        btn.disabled = false;
        state.msg?.(err.message, true);
      }
    });

    document.getElementById("mc-close-form")?.addEventListener("submit", async e => {
      e.preventDefault();
      if(!state.call) return;
      const month = document.getElementById("mc-close-month")?.value || ym;
      const note = document.getElementById("mc-close-note")?.value || "";
      const payrollReviewed = Boolean(document.getElementById("mc-close-payroll")?.checked);
      const cardReviewed = Boolean(document.getElementById("mc-close-card")?.checked);
      const btn = document.getElementById("mc-close-submit");
      if(btn) btn.disabled = true;
      state.msg?.("Monatsabschluss wird gespeichert …");
      try{
        await state.call("/api/dashboard/review/close", {
          method: "PUT",
          body: JSON.stringify({ month, note, payrollReviewed, cardReviewed })
        });
        state.review = await state.call("/api/dashboard/review?months=24&refresh=1");
        state.msg?.("Monatsabschluss " + month + " wurde gespeichert.");
        render();
      }catch(err){
        if(btn) btn.disabled = false;
        state.msg?.(err.message, true);
      }
    });
  }

  async function mount({ call, msg, force = false }){
    state.call = call;
    state.msg = msg;
    const q = force ? "?refresh=1" : "";
    const [status, monthCheck, review, overview] = await Promise.all([
      call("/api/dashboard/status").catch(() => null),
      call("/api/dashboard/month-check" + q).catch(() => null),
      call("/api/dashboard/review?months=24" + (force ? "&refresh=1" : "")).catch(() => null),
      call("/api/dashboard/overview" + q).catch(() => null)
    ]);
    state.status = status;
    state.monthCheck = monthCheck;
    state.review = review;
    state.overview = overview;
    render();
  }

  window.FinanceMonthClose = { mount };
})();
