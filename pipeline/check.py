"""Bu haftanın bülteni yayında ve eksiksiz mi? İş akışının son adımıdır.

Cuma 08:00'den (TSİ) sonra sorun varsa hata koduyla çıkar; GitHub da çalıştırma başarısız olduğu için
depo sahibine e-posta gönderir (ayrı e-posta/SMTP ayarı gerekmez). Daha erken (perşembe akşamı, gece)
yalnızca durumu yazar; sıradaki çalıştırmalar eksikleri tamamlar.

Kullanım:
  python -m pipeline.check                 bu haftanın bültenini denetle
  python -m pipeline.check --needs-deploy  canlı site depodaki son bülteni gösteriyor mu (true/false)
"""

import argparse
import json
import os
import sys
import time
from datetime import date, datetime, timedelta

import requests

from . import config
from .build import TR_TZ, scheduled_date, tr_date

DEADLINE_HOUR = 8  # cuma 08:00 TSİ: bülten bu saatte yayında olmalı
PAGES_URL = os.getenv("PAGES_URL") or "https://du0ks.github.io/inovapulse/"


def deadline(friday):
    return datetime.combine(friday, datetime.min.time(), TR_TZ) + timedelta(hours=DEADLINE_HOUR)


def problems(b):
    """(hatalar, uyarılar): hata = okuyucuya eksik/yanlış bülten gider; uyarı = editör bakmalı."""
    errors, warns = [], []
    if not b:
        return ["Bu haftanın bülten dosyası yok."], warns
    notices = b.get("notices") or {}
    for key, name in (("tr_news", "Türkiye haberleri"), ("intl_news", "Yurt dışı haberleri")):
        n = len((b.get(key) or {}).get("items") or [])
        if n < 8:
            errors.append(f"{name}: {n} haber (en az 8 olmalı).")
        elif "modelsiz" in (notices.get(key) or ""):
            errors.append(f"{name} modelsiz yedek özetle yazıldı (LLM çalışmadı).")
    if (b.get("trade_data") or {}).get("exports_billion_usd") is None:
        errors.append("Dış ticaret verisi yok.")
    if not (b.get("wci") or {}).get("paragraphs"):
        errors.append("WCI özeti yok.")
    if len((b.get("next_week") or {}).get("days") or []) < 6:
        errors.append("Gelecek hafta takvimi eksik.")
    if any(d.get("unavailable") for d in (b.get("next_week") or {}).get("days") or []):
        warns.append("Takvimde verisi alınamayan gün var.")
    if len((b.get("charts") or {}).get("items") or []) < 2:
        errors.append("Grafik haberleri eksik.")
    if not (b.get("event") or {}).get("selected"):
        warns.append("Etkinlik bulunamadı; PDF'te yönlendirme metni var.")
    warns += [str(v) for v in notices.values()]
    warns += [str(w) for w in b.get("warnings") or []]
    return errors, warns


def live_index(tries=1, want=None):
    """Canlı sitedeki index.json (önbellek atlatılarak). want verilirse ilk kayıt ona eşitlenene kadar
    (Pages yayını birkaç dakika sürebilir) bekleyerek yeniden dener."""
    idx = None
    for i in range(tries):
        try:
            r = requests.get(f"{PAGES_URL.rstrip('/')}/data/index.json", params={"t": int(time.time())},
                             headers={"Cache-Control": "no-cache"}, timeout=30)
            r.raise_for_status()
            idx = r.json()
        except (requests.RequestException, ValueError) as ex:
            print(f"  canlı site okunamadı: {ex}")
        if want is None or (idx and idx[0] == want):
            return idx
        if i < tries - 1:
            time.sleep(30)
    return idx


def local_index():
    path = config.DATA_DIR / "index.json"
    return json.loads(path.read_text()) if path.exists() else []


def report(friday, now, errors, warns, live_ok):
    due = now >= deadline(friday)
    lines = [f"## Bülten denetimi: {tr_date(friday)}", ""]
    lines.append(f"- Canlı sitede: {'evet' if live_ok else '**HAYIR**'}")
    lines += [f"- **Hata:** {e}" for e in errors]
    lines += [f"- Uyarı: {w}" for w in warns]
    if errors and not due:
        lines.append(f"\nSon tarih cuma {DEADLINE_HOUR:02d}:00 TSİ; sıradaki çalıştırmalar eksikleri tamamlayacak.")
    text = "\n".join(lines)
    print(text)
    summary = os.getenv("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as f:
            f.write(text + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", help="Bülten tarihi (YYYY-AA-GG); boşsa bu haftanın cuması")
    ap.add_argument("--needs-deploy", action="store_true")
    ap.add_argument("--complete", action="store_true", help="eksiksiz ve yayındaysa 0, değilse 3 ile çık")
    a = ap.parse_args()

    if a.needs_deploy:
        loc, live = local_index(), live_index()
        print("true" if not live or not loc or live[0] != loc[0] else "false")
        return 0

    if a.complete:  # zamanlayıcı (bekci.yml) için: bülten eksiksiz ve yayında mı
        friday = date.fromisoformat(a.date) if a.date else scheduled_date(datetime.now(TR_TZ))
        path = config.DATA_DIR / "bulletins" / f"{friday.isoformat()}.json"
        b = json.loads(path.read_text()) if path.exists() else None
        errors, _ = problems(b)
        loc, live = local_index(), live_index()
        if not (loc and live and loc[0]["date"] == friday.isoformat() and live[0] == loc[0]):
            errors.insert(0, "Canlı site bu bülteni göstermiyor.")
        print("tamam" if not errors else "eksik: " + " ".join(errors))
        return 0 if not errors else 3

    now = datetime.now(TR_TZ)
    friday = date.fromisoformat(a.date) if a.date else scheduled_date(now)
    path = config.DATA_DIR / "bulletins" / f"{friday.isoformat()}.json"
    b = json.loads(path.read_text()) if path.exists() else None
    errors, warns = problems(b)
    loc = local_index()
    if loc and loc[0]["date"] > friday.isoformat():  # eski bir haftanın yeniden üretimi: canlıda son bülten durur
        live, live_ok = None, True
    else:
        want = loc[0] if loc and loc[0]["date"] == friday.isoformat() else None
        live = live_index(tries=8 if want else 1, want=want)
        live_ok = bool(want and live and live[0] == want)
    if b and not live_ok:
        shown = live[0]["date"] if live else "okunamadı"
        errors.insert(0, f"Canlı site bu bülteni göstermiyor (sitede: {shown}).")
    report(friday, now, errors, warns, live_ok)
    if errors and now >= deadline(friday):
        print(f"::error::Bülten {tr_date(friday)} için hazır değil: " + " ".join(errors))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
