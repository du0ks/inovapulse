// Bülten paneli: docs/data/*.json dosyalarını okur; düzenleme, kopyalama ve yazdırmayı sağlar.
// Düzenlemeler yalnızca bu tarayıcıda (localStorage) saklanır.

const $ = (s, el = document) => el.querySelector(s);
const app = $("#app");
let doc = null;        // ekranda gösterilen (düzenlenmiş) bülten
let storeKey = null;
let base = null;       // düzenlemelerin üzerine yapıldığı sunucu verisi
let history = [];
let isLatest = true;
let latestKnown = null;  // sayfa açıldığında index.json'daki en yeni tarih
let fallbackNote = null; // en yeni bülten açılamadıysa üstte kalıcı uyarı
window.__panel = true;   // index.html: betik hiç çalışmadıysa (eski tarayıcı) uyarı gösterir

const clone = (x) => JSON.parse(JSON.stringify(x));

// Eski Firefox (ESR 128 dahil) plaintext-only desteklemez; geçersiz değer düzenlemeyi kapatır
const EDIT_MODE = (() => {
  const d = document.createElement("div");
  try { d.contentEditable = "plaintext-only"; } catch { return "true"; }
  return d.contentEditable === "plaintext-only" ? "plaintext-only" : "true";
})();
if (EDIT_MODE === "true") {
  // Biçimli yapıştırma yerine düz metin
  document.addEventListener("paste", (e) => {
    if (!e.target.closest?.("[contenteditable]")) return;
    e.preventDefault();
    document.execCommand("insertText", false, (e.clipboardData || window.clipboardData).getData("text"));
  });
}

// ---- ikonlar (Lucide çizgi ikonlarından) ---------------------------------

const ICONS = {
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  printer: '<path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  up: '<path d="m18 15-6-6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  ext: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
};

function icon(name) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", "2");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = ICONS[name];
  return s;
}

// ---- yardımcılar ----------------------------------------------------------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function safeUrl(u) {
  try {
    const url = new URL(u);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch { return null; }
}

function link(u, text) {
  const s = safeUrl(u);
  return s ? h("a", { href: s, target: "_blank", rel: "noopener noreferrer" }, text || host(s)) : (text || "");
}

function host(u) {
  try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; }
}

function sourceName(x) {
  const s = x.source || "";
  return s && s !== "Google News" ? s : host(x.url);
}

// Panelde kullanılmayan büyük alanlar tarayıcıya kaydedilmez (sunucudaki taslaktan yeniden gelir)
const NOT_SAVED = ["candidates", "calendar_raw"];
const slim = (d) => {
  if (!d || typeof d !== "object") return d;
  const o = { ...d };
  NOT_SAVED.forEach((k) => delete o[k]);
  return o;
};

// Yalnızca en yeni birkaç bültenin düzenlemeleri tutulur; depo dolup kayıtlar sessizce kaybolmasın
function pruneSaved(keep = 3) {
  try {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("bulten3:") && k !== storeKey).sort().reverse();
    keys.slice(Math.max(0, keep - 1)).forEach((k) => localStorage.removeItem(k));
  } catch {}
}

let saveTimer, pending = false, saveWait;
// Her tuşta 1 MB'lık yazma olmasın: kayıt kısa bir beklemeyle toplu yapılır
function save() {
  pending = true;
  clearTimeout(saveWait);
  saveWait = setTimeout(flushSave, 300);
}

function flushSave() {
  clearTimeout(saveWait);
  if (!pending || !storeKey || !doc) return;
  pending = false;
  const data = JSON.stringify({ base: slim(base), doc: slim(doc) });
  try { localStorage.setItem(storeKey, data); pruneSaved(); }
  catch {
    pruneSaved(1); // eski haftaları silip bir kez daha dene
    try { localStorage.setItem(storeKey, data); }
    catch { toast("Değişiklik kaydedilemedi: tarayıcı deposu dolu (büyük görselleri kaldırmayı deneyin)."); return; }
  }
  const el = $(".saved");
  if (el) {
    el.textContent = "Kaydedildi";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { el.textContent = "Değişiklikleriniz bu tarayıcıda otomatik kaydedilir."; }, 1500);
  }
}

// Düzenlenebilir metin: obj[key] değerini günceller
function editable(tag, obj, key, attrs = {}) {
  const el = h(tag, { ...attrs, contenteditable: EDIT_MODE, spellcheck: "true" }, obj?.[key] ?? "");
  el.addEventListener("input", () => { obj[key] = el.innerText.trim(); save(); });
  return el;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 2200);
}

async function copy(text, what = "Metin") {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h("textarea", {}, text);
    document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove();
  }
  toast(`${what} panoya kopyalandı. Canva'ya yapıştırabilirsiniz.`);
}

