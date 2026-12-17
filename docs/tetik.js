// Acil durumda bülteni panelden oluşturma: GitHub iş akışını (workflow_dispatch) başlatır ve bitene
// kadar durumunu gösterir.
//
// Güvenlik: GitHub anahtarı (yalnızca bu depoda "Actions" yetkili, süreli fine-grained PAT) depoda
// AÇIK HALDE BULUNMAZ. data dışındaki tetik.json yalnızca şifreli halini içerir (AES-GCM, anahtar
// PBKDF2-SHA256 600.000 tur ile ofis şifresinden türetilir). Şifre bilinmeden anahtar çözülemez.
// Çözülen anahtar yalnızca bu sekmenin belleğinde durur; localStorage/sessionStorage'a yazılmaz
// (aynı github.io adresindeki başka sayfalar okuyamasın). Kurulum: node scripts/anahtar-sifrele.mjs

const TRIGGER_RUN_KEY = "bulten:tetik-run";   // yalnızca çalıştırma no'su (gizli değil)
const POLL_MS = 15e3;                          // anahtarla: saatte 5.000 istek sınırı
const POLL_ANON_MS = 75e3;                     // anahtarsız (sayfa yenilendiyse): saatte 60 istek sınırı
let ghToken = null;                            // yalnızca bellekte
let triggerCfg = null;
let pollTimer = null;
let wrongTries = 0, lockUntil = 0;

const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function loadTriggerCfg() {
  if (triggerCfg) return triggerCfg;
  const r = await fetch("tetik.json", { cache: "no-store" });
  if (!r.ok) throw new Error("kurulmamış");
  const c = await r.json();
  if (!/^[\w.-]+$/.test(c.owner || "") || !/^[\w.-]+$/.test(c.repo || "") || !/^[\w.-]+\.ya?ml$/.test(c.workflow || ""))
    throw new Error("tetik.json bozuk");
  triggerCfg = c;
  return c;
}

async function decryptToken(cfg, password) {
  if (!window.crypto?.subtle) throw new Error("Bu tarayıcı şifre çözmeyi desteklemiyor (güncel Chrome/Edge/Firefox gerekir).");
  const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: b64(cfg.salt), iterations: cfg.iter },
    raw, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(cfg.iv) }, key, b64(cfg.ct));
    return new TextDecoder().decode(plain);
  } catch {
    return null;  // GCM doğrulaması tutmadı: şifre yanlış
  }
}

function gh(path, opts = {}) {
  const c = triggerCfg;
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (ghToken) headers.Authorization = `Bearer ${ghToken}`;
  if (opts.body) headers["Content-Type"] = "application/json";
  return fetch(`https://api.github.com/repos/${c.owner}/${c.repo}${path}`,
    { ...opts, headers, cache: "no-store", referrerPolicy: "no-referrer" });
}

const runUrl = (id) => `https://github.com/${triggerCfg.owner}/${triggerCfg.repo}/actions/runs/${encodeURIComponent(id)}`;

async function activeRun() {
  const out = [];
  for (const st of ["in_progress", "queued"]) {
    const r = await gh(`/actions/workflows/${triggerCfg.workflow}/runs?status=${st}&per_page=5`);
    if (r.ok) out.push(...((await r.json()).workflow_runs || []));
  }
  return out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] || null;
}

async function dispatch() {
  const since = Date.now() - 60e3;
  // Yalnızca eksik/başarısız bölümler üretilir; iyi içerik ve düzenlemeler bozulmaz
  const send = (extra) => gh(`/actions/workflows/${triggerCfg.workflow}/dispatches`, {
    method: "POST", body: JSON.stringify({ ref: "main", inputs: { fill_missing: "true" }, ...extra }),
  });
  let r = await send({ return_run_details: true });
  if (r.status === 422) r = await send({});  // alanı tanımayan API sürümü
  if (r.status === 401 || r.status === 403) throw new Error("GitHub anahtarı geçersiz ya da süresi dolmuş. Yöneticiye bildirin.");
  if (!r.ok) throw new Error(`GitHub isteği reddetti (${r.status}).`);
  if (r.status === 200) {
    const j = await r.json().catch(() => ({}));
    if (j.workflow_run_id) return j.workflow_run_id;
  }
  // Çalıştırma no'su dönmediyse: birkaç saniye içinde listede görünür
  for (let i = 0; i < 12; i++) {
    await new Promise((ok) => setTimeout(ok, 5e3));
    const lr = await gh(`/actions/workflows/${triggerCfg.workflow}/runs?event=workflow_dispatch&per_page=5`);
    if (!lr.ok) continue;
    const run = ((await lr.json()).workflow_runs || []).find((x) => Date.parse(x.created_at) >= since);
    if (run) return run.id;
  }
  throw new Error("Çalıştırma başlatıldı ama GitHub'da henüz görünmüyor. Birkaç dakika sonra sayfayı yenileyin.");
}

function triggerBar(text, kind = "busy", extra = []) {
  let bar = $("#triggerBar");
  if (!bar) {
    bar = h("div", { id: "triggerBar", class: "new-bar trigger", role: "status", "aria-live": "polite" });
    document.body.prepend(bar);
  }
  bar.className = `new-bar trigger ${kind}`;
  // replaceChildren null'ı "null" yazısına, diziyi "[object …]" yazısına çevirir: önce düzleştirilip ayıklanır
  bar.replaceChildren(...[kind === "busy" ? h("span", { class: "spin", "aria-hidden": "true" }) : null, h("span", {}, text), extra]
    .flat(Infinity).filter(Boolean));
}

function closeTriggerBar() {
  $("#triggerBar")?.remove();
}

