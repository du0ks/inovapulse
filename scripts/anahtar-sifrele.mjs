// Paneldeki "Bülteni şimdi oluştur" düğmesi için GitHub anahtarını şifreleyip docs/tetik.json'a yazar.
//
//   node scripts/anahtar-sifrele.mjs
//
// Anahtar ve şifre gizli girişle sorulur; komut satırına, dosyaya ya da git geçmişine açık halde
// yazılmaz. tetik.json yalnızca şifreli veriyi içerir (AES-256-GCM, anahtar PBKDF2-SHA256 600.000 tur
// ile ofis şifresinden türetilir); panel aynı yöntemle tarayıcıda çözer.
//
// GitHub anahtarı (github.com → Settings → Developer settings → Fine-grained tokens → Generate):
//   Repository access: Only select repositories → inovapulse
//   Permissions → Repository → Actions: Read and write   (başka yetki VERMEYİN)
//   Expiration: en fazla 1 yıl
// Anahtar sızarsa/çalışan biri ayrılırsa: anahtarı GitHub'dan silin, yenisiyle bu betiği tekrar çalıştırın.

import { webcrypto as crypto } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const OWNER = process.env.REPO_OWNER || "du0ks";
const REPO = process.env.REPO_NAME || "inovapulse";
const WORKFLOW = "bulletin.yml";
const ITER = 600000;
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "tetik.json");

let pending = "";  // yapıştırılan/yönlendirilen girdide sonraki satırlar kaybolmasın

function ask(question) {
  // Yazılanı ekranda göstermeden okur
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let buf = "";
    const finish = (rest) => {
      pending = rest;
      stdin.setRawMode?.(false); stdin.pause(); stdin.off("data", onData);
      process.stdout.write("\n");
      resolve(buf);
    };
    const onData = (ch) => {
      for (let i = 0; i < ch.length; i++) {
        const c = ch[i];
        if (c === "\r" || c === "\n" || c === "\u0004") return finish(ch.slice(i + 1).replace(/^\n/, ""));
        if (c === "\u0003") process.exit(130);
        if (c === "\u007f" || c === "\b") buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    stdin.setRawMode?.(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    if (pending) { const p = pending; pending = ""; onData(p); }
    if (stdin.listenerCount("data")) stdin.resume();
  });
}

const b64 = (u8) => Buffer.from(u8).toString("base64");

const token = (await ask("GitHub anahtarı (github_pat_...): ")).trim();
if (!/^github_pat_[A-Za-z0-9_]{20,}$/.test(token)) {
  console.error("Bu bir fine-grained GitHub anahtarına benzemiyor (github_pat_ ile başlamalı).");
  process.exit(1);
}
const res = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}`,
  { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" } });
if (!res.ok) {
  console.error(`Anahtar bu depoda iş akışını göremiyor (HTTP ${res.status}). Depo seçimi ve Actions yetkisini kontrol edin.`);
  process.exit(1);
}
const scopes = res.headers.get("x-oauth-scopes");
if (scopes) console.warn(`Uyarı: bu klasik bir anahtar gibi görünüyor (kapsamlar: ${scopes}); fine-grained anahtar kullanın.`);

const pw = await ask("Ofis şifresi (en az 12 karakter; ör. 4 kelimelik bir cümle): ");
if (pw.length < 12) { console.error("Şifre en az 12 karakter olmalı."); process.exit(1); }
if ((await ask("Şifre (tekrar): ")) !== pw) { console.error("Şifreler aynı değil."); process.exit(1); }

const salt = crypto.getRandomValues(new Uint8Array(16));
const iv = crypto.getRandomValues(new Uint8Array(12));
const raw = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveKey"]);
const key = await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITER },
  raw, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token)));

writeFileSync(OUT, JSON.stringify({ v: 1, owner: OWNER, repo: REPO, workflow: WORKFLOW, kdf: "PBKDF2-SHA256",
  iter: ITER, salt: b64(salt), iv: b64(iv), ct: b64(ct) }, null, 1) + "\n");
console.log(`Yazıldı: ${OUT}\nBu dosyayı commit edip gönderin; şifreyi ofisle güvenli bir kanaldan paylaşın.`);