const num = (n, d = 0) => n == null || n === "" ? "" :
  Number(n).toLocaleString("tr-TR", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (n) => n == null ? "" : `${n > 0 ? "+" : n < 0 ? "−" : ""}%${num(Math.abs(n), Math.abs(n) % 1 ? 1 : 0)}`;
const dir = (n) => n > 0 ? "up" : n < 0 ? "down" : "";

const DAYS = ["Pazar", "Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi"];
const MONTHS = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"];
const NO_RELEASE = "Önemli bir veri açıklaması beklenmiyor.";

// Gelecek hafta her zaman pazartesi-cumartesi: eksik gün boş satır olarak eklenir, böylece yazılabilir
function normalizeWeek(d) {
  const mon = new Date(d.date + "T12:00:00");
  mon.setDate(mon.getDate() + ((8 - mon.getDay()) % 7 || 7));
  const old = d.next_week?.days || [];
  const days = [...Array(6)].map((_, i) => {
    const x = new Date(mon); x.setDate(mon.getDate() + i);
    const iso = `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
    return old.find((y) => y.date === iso) || { date: iso, text: "", weekday: DAYS[x.getDay()],
      date_tr: `${x.getDate()} ${MONTHS[x.getMonth()]} ${x.getFullYear()}` };
  });
  d.next_week = { ...(d.next_week || {}), days };
}

// Türkiye saatine göre içinde bulunulan haftanın cuması (cuma 00:00'dan itibaren o gün; perşembe ise geçen cuma)
function thisFriday() {
  const t = new Date(Date.now() + 3 * 3600e3); // TSİ = UTC+3 (yaz saati yok)
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 2) % 7));
  return t.toISOString().slice(0, 10);
}

// Son bülten, içinde bulunulan haftanın cumasından eskiyse bu haftanınki üretilememiştir
function isStale() {
  return !!(isLatest && doc?.date && doc.date < thisFriday());
}

function shortDate(iso) {
  if (!iso) return "";
  const d = new Date(String(iso).slice(0, 10) + "T12:00:00");
  return isNaN(d) ? "" : `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}
// YYYY-AA-GG gün olarak (saat dilimi kaydırmasın)
function dayDate(iso, withYear = true) {
  const d = new Date(String(iso || "").slice(0, 10) + "T12:00:00");
  return isNaN(d) ? "" : `${d.getDate()} ${MONTHS[d.getMonth()]}${withYear ? ` ${d.getFullYear()}` : ""}`;
}
function longDate(iso) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return "";
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${DAYS[d.getDay()]}, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function section(no, title, copyFn, ...body) {
  return h("section", { class: "sec" },
    h("div", { class: "sec-head" },
      h("span", { class: "no" }, String(no).padStart(2, "0")),
      h("h2", {}, title),
      copyFn && h("button", { class: "btn ghost small", type: "button", title: "Bu bölümü kopyala",
        onclick: () => copy(copyFn(), "Bölüm") }, icon("copy"), "Kopyala")),
    ...body);
}

// ---- kopyalanacak metinler ------------------------------------------------

const T = {
  wci: () => {
    const w = doc.wci || {};
    return ["Drewry Dünya Konteyner Endeksi (WCI) (US$/40ft)", "",
      ...(w.paragraphs || []).flatMap((p) => [p, ""]), "Kaynak: www.drewry.co.uk"].join("\n");
  },
  trade: () => {
    const t = doc.trade_data || {};
    return [...tradeCards().map((k) => `${k.label}: ${k.value}`), "", t.summary || ""].join("\n").trim();
  },
  charts: () => (doc.charts?.items || []).map((c) =>
    [c.title, c.summary, "Kaynak: www.visualcapitalist.com"].join("\n")).join("\n\n"),
  event: () => {
    const e = doc.event?.selected;
    if (!e) return "";
    return ["Haftanın Ücretsiz Etkinlik Duyurusu", e.title, e.description, "",
      `Eğitim Tarihi: ${e.date || ""}${e.time ? `, Saat: ${e.time}` : ""}`, "",
      `Eğitim Yeri: ${[e.location, e.fee].filter(Boolean).join(", ")}`, "",
      `Kayıt için: ${e.register_url || ""}`].join("\n");
  },
  podcast: () => ["İhracat Muhabbetleri Podcast", podcast()?.text || ""].join("\n").trim(),
  news: (key, heading) => [heading, ...(doc[key]?.items || []).map((x) => x.summary)].join("\n\n"),
  week: () => {
    const nw = doc.next_week || {};
    return ["Gelecek Haftanın Bilgilendirmesi",
      ...(nw.days || []).map((d) => `${d.date_tr || d.date} ${d.weekday || ""}: ${d.text || NO_RELEASE}`)].join("\n");
  },
  all: () => [
    `Haftalık Dış Ticaret Bülteni · ${doc.date_tr} · Sayı: ${doc.issue}`, "",
    T.wci(), "", T.trade(), "", T.charts(), "", T.event(), "", T.podcast(), "",
    "Türkiye ve yurt dışında bu hafta hangi gelişmeler oldu? Birlikte bir göz atalım.", "",
    T.news("tr_news", "1- Türkiye'deki Gelişmeler;"), "",
    T.news("intl_news", "2- Yurt Dışındaki Gelişmeler;"), "", T.week(),
  ].join("\n"),
};

// ---- kontrol listesi -------------------------------------------------------

function checklist() {
  const t = doc.trade_data || {};
  const e = doc.event?.selected;
  const items = [];
  const month = t.month || "Son ay";
  const official = t.official_url || "https://ticaret.gov.tr/istatistikler/dis-ticaret-istatistikleri";
  if (t.exports_billion_usd == null || t.imports_billion_usd == null) {
    const miss = [t.exports_billion_usd == null && "ihracat", t.imports_billion_usd == null && "ithalat"].filter(Boolean).join(" ve ");
    items.push({ id: "trade", text: `${month} ${miss} rakamı bulunamadı. Resmî kaynaktan bakıp kutuya yazın.`, url: official, cta: "Ticaret Bakanlığı" });
  }
  if (!e) items.push({ id: "event", text: "Bu hafta ileri tarihli, online ve ücretsiz bir etkinlik bulunamadı. Etkinlik bölümüne elle yazın." });
  else if (!e.time) items.push({ id: "eventdate", text: "Etkinliğin saatini kayıt sayfasından ekleyin.", url: e.register_url || e.source_url, cta: "Etkinlik sayfası" });
  items.push({ id: "podcast", text: "Bu haftanın podcast görselini ve açıklamasını Podcast bölümünde güncelleyin (değiştirmezseniz son girilenler kullanılır)." });
  if (doc.next_week?.days?.some((d) => d.unavailable)) items.push({ id: "calendar", text: "Takvim verisi alınamayan gün var; Bigpara'dan bakıp ilgili satıra yazın.", url: "https://bigpara.hurriyet.com.tr/haberler/gunluk-piyasa-takvimi/gelecek-hafta/", cta: "Bigpara" });
  for (const [k, text] of Object.entries(doc.notices || {})) items.push({ id: `n:${k}`, text });
  for (const w of doc.warnings || []) {
    if (/korundu/.test(w)) items.push({ id: `w:${w}`, text: w.replace("bu çalıştırmada üretilemedi; önceki sürüm korundu.", "bu sabah güncellenemedi; bir önceki taslağın metni gösteriliyor.") });
  }
  items.push({ id: "figures", text: "Rakamları bir kez gözden geçirin (WCI ve dış ticaret verileri).", url: doc.wci?.source_url, cta: "Drewry" });
  return items;
}

function noticeBox() {
  doc.checks = doc.checks || {};
  const items = checklist();
  const left = items.filter((x) => !doc.checks[x.id]).length;
  if (isStale()) return h("div", { class: "notice stale", role: "alert" },
    h("h2", {}, `Bu haftanın bülteni henüz yayımlanmadı. Gösterilen: ${doc.date_tr}`),
    h("p", {}, `${dayDate(thisFriday())} tarihli bülten hazır değil. Bu sayıyı müşterilere göndermeyin. `,
      "Yeni bülten hazır olduğunda bu sayfa sizi uyarır; birkaç dakika sonra yeniden bakabilirsiniz."));
  if (!left) return h("div", { class: "notice ok" }, icon("check"), "Kontroller tamam. Bülten yayına hazır.");
  return h("div", { class: "notice" },
    h("h2", {}, `Yayından önce kontrol edin (${left})`),
    h("ul", {}, items.map((x) => h("li", { class: doc.checks[x.id] ? "done" : "" },
      h("input", { type: "checkbox", checked: !!doc.checks[x.id], "aria-label": "Tamamlandı",
        onchange: (ev) => { doc.checks[x.id] = ev.target.checked; save(); render(); } }),
      h("span", {}, x.text, x.url ? [" ", link(x.url, `${x.cta} ↗`)] : null)))));
}

// ---- bölümler -------------------------------------------------------------

function wciSection() {
  const w = doc.wci;
  if (!w) return section(1, "Drewry Dünya Konteyner Endeksi", null, h("p", { class: "empty" }, "Bu hafta WCI verisi alınamadı."));
  const view = w.chart_embed_url ? w.chart_embed_url.replace(/\?embed$/, "") : w.source_url;
  return section(1, "Drewry Dünya Konteyner Endeksi", T.wci,
    w.composite_usd_40ft ? h("div", { class: "figure-line" },
      h("span", { class: "big" }, `${num(w.composite_usd_40ft)} $`),
      h("span", { class: "meta" }, "40 ft konteyner başına"),
      w.change_pct != null ? h("span", { class: `chg ${dir(w.change_pct)}` }, `${pct(w.change_pct)} haftalık`) : null) : null,
    (w.paragraphs?.length ? w.paragraphs : []).map((_, i) => editable("p", w.paragraphs, i)),
    w.routes?.length ? h("table", { class: "routes" }, h("tbody", {}, w.routes.map((r) =>
      h("tr", {}, h("td", {}, r.route), h("td", {}, `${num(r.usd_40ft)} $`),
        h("td", { class: dir(r.change_pct) }, pct(r.change_pct)))))) : null,
    history.length > 2 ? spark(history) : null,
    h("div", { class: "img-tools" },
      w.chart_image ? [h("img", { class: "mini", src: w.chart_image, alt: "" }), "PDF'te yüklediğiniz grafik kullanılacak. ",
        h("button", { class: "btn small", type: "button", onclick: () => { delete w.chart_image; save(); render(); } }, "Otomatik grafiğe dön")]
        : ["PDF'teki grafik son 12 ayın verisinden otomatik çizilir. ",
          uploadButton("Drewry grafiği yükle", (img) => { w.chart_image = img; save(); render(); })]),
    h("div", { class: "meta" },
      `${w.assessment_date ? dayDate(w.assessment_date, false) + " değerlendirmesi · " : ""}`,
      link(view, "Drewry grafiğini aç ↗")));
}

function spark(hist) {
  const W = 600, H = 56, vals = hist.map((x) => x.composite);
  const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
  const pts = hist.map((x, i) => `${(i * W) / (hist.length - 1)},${H - 4 - ((x.composite - min) / span) * (H - 8)}`).join(" ");
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", `0 0 ${W} ${H}`);
  s.setAttribute("preserveAspectRatio", "none");
  s.setAttribute("class", "spark");
  s.setAttribute("role", "img");
  s.setAttribute("aria-label", "WCI'nin son haftalardaki seyri");
  s.innerHTML = `<polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
  return s;
}

// Kutular veriden hesaplanır; yalnızca kullanıcı bir kutuyu düzenlerse doc.trade_cards olarak saklanır.
// Saklanmış kutuda boş kalan değer, sonradan gelen veriyle dolar.
function tradeCards() {
  const t = doc.trade_data || {};
  const fmt = (v) => v != null ? `${Number(v).toFixed(3)} Milyar $` : "";
  const auto = [
    { label: doc.annual_exports_card?.label || "Yıllık İhracat", value: doc.annual_exports_card?.value || "" },
    { label: `${t.month || ""} Ayı Türkiye İhracatı`.trim(), value: fmt(t.exports_billion_usd) },
    { label: `${t.month || ""} Ayı Türkiye İthalatı`.trim(), value: fmt(t.imports_billion_usd) },
  ];
  if (!Array.isArray(doc.trade_cards)) return auto;
  doc.trade_cards.forEach((c, i) => { if (c && !c.value && auto[i]?.value) c.value = auto[i].value; });
  return doc.trade_cards;
}

function tradeSection() {
  const t = doc.trade_data || {};
  const cards = tradeCards();
  // Sosyal medya bağlantılarını ve aynı kaynağın tekrarlarını gösterme
  const seen = new Set();
  const srcs = (t.sources || []).filter((s) => {
    const k = s.source || host(s.url);
    if (/instagram|facebook|twitter|x\.com|linkedin|youtube/i.test(host(s.url)) || seen.has(k)) return false;
    seen.add(k); return true;
  }).slice(0, 3);
  return section(2, "Türkiye İthalat ve İhracat Verileri", T.trade,
    h("div", { class: "figures", oninput: () => { if (!doc.trade_cards) doc.trade_cards = cards; } }, cards.map((k) => h("div", {},
      editable("div", k, "label", { class: "lbl" }),
      editable("div", k, "value", { class: `val ${k.value ? "" : "missing"}`, "data-ph": "Rakamı yazın" })))),
    t.summary != null ? editable("p", t, "summary") : null,
    h("div", { class: "meta" }, "Kaynak: ",
      link(t.official_url || "https://ticaret.gov.tr/istatistikler/dis-ticaret-istatistikleri", "Ticaret Bakanlığı ↗"),
      srcs.map((s) => [" · ", link(s.url, s.source || host(s.url))])));
}

function chartsSection(no) {
  const c = doc.charts;
  if (!c?.items?.length) return section(no, "Grafik Haberleri", null,
    h("p", { class: "empty" }, "Bu hafta grafik haberi hazırlanamadı. ",
      link("https://www.visualcapitalist.com/", "Visual Capitalist'i açın ↗")));
  c.reserve = c.reserve || [];
  const swap = (i, j) => {
    const [r] = c.reserve.splice(j, 1);
    const [x] = c.items.splice(i, 1, { ...r, summary: r.summary || "" });
    c.reserve.unshift(x); save(); render();
  };
  return section(no, "Grafik Haberleri", T.charts,
    h("div", { class: "charts" }, c.items.map((x, i) => h("figure", { class: "chart" },
      x.image ? h("div", { class: "thumb" }, h("img", { src: x.image.startsWith("data:") ? x.image : safeUrl(x.image),
        alt: x.original_title || x.title, referrerpolicy: "no-referrer" })) : null,
      h("figcaption", {},
        editable("div", x, "title", { class: "t" }),
        editable("p", x, "summary", { class: "s", "data-ph": "Grafiği anlatan kısa paragraf" }),
        h("div", { class: "src" }, link(x.url, "visualcapitalist.com"), " · ",
          uploadButton("Görseli değiştir", (img) => { x.image = img; save(); render(); })),
        c.reserve.length ? h("details", { class: "more inline" },
          h("summary", {}, icon("chevron"), "Bu grafiği değiştir"),
          h("ul", {}, c.reserve.map((r, j) => h("li", {},
            h("div", {}, h("div", {}, r.title), h("div", { class: "src" }, link(r.url, "Grafiği aç ↗"))),
            h("button", { class: "btn small", type: "button", onclick: () => swap(i, j) }, "Seç"))))) : null)))));
}

function eventSection(no) {
  doc.event = doc.event || { selected: null, alternatives: [] };
  const ev = doc.event;
  const e = ev.selected;
  const fact = (label, key, ph) => [h("dt", {}, label), h("dd", {}, editable("span", e, key, { "data-ph": ph }))];
  const alts = ev.alternatives || [];
  const pickFrom = alts.length ? h("details", { class: "more", open: !e },
    h("summary", {}, icon("chevron"), `Başka bir etkinlik seç (${alts.length})`),
    h("ul", {}, alts.map((a, i) => h("li", {},
      h("div", {}, h("div", {}, a.title), h("div", { class: "src" },
        [a.organizer, a.date, a.time].filter(Boolean).join(" · "), " · ", link(a.source_url, "Sayfayı aç ↗"))),
      h("button", { class: "btn small", type: "button", onclick: () => {
        ev.alternatives.splice(i, 1, ...(e ? [e] : []));
        ev.selected = a; save(); render();
      } }, "Seç"))))) : null;

  const lookup = [["Ticaret Bakanlığı duyuruları", "https://ticaret.gov.tr/duyurular"],
    ["İTO etkinlikleri", "https://www.ito.org.tr/tr/etkinlikler"]];
  return section(no, "Haftanın Ücretsiz Etkinlik Duyurusu", e ? T.event : null,
    e ? h("div", {},
      editable("div", e, "title", { class: "event-title", "data-ph": "Etkinlik adı" }),
      editable("p", e, "description", { "data-ph": "Kısa açıklama" }),
      h("dl", { class: "facts" },
        fact("Tarih", "date", "GG.AA.YYYY"), fact("Saat", "time", "SS:SS-SS:SS"),
        fact("Yer", "location", "Online"), fact("Ücret", "fee", "Ücretsiz"),
        fact("Kayıt", "register_url", "Kayıt bağlantısı")),
      e.source_url ? h("div", { class: "meta" }, "Kaynak: ", link(e.source_url, `${e.source || host(e.source_url)} ↗`)) : null)
      : h("div", { class: "empty" },
        "Bu hafta ileri tarihli, online ve ücretsiz bir etkinlik bulunamadı. ",
        h("button", { class: "btn small", type: "button", onclick: () => {
          ev.selected = { title: "", description: "", date: "", time: "", location: "Online", fee: "Ücretsiz", register_url: "" };
          save(); render();
        } }, icon("plus"), "Elle yazın"),
        h("div", { class: "src", style: "margin-top:8px" }, "Bakılabilecek yerler: ",
          lookup.map(([t, u], i) => [i ? " · " : "", link(u, `${t} ↗`)]))),
    pickFrom);
}

function savePodcast(patch) {
  const pod = { ...(podcast() || {}), ...patch, updated: new Date().toISOString() };
  try { localStorage.setItem(PODCAST_KEY, JSON.stringify(pod)); return true; }
  catch { toast("Podcast kaydedilemedi: tarayıcı deposu dolu."); return false; }
}

function podcastSection(no) {
  const pod = podcast() || {};
  const text = h("p", { class: "pod-text", contenteditable: EDIT_MODE, spellcheck: "true",
    "data-ph": "Bu haftaki bölümün açıklaması (konuk, konu, nereden dinlenir)" }, pod.text || "");
  text.addEventListener("input", () => { savePodcast({ text: text.innerText.trim() }); save(); });
  return section(no, "İhracat Muhabbetleri Podcast", T.podcast,
    h("div", { class: "pod" },
      pod.image ? h("img", { class: "pod-img", src: pod.image, alt: "Podcast görseli" }) : h("div", { class: "empty" }, "Henüz podcast görseli yüklenmedi."),
      h("div", { class: "pod-body" },
        text,
        h("p", { class: "meta" }, pod.updated
          ? `Son değişiklik: ${longDate(pod.updated)}. Görsel ve açıklama siz değiştirene kadar her hafta kullanılır; her yeni bölümde ikisini de güncelleyin.`
          : "Görsel ve açıklama bu tarayıcıda saklanır ve siz değiştirene kadar her hafta kullanılır."),
        uploadButton(pod.image ? "Yeni bölüm görseli yükle" : "Görsel yükle", (img) => {
          if (!savePodcast({ image: img })) return;
          render(); toast("Podcast görseli kaydedildi.");
        }))));
}

// Açılır listeler (ör. önerilen haberler) sayfa yeniden çizilince kapanmasın
const openLists = new Set();
function keepOpen(id, el) {
  if (openLists.has(id)) el.open = true;
  el.addEventListener("toggle", () => { el.open ? openLists.add(id) : openLists.delete(id); });
  return el;
}

function newsSection(no, key, title, heading) {
  const sec = doc[key];
  if (!sec) return section(no, title, null, h("p", { class: "empty" }, "Bu bölüm bu hafta hazırlanamadı."));
  sec.reserve = sec.reserve || [];
  const move = (i, d) => { const [x] = sec.items.splice(i, 1); sec.items.splice(i + d, 0, x); save(); render(); };
  const remove = (i) => { const [x] = sec.items.splice(i, 1); sec.reserve.unshift(x); save(); render(); toast("Haber çıkarıldı. Önerilen haberler listesinden geri ekleyebilirsiniz."); };
  const add = (i) => { const [x] = sec.reserve.splice(i, 1); sec.items.push(x); save(); render(); };

  return section(no, title, () => T.news(key, heading),
    h("ol", { class: "news" }, sec.items.map((x, i) => h("li", {},
      editable("div", x, "title", { class: "t" }),
      editable("div", x, "summary", { class: "s" }),
      h("div", { class: "src" }, link(x.url, sourceName(x)), x.published ? ` · ${shortDate(x.published)}` : ""),
      h("div", { class: "tools" },
        h("button", { class: "tool", type: "button", title: "Yukarı taşı", disabled: i === 0, onclick: () => move(i, -1) }, icon("up")),
        h("button", { class: "tool", type: "button", title: "Aşağı taşı", disabled: i === sec.items.length - 1, onclick: () => move(i, 1) }, icon("down")),
        h("button", { class: "tool rm", type: "button", title: "Bültenden çıkar", onclick: () => remove(i) }, icon("x")))))),
    sec.reserve.length ? keepOpen(`more:${key}`, h("details", { class: "more" },
      h("summary", {}, icon("chevron"), `Önerilen diğer haberler (${sec.reserve.length})`),
      h("ul", {}, sec.reserve.map((x, i) => h("li", {},
        h("div", {}, h("div", {}, x.title), h("div", { class: "src" }, link(x.url, sourceName(x)), x.published ? ` · ${shortDate(x.published)}` : "")),
        h("button", { class: "btn small", type: "button", onclick: () => add(i) }, icon("plus"), "Ekle")))))) : null);
}

function weekSection() {
  normalizeWeek(doc);
  const nw = doc.next_week;
  const bigpara = "https://bigpara.hurriyet.com.tr/haberler/gunluk-piyasa-takvimi/gelecek-hafta/";
  return section(8, "Gelecek Haftanın Bilgilendirmesi", T.week,
    h("table", { class: "week" }, h("tbody", {}, (nw.days || []).map((d) => h("tr", { class: d.holiday ? "holiday" : null },
      h("td", {}, h("span", { class: "d" }, d.date_tr || d.date), h("span", { class: "w" }, d.weekday || "")),
      h("td", {}, editable("div", d, "text", { "data-ph": NO_RELEASE })))))),
    h("div", { class: "meta", style: "margin-top:10px" }, "Kaynak: ", link(bigpara, "Bigpara ekonomik takvim ↗")));
}

// ---- çizim ----------------------------------------------------------------

function render() {
  const scrollY = window.scrollY;
  const issueNo = String(doc.issue || "").split("/").pop().trim();
  app.replaceChildren(...[
    h("div", { class: "intro" },
      h("h1", {}, doc.date_tr, " ", h("span", { class: "issue-no" }, "· Sayı ",
        (() => {
          const el = h("span", { contenteditable: EDIT_MODE, class: "issue-edit", title: "Sayı numarasını düzeltmek için tıklayın" }, issueNo);
          el.addEventListener("input", () => {
            const n = el.innerText.replace(/\D/g, "");
            if (n) { doc.issue = `${String(doc.issue || doc.date).slice(0, 4)} / ${n}`; save(); }
          });
          return el;
        })())),
      h("p", {}, isLatest
        ? `Taslak ${longDate(doc.generated_at)} itibarıyla hazırlandı. Metinlere tıklayarak düzenleyebilirsiniz.`
        : "Geçmiş bir bülteni görüntülüyorsunuz.")),
    fallbackNote ? h("div", { class: "notice stale", role: "alert" }, h("h2", {}, "En yeni bülten açılamadı"), h("p", {}, fallbackNote)) : null,
    isLatest ? noticeBox() : null,
    h("article", { class: "paper" },
      wciSection(),
      tradeSection(),
      chartsSection(3),
      eventSection(4),
      podcastSection(5),
      newsSection(6, "tr_news", "Türkiye'deki Gelişmeler", "1- Türkiye'deki Gelişmeler;"),
      newsSection(7, "intl_news", "Yurt Dışındaki Gelişmeler", "2- Yurt Dışındaki Gelişmeler;"),
      weekSection()),
    h("p", { class: "foot" }, h("span", { class: "saved" }, "Değişiklikleriniz bu tarayıcıda otomatik kaydedilir.")),
  ].filter(Boolean));
  window.scrollTo(0, scrollY);
}

// ---- pencereler -----------------------------------------------------------

function dialog(title, body, actions) {
  const d = $("#dialog");
  $("#dialogBody").replaceChildren(h("div", { class: "dlg" }, h("h2", {}, title), body,
    h("div", { class: "dlg-actions" }, actions || h("button", { class: "btn", type: "button", onclick: () => d.close() }, "Kapat"))));
  d.showModal();
}

function actionsUrl() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  const repo = location.pathname.split("/").filter(Boolean)[0];
  return m && repo ? `https://github.com/${m[1]}/${repo}/actions/workflows/bulletin.yml` : null;
}

const ACTIONS = {
  help: () => dialog("Nasıl kullanılır?", h("ol", {},
    h("li", {}, "Taslak her hafta perşembeyi cumaya bağlayan gece kendiliğinden hazırlanır; eksik kalan bölümler sabaha kadar iki kez daha denenir."),
    h("li", {}, "Üstteki sarı kutudaki maddeleri kontrol edip işaretleyin."),
    h("li", {}, "Değiştirmek istediğiniz metne tıklayıp yazın. Haberleri oklarla sıralayabilir, × ile çıkarabilir, “Önerilen diğer haberler”den ekleyebilirsiniz."),
    h("li", {}, "Podcast bölümünden haftanın podcast görselini yükleyin."),
    h("li", {}, "“PDF indir” bülteni A4 sayfalar halinde gösterir (seçtiğiniz bütün haberler yer alır, sayfa sayısı haber sayısına göre değişir); eksik ya da taşan bir şey varsa üstte yazar. “PDF olarak kaydet” ile indirin."),
    h("li", {}, "Canva'da çalışmak isterseniz “Bülteni kopyala” ile metni alıp yapıştırabilirsiniz."))),
  rerun: () => {
    const url = actionsUrl();
    const d = $("#dialog");
    dialog("Taslağı yeniden oluştur",
      h("p", {}, "Haberler baştan toplanır ve taslak yeniden yazılır; yaklaşık 10 dakika sürer. Açılacak GitHub sayfasında sağdaki “Run workflow” düğmesine, ardından yeşil “Run workflow” düğmesine basın. Bittiğinde bu sayfayı yenileyin."),
      [h("button", { class: "btn", type: "button", onclick: () => d.close() }, "Vazgeç"),
       url && h("a", { class: "btn primary", href: url, target: "_blank", rel: "noopener", onclick: () => d.close() }, "GitHub'da aç", icon("ext"))]);
  },
  reset: () => {
    const d = $("#dialog");
    dialog("Değişiklikleriniz geri alınsın mı?",
      h("p", {}, "Bu bülten için yaptığınız tüm düzenlemeler silinir ve otomatik hazırlanan taslak yeniden yüklenir."),
      [h("button", { class: "btn", type: "button", onclick: () => d.close() }, "Vazgeç"),
       h("button", { class: "btn primary", type: "button", onclick: async () => {
         d.close();
         pending = false; clearTimeout(saveWait);
         try { localStorage.removeItem(storeKey); } catch {}
         try { await load(doc.date); toast("Otomatik taslak yeniden yüklendi."); }
         catch (e) { console.error(e); toast("Taslak yüklenemedi; sayfayı yenileyin."); }
       } }, "Geri al")]);
  },
};

// ---- yükleme --------------------------------------------------------------

// Sunucudaki taslak sonradan düzeltilirse (ör. eksik metin dolduruldu), kullanıcının
// dokunmadığı alanlar yeni veriyi alır; düzenlediği alanlar korunur.
function merge3(b, s, f) {
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  if (same(s, b)) return f;
  if (same(f, b)) return s;
  const obj = (x) => x && typeof x === "object" && !Array.isArray(x);
  if (!obj(b) || !obj(s) || !obj(f)) return s;
  const out = {};
  for (const k of new Set([...Object.keys(f), ...Object.keys(s)])) {
    if (!(k in s) && k in b) continue;          // kullanıcı sildi
    out[k] = k in s ? merge3(b[k], s[k], f[k]) : f[k];
  }
  return out;
}

// Eski anahtarlardaki (bulten2:tarih:üretim-saati) düzenlemeler en yenisinden taşınır
function readSaved(date) {
  try {
    const cur = JSON.parse(localStorage.getItem(`bulten3:${date}`) || "null");
    const old = Object.keys(localStorage).filter((k) => k.startsWith(`bulten2:${date}:`)).sort();
    const moved = !cur && old.length ? JSON.parse(localStorage.getItem(old[old.length - 1]) || "null") : null;
    if (moved) localStorage.setItem(`bulten3:${date}`, JSON.stringify(moved));
    old.forEach((k) => localStorage.removeItem(k));
    return cur || moved;
  } catch { return null; }
}

// Yalnızca ağ/okuma hatası fırlatır; geri düşme kararı buna göre verilir
async function fetchBulletin(date) {
  const url = date ? `data/bulletins/${date}.json` : "data/latest.json";
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const fresh = await res.json();
  if (!fresh?.date) throw new Error(`${url}: tarih yok`);
  return fresh;
}

// Düzenlemeleri birleştirip çizer. Buradaki bir hata eski haftaya düşürmez, hata ekranı gösterir.
function show(fresh) {
  flushSave(); // önceki bültenin bekleyen kaydı kendi anahtarına yazılsın
  try {
    normalizeWeek(fresh);
    // Anahtar yalnızca tarihten oluşur: geciken bir çalıştırma düzenlemeleri silmez, merge3 ile birleşir
    storeKey = `bulten3:${fresh.date}`;
    const saved = readSaved(fresh.date);
    base = clone(fresh);  // doc düzenlendikçe base değişmesin
    doc = saved?.doc ? merge3(saved.base, saved.doc, fresh) : fresh;
    normalizeWeek(doc);
    render();
    if (typeof warmSheetAssets === "function") setTimeout(warmSheetAssets, 1500);
  } catch (e) {
    console.error("Bülten gösterilemedi", e);
    errorScreen(e, fresh.date);
  }
}

function errorScreen(e, date) {
  doc = null;
  app.replaceChildren(h("div", { class: "notice stale", role: "alert" },
    h("h2", {}, `${dayDate(date)} tarihli bülten gösterilemedi`),
    h("p", {}, "Bu tarayıcıda kayıtlı düzenlemeler yeni taslakla uyuşmuyor olabilir. ",
      "Düzenlemelerinizi silip taslağı yeniden yükleyebilir ya da sayfayı yenileyebilirsiniz."),
    h("p", { class: "meta" }, `Hata: ${e?.message || e}`),
    h("div", { class: "dlg-actions", style: "justify-content:flex-start" },
      h("button", { class: "btn primary", type: "button", onclick: () => {
        try { localStorage.removeItem(`bulten3:${date}`); } catch {}
        location.reload();
      } }, "Düzenlemelerimi sil ve yeniden yükle"),
      h("button", { class: "btn", type: "button", onclick: () => location.reload() }, "Sayfayı yenile"))));
}

let loadSeq = 0;
// Sonradan başlatılan yükleme kazanır; geç gelen eski yanıt ekrana yazılmaz
async function load(date) {
  const seq = ++loadSeq;
  const fresh = await fetchBulletin(date);
  if (seq !== loadSeq) return null;
  show(fresh);
  return fresh;
}

async function fetchIndex() {
  const res = await fetch(`data/index.json?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`index.json: ${res.status}`);
  const idx = await res.json();
  return Array.isArray(idx) ? idx.filter((x) => x?.date).sort((a, b) => b.date.localeCompare(a.date)) : [];
}

function fillArchive(idx) {
  const sel = $("#archive"), cur = sel.value;
  sel.replaceChildren(...idx.map((x, i) => h("option", { value: x.date },
    `${dayDate(x.date)}${i === 0 && idx.length > 1 ? " (son)" : ""}`)));
  if (cur && idx.some((x) => x.date === cur)) sel.value = cur;
}

// ---- yeni bülten denetimi --------------------------------------------------
// Açık kalan sekme (ör. sabahtan beri açık) yeni bülten yayımlanınca bunu fark eder

let lastCheck = 0, lastStale = null;
async function checkNew() {
  lastCheck = Date.now();
  let idx;
  try { idx = await fetchIndex(); } catch { return; }
  const newest = idx[0]?.date;
  const shown = isLatest && doc ? doc.date : latestKnown;
  if (newest && shown && newest > shown) {
    fillArchive(idx);
    newBar(newest);
  }
  if (isStale() !== lastStale) { lastStale = isStale(); if (doc) render(); }
}

function newBar(date) {
  let bar = $("#newBar");
  if (!bar) {
    bar = h("div", { id: "newBar", class: "new-bar", role: "alert" });
    document.body.prepend(bar);
  }
  bar.replaceChildren(h("span", {}, `Yeni bülten hazır: ${dayDate(date)}.`),
    h("button", { class: "btn primary small", type: "button", onclick: () => { flushSave(); location.reload(); } }, "Yükle"));
}

function watchForNew() {
  const maybe = () => { if (document.visibilityState !== "hidden" && Date.now() - lastCheck > 30e3) checkNew(); };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSave(); else maybe();
  });
  window.addEventListener("focus", maybe);
  window.addEventListener("pageshow", (e) => { if (e.persisted) checkNew(); });
  // Bülten eskiyse 5 dakikada bir, değilse yarım saatte bir bakılır
  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    if (isStale() || !doc || Date.now() - lastCheck > 30 * 60e3) checkNew();
  }, 5 * 60e3);
}
window.addEventListener("pagehide", flushSave);
window.addEventListener("beforeunload", flushSave);

async function init() {
  $("#copyAll").append(icon("copy"), h("span", { class: "lbl-long" }, "Bülteni kopyala"), h("span", { class: "lbl-short" }, "Kopyala"));
  $("#print").append(icon("download"), h("span", { class: "lbl" }, "PDF indir"));
  $("#menuBtn").append(icon("more"));

  const sel = $("#archive");
  let idx = [];
  try { idx = await fetchIndex(); fillArchive(idx); } catch (e) { console.error(e); }
  latestKnown = idx[0]?.date || null;
  try { history = await (await fetch("data/wci_history.json", { cache: "no-store" })).json(); } catch {}
  if (!Array.isArray(history)) history = [];

  sel.addEventListener("change", async () => {
    const prev = doc?.date, want = sel.value, wantLatest = sel.selectedIndex === 0;
    flushSave();
    try {
      const seq = ++loadSeq;
      const fresh = await fetchBulletin(want);
      if (seq !== loadSeq) return;
      isLatest = wantLatest;
      fallbackNote = null;
      show(fresh);
    } catch (e) {
      console.error(e);
      if (prev) sel.value = prev;
      toast("Bu bülten açılamadı; bağlantınızı kontrol edip yeniden deneyin.");
    }
  });
  $("#copyAll").addEventListener("click", () => doc && copy(T.all(), "Bülten"));
  $("#print").addEventListener("click", () => openPreview());

  const menu = $("#menu"), menuBtn = $("#menuBtn");
  const closeMenu = () => { menu.hidden = true; menuBtn.setAttribute("aria-expanded", "false"); };
  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    menuBtn.setAttribute("aria-expanded", String(!menu.hidden));
  });
  document.addEventListener("click", closeMenu);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeMenu(); if (!$("#preview").hidden) closePreview(); }
  });
  menu.addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act && (doc || act === "help" || act === "rerun")) { closeMenu(); ACTIONS[act](); }
  });
  if (!actionsUrl()) menu.querySelector('[data-act="rerun"]').hidden = true;
  watchForNew();

  // latest.json önce okunur; index.json daha yeni bir tarih gösteriyorsa (latest geride kalmışsa) o açılır.
  // Yalnızca dosya alınamaz/okunamazsa sıradaki tarihe düşülür; çizim hatası hata ekranı gösterir.
  let fresh = null;
  try { fresh = await fetchBulletin(); } catch (e) { console.error(e); }
  if (fresh && latestKnown && fresh.date < latestKnown) {
    try { fresh = await fetchBulletin(latestKnown); } catch (e) { console.error(e); }
  }
  if (!fresh) {
    for (const x of idx) {
      try { fresh = await fetchBulletin(x.date); break; } catch (e) { console.error(e); }
    }
  }
  if (!fresh) {
    app.replaceChildren(h("div", { class: "notice stale", role: "alert" }, h("h2", {}, "Bülten okunamadı"),
      h("p", {}, "Sayfayı yenileyin; sorun sürerse çalışma kaydına bakın.")));
    return;
  }
  if (latestKnown && fresh.date < latestKnown) {
    fallbackNote = `${dayDate(latestKnown)} tarihli bülten açılamadı; ${dayDate(fresh.date)} tarihli önceki bülten gösteriliyor. Sayfayı birkaç dakika sonra yenileyin.`;
  }
  if (!sel.options.length) fillArchive([{ date: fresh.date }]);
  sel.value = fresh.date;
  lastStale = null;
  show(fresh);
  lastStale = isStale();
}

init();
