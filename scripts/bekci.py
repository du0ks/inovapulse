"""Zamanlayıcı (bekci.yml): bülten hazırlığını perşembe 17:00 TSİ'de saatinde başlatır, eksik kalırsa
aralıklarla yeniden dener.

Neden: GitHub'ın zamanlanmış (cron) çalıştırmaları saatler gecikebiliyor (17.12.2026'da 17:00 denemesi
21:49'da başladı). Bu betik birkaç saat ÖNCEDEN cron ile başlar, 17:00'ye kadar bekler ve bülten iş
akışını workflow_dispatch ile tetikler; elle/API ile tetikleme gecikmeden başlar.
Bir iş en fazla 6 saat sürebildiği için, süresi dolmadan kendini yeniden tetikleyerek zinciri sürdürür.

Denemeler arasında giderek uzayan bekleme vardır ve toplam deneme sayısı sınırlıdır: haber
kaynaklarına, Gemini/Tavily kotalarına ve GitHub API'sine yük bindirilmez.

Saatler UTC (TSİ = UTC+3).
"""

import json
import os
import subprocess
import sys
import time
from datetime import date, datetime, time as dtime, timedelta, timezone

UTC = timezone.utc
START = dtime(14, 0)            # perşembe 17:00 TSİ
END = dtime(6, 30)              # cuma 09:30 TSİ: sonrası için bülten iş akışının kendi denetimi var
BUDGET = 5 * 3600 + 20 * 60     # 6 saatlik iş sınırına girmeden kendini yeniden tetikle
MAX_ATTEMPTS = 8                # bir hafta için en fazla tetikleme
BACKOFF_MIN = [20, 40, 60, 60, 90, 90, 120]  # denemeler arası bekleme (dakika)
POLL = 60                       # çalıştırma durumu sorgulama aralığı (sn)

T0 = time.monotonic()


def log(msg):
    print(f"[{datetime.now(UTC):%Y-%m-%d %H:%M} UTC] {msg}", flush=True)


def sh(*cmd, check=True):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if check and r.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)}: {r.stderr.strip()}")
    return r


def elapsed():
    return time.monotonic() - T0


def window(now):
    """İçinde bulunulan ya da sıradaki perşembe penceresi: (başlangıç, bitiş)."""
    d = now.date()
    if d.weekday() == 4 and now.time() < END:      # cuma sabahı: dünkü pencere
        thu = d - timedelta(days=1)
    else:
        thu = d + timedelta(days=(3 - d.weekday()) % 7)
    start = datetime.combine(thu, START, UTC)
    return start, datetime.combine(thu + timedelta(days=1), END, UTC)


def relay(attempts):
    """İş süresi dolmak üzere: zinciri yeni bir çalıştırmayla sürdür."""
    log(f"Süre sınırı yaklaştı; zamanlayıcı yeniden tetikleniyor (deneme sayısı {attempts}).")
    sh("gh", "workflow", "run", "bekci.yml", "-f", f"deneme={attempts}")
    sys.exit(0)


def sleep_until(t, attempts):
    while True:
        left = (t - datetime.now(UTC)).total_seconds()
        if left <= 0:
            return
        if elapsed() + min(left, 300) > BUDGET:
            relay(attempts)
        time.sleep(min(left, 300))


def complete(friday):
    sh("git", "fetch", "-q", "origin", "main", check=False)
    sh("git", "reset", "-q", "--hard", "origin/main", check=False)
    r = sh(sys.executable, "-m", "pipeline.check", "--complete", "--date", friday.isoformat(), check=False)
    log("Durum: " + (r.stdout.strip().splitlines() or ["?"])[-1])
    return r.returncode == 0


def active_runs():
    r = sh("gh", "run", "list", "--workflow", "bulletin.yml", "--limit", "20",
           "--json", "databaseId,status", check=False)
    try:
        runs = json.loads(r.stdout or "[]")
    except ValueError:
        return []
    return [x["databaseId"] for x in runs if x["status"] in ("queued", "in_progress", "waiting", "pending", "requested")]


def wait_runs(attempts):
    """Süren bülten çalıştırmaları bitene kadar bekle (cron ya da paneldeki düğmeyle başlamış olabilir)."""
    while ids := active_runs():
        if elapsed() + POLL > BUDGET:
            relay(attempts)
        log(f"Süren bülten çalıştırması bekleniyor: {ids}")
        time.sleep(POLL)


def dispatch(friday):
    sh("gh", "workflow", "run", "bulletin.yml", "-f", f"date={friday.isoformat()}", "-f", "fill_missing=true")
    log(f"Bülten iş akışı tetiklendi ({friday.isoformat()}).")
    time.sleep(20)  # çalıştırma listede görünsün


def main():
    attempts = int(os.getenv("DENEME") or 0)
    now = datetime.now(UTC)
    start, end = window(now)
    friday = start.date() + timedelta(days=1)

    if now < start:
        if start - now > timedelta(days=2):
            log("Sıradaki perşembe uzak; yapılacak bir şey yok.")
            return 0
        log(f"Başlangıç bekleniyor: {start:%Y-%m-%d %H:%M} UTC (17:00 TSİ).")
        sleep_until(start, attempts)

    while True:
        if datetime.now(UTC) >= end:
            log("Pencere kapandı; bundan sonrası bülten iş akışının denetimine kalır.")
            return 0
        wait_runs(attempts)
        if complete(friday):
            log("Bülten eksiksiz ve yayında.")
            return 0
        if attempts >= MAX_ATTEMPTS:
            print(f"::error::Bülten {MAX_ATTEMPTS} denemeden sonra hâlâ eksik; sistem yöneticisi bakmalı.")
            return 1
        dispatch(friday)
        attempts += 1
        wait_runs(attempts)
        if complete(friday):
            log("Bülten eksiksiz ve yayında.")
            return 0
        pause = BACKOFF_MIN[min(attempts - 1, len(BACKOFF_MIN) - 1)]
        log(f"Hâlâ eksik; {pause} dakika sonra yeniden denenecek ({attempts}/{MAX_ATTEMPTS}).")
        sleep_until(min(datetime.now(UTC) + timedelta(minutes=pause), end), attempts)


if __name__ == "__main__":
    sys.exit(main())