const elapsed = (iso) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60e3));

async function pollRun(id) {
  clearTimeout(pollTimer);
  let next = ghToken ? POLL_MS : POLL_ANON_MS;
  try {
    const r = await gh(`/actions/runs/${encodeURIComponent(id)}`);
    if (r.status === 404) { localStorage.removeItem(TRIGGER_RUN_KEY); closeTriggerBar(); return; }
    if (r.status === 403 || r.status === 429) { next = 5 * 60e3; throw new Error("istek sınırı"); }
    if (!r.ok) throw new Error(String(r.status));
    const run = await r.json();
    const link = h("a", { class: "btn small", href: runUrl(id), target: "_blank", rel: "noopener" }, "Ayrıntılar");
    if (run.status !== "completed") {
      let step = run.status === "queued" ? "Sırada bekliyor" : "Bülten hazırlanıyor";
      const jr = await gh(`/actions/runs/${encodeURIComponent(id)}/jobs`);
      if (jr.ok) {
        const jobs = (await jr.json()).jobs || [];
        const st = (n) => jobs.find((j) => j.name === n)?.status;
        if (st("build") === "completed") step = st("deploy") === "completed" ? "Yayın denetleniyor" : "Siteye yükleniyor";
      }
      triggerBar(`${step}… (${elapsed(run.created_at)} dk; genelde 10-25 dk sürer, bu sayfayı açık bırakabilirsiniz)`, "busy", link);
    } else {
      localStorage.removeItem(TRIGGER_RUN_KEY);
      if (run.conclusion === "success") {
        triggerBar("Tamam: bülten oluşturuldu ve yayınlandı.", "done",
          h("button", { class: "btn primary small", type: "button", onclick: () => { flushSave(); location.reload(); } }, "Sayfayı yenile"));
      } else {
        triggerBar(run.conclusion === "cancelled" ? "Çalıştırma iptal edildi." :
          "Oluşturma tamamlanamadı ya da denetim eksik buldu. Sayfayı yenileyip kontrol listesine bakın; sürerse yöneticiye bildirin.",
          "fail", [link, h("button", { class: "btn small", type: "button", onclick: closeTriggerBar }, "Kapat")]);
      }
      return;
    }
  } catch (e) {
    console.error(e);
  }
  pollTimer = setTimeout(() => pollRun(id), next);
}

function track(id) {
  try { localStorage.setItem(TRIGGER_RUN_KEY, JSON.stringify({ id, at: Date.now() })); } catch {}
  triggerBar("Çalıştırma başlatıldı…");
  pollRun(id);
}

async function startTrigger(password, msg, btn) {
  if (Date.now() < lockUntil) { msg.textContent = "Çok fazla yanlış deneme. Biraz bekleyin."; return; }
  btn.disabled = true;
  msg.textContent = "Kontrol ediliyor…";
  try {
    const cfg = await loadTriggerCfg();
    if (!ghToken) {
      const t = await decryptToken(cfg, password);
      if (!t) {
        wrongTries++;
        if (wrongTries >= 3) { lockUntil = Date.now() + 30e3 * wrongTries; }
        msg.textContent = "Şifre yanlış.";
        return;
      }
      ghToken = t;
    }
    msg.textContent = "Süren çalıştırma kontrol ediliyor…";
    const running = await activeRun();
    $("#dialog").close();
    if (running) {
      toast("Zaten süren bir çalıştırma var; onu takip ediyorum.");
      track(running.id);
      return;
    }
    triggerBar("GitHub'da başlatılıyor…");
    track(await dispatch());
  } catch (e) {
    console.error(e);
    if ($("#dialog").open) msg.textContent = e.message === "kurulmamış"
      ? "Bu özellik henüz kurulmadı (tetik.json yok). Yöneticiye bildirin." : e.message;
    else triggerBar(e.message, "fail", h("button", { class: "btn small", type: "button", onclick: closeTriggerBar }, "Kapat"));
  } finally {
    btn.disabled = false;
  }
}

function openTrigger() {
  const d = $("#dialog");
  const msg = h("p", { class: "dlg-msg", role: "alert" });
  const pw = h("input", { type: "password", class: "field", autocomplete: "current-password",
    placeholder: "Ofis şifresi", "aria-label": "Ofis şifresi" });
  const go = h("button", { class: "btn primary", type: "submit" }, "Başlat");
  const form = h("form", { onsubmit: (e) => { e.preventDefault(); startTrigger(pw.value, msg, go); } },
    h("p", {}, "Bülten otomatik hazırlanamadıysa ya da eksik kaldıysa buradan yeniden denenir. Yalnızca eksik bölümler üretilir; yaptığınız düzenlemeler silinmez. Genelde 10-25 dakika sürer; bittiğinde bu sayfa haber verir."),
    ghToken ? null : h("label", {}, h("span", { class: "lbl-text" }, "Ofis şifresi"), pw),
    msg,
    h("div", { class: "dlg-actions" },
      h("button", { class: "btn", type: "button", onclick: () => d.close() }, "Vazgeç"), go));
  $("#dialogBody").replaceChildren(h("div", { class: "dlg" }, h("h2", {}, "Bülteni şimdi oluştur"), form));
  d.showModal();
  if (!ghToken) pw.focus();
}

function resumeTrigger() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(TRIGGER_RUN_KEY) || "null"); } catch {}
  if (!saved?.id || Date.now() - saved.at > 3 * 3600e3) { try { localStorage.removeItem(TRIGGER_RUN_KEY); } catch {} return; }
  loadTriggerCfg().then(() => { triggerBar("Çalıştırma durumu alınıyor…"); pollRun(saved.id); }).catch(() => {});
}
