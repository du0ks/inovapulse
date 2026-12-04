"""Hattın yedek davranışları (ağ kapalı, sahte kaynaklarla): python -m unittest tests.test_pipeline"""

import json
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from pipeline import build, config
from pipeline import sources as build_sources

TODAY = date(2026, 11, 13)  # cuma
TR_TZ = timezone(timedelta(hours=3))
SUMMARY = ("Ticaret Bakanlığı, ihracatçı firmalar için yeni destek paketini açıkladı. "
           "Düzenleme kapsamında lojistik ve fuar giderleri için ayrılan kaynak artırıldı.")
LONG_SUMMARY = " ".join([SUMMARY] * 5)
DAYS = [(date(2026, 11, 16) + timedelta(days=i)).isoformat() for i in range(6)]


WORDS = ["otomotiv", "tekstil", "gümrük", "lojistik", "tarım", "enerji", "çelik", "kimya", "savunma", "mobilya",
         "denizcilik", "turizm", "madencilik", "yazılım", "ilaç", "gıda", "makine", "cam", "kağıt", "deri",
         "elektronik", "plastik", "seramik", "hazırgiyim", "fındık", "zeytin", "balıkçılık", "yat", "demir", "kablo"]


def cand(i, region="tr"):
    w = WORDS[i % len(WORDS)]
    return {"title": f"{w} sektöründe {w} ihracatı {w} rekoru {i}", "source": f"Kaynak{i}", "url": f"https://site{i}.com/haber",
            "published": "2026-11-12", "snippet": "özet", "region": region}


def chart_cand(i):
    return {"title": f"Chart {i}", "url": f"https://vc.com/{i}", "image": f"https://vc.com/{i}.png", "source": "VC",
            "published": "2026-11-12", "tags": [], "text": "text"}


WCI_RAW = {"composite_usd_40ft": 4400.0, "change_pct": 1.0, "assessment_date": "2026-11-12", "text_en": "x",
           "source_url": "https://drewry.co.uk"}
TRADE_RAW = {"month": "Ekim", "month_num": 10, "year": 2026, "url": "https://ticaret.gov.tr/x", "published": "2026-11-03",
             "monthly": {"exports": {"billion_usd": 25.0, "yoy_pct": 3.0}, "imports": {"billion_usd": 30.0, "yoy_pct": 1.0}},
             "ytd": {"exports": {"billion_usd": 230.0, "yoy_pct": 2.0}}}
EVENT_LLM = {"id": 0, "is_event": True, "title": "Türkiye Eğitimi", "description": "Ücretsiz çevrim içi eğitim.",
             "start_date": "2026-11-20", "end_date": None, "time": "14:00", "online": True, "free": True, "relevance": 8}


def fake_llm(system, user, max_tokens=16000, check=None):
    if system == build.prompts.WCI_SYSTEM:
        return {"paragraphs": ["12 Kasım itibarıyla endeks yükseldi."], "routes": []}
    if system == build.prompts.CHARTS_SYSTEM:
        return {"items": [{"id": 0, "title": "Grafik bir", "summary": SUMMARY}, {"id": 1, "title": "Grafik iki", "summary": SUMMARY}]}
    if system == build.prompts.EVENT_SYSTEM:
        return {"events": [EVENT_LLM]}
    if system == build.prompts.REFINE_SYSTEM:
        return {"items": []}
    if system.startswith("Sen İnovakademi") and "kısalt" in system:
        raise RuntimeError("kısaltma yok")
    return {"items": [{"id": i, "title": f"Başlık {i}", "summary": SUMMARY, "alt_ids": []} for i in range(10)], "reserve": []}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        (self.dir / "bulletins").mkdir()
        tr, intl = [cand(i) for i in range(12)], [cand(i + 20, "intl") for i in range(12)]
        self.src = {
            "fetch_rss": mock.Mock(return_value=[]), "fetch_ticaret": mock.Mock(return_value=tr),
            "fetch_tavily": mock.Mock(side_effect=lambda q, region, **k: intl if region == "intl" else []),
            "fetch_gnews": mock.Mock(return_value=[]), "fetch_event_listings": mock.Mock(return_value=[cand(50)]),
            "fetch_trade_official": mock.Mock(return_value=TRADE_RAW),
            "fetch_charts": mock.Mock(side_effect=lambda *a, **k: [chart_cand(i) for i in range(3)]),
            "fetch_drewry": mock.Mock(return_value=dict(WCI_RAW)),
            "fetch_bigpara": mock.Mock(return_value=(DAYS, [{"date": DAYS[0], "time": "10:00", "country": "Türkiye",
                                                             "indicator": "Sanayi Üretimi", "priority": 3}], [])),
        }
        patches = [mock.patch.object(build, k, v) for k, v in self.src.items()] + [
            mock.patch.object(config, "DATA_DIR", self.dir),
            mock.patch.object(config, "ROOT", self.dir),
            mock.patch.object(config, "LLM_PARALLEL", 1),
            mock.patch.object(build.llm, "provider", return_value="gemini"),
            mock.patch.object(build.llm, "model_name", return_value="m"),
            mock.patch.object(build.llm, "ask_json", side_effect=fake_llm),
            mock.patch.object(build, "article_info", return_value={"text": "Türkiye metin. " * 200, "date": "2026-11-12"}),
            mock.patch.object(build, "article_text", return_value=""),
            mock.patch.object(build, "page_text", return_value=""),
            mock.patch.object(build, "register_link", return_value=None),
            mock.patch.object(build, "resolve_gnews", side_effect=lambda u: u),
            mock.patch.object(build, "reader_check", return_value=(True, None)),
            mock.patch.object(build, "vc_main_image", return_value=None),
            mock.patch.object(build, "tr_holidays", return_value={}),
            mock.patch.object(build, "issue_number", return_value=216),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.tmp.cleanup)

    def run_bulletin(self, **kw):
        return build.run(TODAY, **kw)

    def write_prev(self, **fields):
        b = {"date": "2026-11-06", **fields}
        (self.dir / "bulletins" / "2026-11-06.json").write_text(json.dumps(b))


class SourceFailures(Base):
    def test_normal(self):
        b = self.run_bulletin()
        self.assertEqual(len(b["tr_news"]["items"]), 10)
        self.assertEqual(len(b["next_week"]["days"]), 6)
        self.assertEqual(b["notices"], {})

    def test_each_source_failure_keeps_running(self):
        for key in self.src:
            with self.subTest(key):
                old = self.src[key].side_effect, self.src[key].return_value
                self.src[key].side_effect = RuntimeError("kaynak düştü")
                b = self.run_bulletin()
                self.assertIsNotNone(b, key)
                self.assertTrue(any(w for w in b["warnings"]), key)
                self.src[key].side_effect, self.src[key].return_value = old

    def test_bigpara_down_marks_every_day(self):
        self.src["fetch_bigpara"].side_effect = RuntimeError("yok")
        b = self.run_bulletin()
        self.assertEqual([d["date"] for d in b["next_week"]["days"]], DAYS)
        self.assertTrue(all(d["unavailable"] and d["text"] == build.NO_RELEASE for d in b["next_week"]["days"]))
        self.assertNotIn("next_week", build.complete_sections(b, TODAY))

    def test_saturday_with_only_minor_data_is_filled(self):
        self.src["fetch_bigpara"].return_value = (DAYS, [{"date": DAYS[5], "time": "03:00", "country": "Çin",
                                                          "indicator": "Fiyat Açıklaması", "priority": 1}], [])
        b = self.run_bulletin()
        self.assertEqual(b["next_week"]["days"][5]["text"], "Çin Fiyat Açıklaması açıklanacak.")
        self.assertEqual(b["next_week"]["days"][4]["text"], build.NO_RELEASE)

    def test_llm_down_uses_fallbacks(self):
        build.llm.ask_json.side_effect = RuntimeError("Hiçbir model")
        b = self.run_bulletin()
        self.assertTrue(b["tr_news"]["items"], "modelsiz özet")
        self.assertIn("tr_news", b["notices"])
        self.assertTrue(b["wci"]["paragraphs"][0].startswith("12 Kasım 2026"))
        self.assertIsNone(b["event"]["selected"])
        self.assertIn("url", b["event"]["fallback"])
        self.assertTrue(all(len(x["summary"]) <= build.NEWS_ITEM_MAX or "." not in x["summary"][:-1]
                            for x in b["tr_news"]["items"]))

    def test_carry_forward_trade_wci_event(self):
        self.write_prev(
            trade_data={"month": "Eylül", "exports_billion_usd": 20.0, "imports_billion_usd": 25.0},
            annual_exports_card={"label": "2025 Türkiye İhracatı", "value": "275.844 Milyar $"},
            wci={"paragraphs": ["Eski."], "assessment_date": "2026-11-05", "composite_usd_40ft": 4300.0},
            event={"selected": {"title": "Eski etkinlik", "end_date": "2026-12-01", "register_url": "https://x.gov.tr"}})
        self.src["fetch_trade_official"].side_effect = RuntimeError("yok")
        self.src["fetch_drewry"].side_effect = RuntimeError("yok")
        build.llm.ask_json.side_effect = lambda s, *a, **k: (_ for _ in ()).throw(RuntimeError("yok")) \
            if s in (build.prompts.TRADE_SYSTEM, build.prompts.EVENT_SYSTEM) else fake_llm(s, *a, **k)
        b = self.run_bulletin()
        self.assertEqual(b["trade_data"]["month"], "Eylül")
        self.assertEqual(b["annual_exports_card"]["value"], "275.844 Milyar $")
        self.assertEqual(b["wci"]["paragraphs"], ["Eski."])
        self.assertEqual(b["event"]["selected"]["title"], "Eski etkinlik")
        self.assertTrue({"trade_data", "wci", "event"} <= set(b["notices"]))

    def test_suspect_wci_ignored_and_not_in_history(self):
        (self.dir / "wci_history.json").write_text(json.dumps([{"date": "2026-11-05", "composite": 4300.0}]))
        self.src["fetch_drewry"].return_value = {**WCI_RAW, "composite_usd_40ft": 7893.0}
        b = self.run_bulletin()
        self.assertIn("wci_suspect", b["notices"])
        hist = json.loads((self.dir / "wci_history.json").read_text())
        self.assertNotIn(7893.0, [x["composite"] for x in hist])

    def test_bad_trade_numbers_ignored(self):
        self.src["fetch_trade_official"].return_value = {**TRADE_RAW, "monthly": {"exports": {"billion_usd": 500.0}}}
        self.write_prev(trade_data={"month": "Eylül", "exports_billion_usd": 20.0, "imports_billion_usd": 25.0})
        build.llm.ask_json.side_effect = lambda s, *a, **k: (_ for _ in ()).throw(RuntimeError("yok")) \
            if s == build.prompts.TRADE_SYSTEM else fake_llm(s, *a, **k)
        self.assertEqual(self.run_bulletin()["trade_data"]["month"], "Eylül")

    def test_charts_skip_last_weeks_and_widen(self):
        self.write_prev(charts={"items": [{"url": "https://vc.com/0"}, {"url": "https://vc.com/1"}]})
        calls = []
        self.src["fetch_charts"].side_effect = lambda *a, **k: calls.append(k) or [chart_cand(i) for i in (0, 1, 2, 3)][:2 if not k else 4]
        b = self.run_bulletin()
        self.assertEqual(calls[-1].get("pages"), 5)
        self.assertEqual({c["url"] for c in b["charts"]["items"]}, {"https://vc.com/2", "https://vc.com/3"})

    def test_few_news_lowers_threshold_then_continues(self):
        short = {"text": "Türkiye metin. " * 50, "date": "2026-11-12"}  # 750 karakter: yalnızca gevşek eşikte geçer
        with mock.patch.object(build, "article_info", return_value=short):
            b = self.run_bulletin()
        self.assertEqual(len(b["tr_news"]["items"]), 10)


class Budget(Base):
    def test_trim_never_cuts_mid_sentence(self):
        out = build.trim_sentences(LONG_SUMMARY, build.NEWS_ITEM_MAX)
        self.assertLessEqual(len(out), build.NEWS_ITEM_MAX)
        self.assertTrue(out.endswith("."))
        self.assertTrue(LONG_SUMMARY.startswith(out))

    def test_long_summaries_shortened_keeping_selection(self):
        old = self.run_bulletin()
        for k in ("tr_news", "intl_news"):
            for x in old[k]["items"]:
                x["summary"] = LONG_SUMMARY
        urls = [x["url"] for x in old["tr_news"]["items"]]
        path = self.dir / "bulletins" / f"{TODAY}.json"
        path.write_text(json.dumps(old))
        b = build.run(TODAY, fill_missing=True)
        self.assertEqual([x["url"] for x in b["tr_news"]["items"]], urls)
        self.assertTrue(all(len(x["summary"]) <= build.NEWS_ITEM_MAX for x in b["tr_news"]["items"]))


class Timing(Base):
    def test_scheduled_date_is_friday(self):
        self.assertEqual(build.scheduled_date(datetime(2026, 11, 13, 0, 17, tzinfo=TR_TZ)), TODAY)
        self.assertEqual(build.scheduled_date(datetime(2026, 11, 14, 1, 0, tzinfo=TR_TZ)), TODAY)

    def test_is_late(self):
        self.assertFalse(build.is_late(datetime(2026, 11, 13, 10, 59, tzinfo=TR_TZ), TODAY))
        self.assertTrue(build.is_late(datetime(2026, 11, 13, 11, 0, tzinfo=TR_TZ), TODAY))

    def test_late_run_does_not_touch_content(self):
        old = self.run_bulletin()
        old["tr_news"]["items"][0]["summary"] = LONG_SUMMARY
        old["event"]["selected"]["register_url"] = "https://acilmayan.gov.tr"
        path = self.dir / "bulletins" / f"{TODAY}.json"
        path.write_text(json.dumps(old))
        with mock.patch.object(build, "reader_check", return_value=(False, "kapalı")):
            self.assertIsNone(build.run(TODAY, fill_missing=True, late=True))
        self.assertEqual(json.loads(path.read_text()), old)

    def test_late_run_fills_only_empty_section(self):
        old = self.run_bulletin()
        tr = old["tr_news"]
        old["charts"] = None
        path = self.dir / "bulletins" / f"{TODAY}.json"
        path.write_text(json.dumps(old))
        b = build.run(TODAY, fill_missing=True, late=True)
        self.assertTrue(b["charts"]["items"])
        self.assertEqual(b["tr_news"], tr)


class Fixes(Base):
    def test_thursday_run_belongs_to_next_friday(self):
        self.assertEqual(build.scheduled_date(datetime(2026, 11, 12, 17, 17, tzinfo=TR_TZ)), TODAY)
        self.assertEqual(build.scheduled_date(datetime(2026, 11, 12, 0, 5, tzinfo=TR_TZ)), TODAY)
        self.assertEqual(build.scheduled_date(datetime(2026, 11, 18, 9, 0, tzinfo=TR_TZ)), TODAY)  # çarşamba
        self.assertEqual(build.scheduled_date(datetime(2026, 12, 31, 18, 0, tzinfo=TR_TZ)), date(2027, 1, 1))

    def test_late_first_run_still_cleans(self):
        """Taslak yokken geç başlayan çalıştırma tam üretir: uzun özetler kısalır, ortak haber ayıklanır."""
        build.llm.ask_json.side_effect = lambda s, *a, **k: (
            {"items": [{"id": i, "title": f"B{i}", "summary": LONG_SUMMARY, "alt_ids": []} for i in range(10)],
             "reserve": []} if s == build.prompts.NEWS_SYSTEM else fake_llm(s, *a, **k))
        b = build.run(TODAY, fill_missing=True, late=True)
        self.assertTrue(all(len(x["summary"]) <= build.NEWS_ITEM_MAX for x in b["tr_news"]["items"]))

    def test_late_run_keeps_trade_and_annual(self):
        old = self.run_bulletin()
        path = self.dir / "bulletins" / f"{TODAY}.json"
        old["charts"] = None
        path.write_text(json.dumps(old))
        self.src["fetch_trade_official"].return_value = {**TRADE_RAW, "month": "Kasım", "month_num": 11,
                                                         "monthly": {"exports": {"billion_usd": 30.0}}}
        b = build.run(TODAY, fill_missing=True, late=True)
        self.assertEqual(b["trade_data"], old["trade_data"])

    def test_older_week_does_not_move_latest(self):
        self.run_bulletin()
        build.run(date(2026, 11, 6))
        self.assertEqual(json.loads((self.dir / "latest.json").read_text())["date"], TODAY.isoformat())
        idx = json.loads((self.dir / "index.json").read_text())
        self.assertEqual([x["date"] for x in idx], [TODAY.isoformat(), "2026-11-06"])

    def test_stale_trade_month_noticed(self):
        self.src["fetch_trade_official"].return_value = {**TRADE_RAW, "month": "Eylül", "month_num": 9}
        self.assertIn("trade_data_stale", self.run_bulletin()["notices"])
        self.src["fetch_trade_official"].return_value = TRADE_RAW
        self.assertNotIn("trade_data_stale", self.run_bulletin()["notices"])

    def test_bad_event_fields_do_not_drop_section(self):
        bad = [{**EVENT_LLM, "id": 0, "start_date": "22.12.2026"},
               {**EVENT_LLM, "id": 0, "relevance": "yüksek", "title": "Başka"},
               "bozuk",
               {**EVENT_LLM, "id": 0, "title": "Bugün başlıyor", "start_date": TODAY.isoformat()},
               {**EVENT_LLM, "id": 0, "title": "Sağlam", "relevance": "8"}]
        build.llm.ask_json.side_effect = lambda s, *a, **k: {"events": bad} if s == build.prompts.EVENT_SYSTEM \
            else fake_llm(s, *a, **k)
        b = self.run_bulletin()
        self.assertEqual(b["event"]["selected"]["title"], "Sağlam")
        self.assertEqual(build.dates_in("31 Kasım 2026 ve 2 Aralık 2026"), [date(2026, 12, 2)])

    def test_chart_check_counts_valid_ids(self):
        build.llm.ask_json.side_effect = lambda s, *a, **k: (
            k["check"]({"items": [{"id": 0, "summary": SUMMARY * 2, "title": "Grafik bir"},
                                  {"id": 99, "summary": SUMMARY * 2, "title": "Grafik iki"}]})
            if s == build.prompts.CHARTS_SYSTEM else fake_llm(s, *a, **k))
        b = self.run_bulletin()
        self.assertTrue(any("Grafik" in w for w in b["warnings"]))

    def test_wci_number_from_llm_is_checked(self):
        self.assertEqual(build.to_num("4,308"), 4308.0)
        self.assertEqual(build.to_num("4.308"), 4308.0)
        self.assertEqual(build.to_num("2,5"), 2.5)
        self.assertIsNone(build.to_num("yok"))
        (self.dir / "wci_history.json").write_text(json.dumps([{"date": "2026-11-05", "composite": 4300.0}]))
        self.src["fetch_drewry"].return_value = {**WCI_RAW, "composite_usd_40ft": None}
        build.llm.ask_json.side_effect = lambda s, *a, **k: (
            {"paragraphs": ["12 Kasım itibarıyla endeks yükseldi."], "composite_usd_40ft": "1,200"}
            if s == build.prompts.WCI_SYSTEM else fake_llm(s, *a, **k))
        b = self.run_bulletin()
        self.assertIsNone(b["wci"]["composite_usd_40ft"])
        self.assertIn("wci_suspect", b["notices"])

    def test_stale_wci_noticed(self):
        self.src["fetch_drewry"].return_value = {**WCI_RAW, "assessment_date": "2026-11-05"}
        self.assertIn("Drewry", self.run_bulletin()["notices"].get("wci", ""))

    def test_last_weeks_news_not_reused(self):
        self.write_prev(tr_news={"items": [{"url": f"https://site{i}.com/haber"} for i in range(12)]})
        self.src["fetch_ticaret"].return_value = [cand(i) for i in range(24)]
        b = self.run_bulletin()
        self.assertFalse({f"https://site{i}.com/haber" for i in range(12)} & {x["url"] for x in b["tr_news"]["items"]})

    def test_annual_card_prefers_newest_year(self):
        with mock.patch.dict(config.ANNUAL_EXPORTS_OVERRIDE, {2025: 275.844}, clear=True):
            self.src["fetch_trade_official"].return_value = {**TRADE_RAW, "annual": {"year": 2025, "exports_billion_usd": 273.4}}
            self.assertEqual(self.run_bulletin()["annual_exports_card"]["value"], "275.844 Milyar $")
            self.src["fetch_trade_official"].return_value = {**TRADE_RAW, "annual": {"year": 2026, "exports_billion_usd": 290.1}}
            self.assertEqual(self.run_bulletin()["annual_exports_card"]["label"], "2026 Türkiye İhracatı")

    def test_llm_field_has_no_duplicates(self):
        self.run_bulletin()
        build.llm.used_models.update({"gemini:a", "gemini:b"})
        try:
            old = json.loads((self.dir / "bulletins" / f"{TODAY}.json").read_text())
            old["llm"] = "gemini:a, gemini:b"
            old["charts"] = None
            (self.dir / "bulletins" / f"{TODAY}.json").write_text(json.dumps(old))
            b = build.run(TODAY, fill_missing=True)
            self.assertEqual(b["llm"], "gemini:a, gemini:b")
        finally:
            build.llm.used_models.clear()


class Trade(unittest.TestCase):
    def test_amount_formats(self):
        f = build_sources._trade_figures("İhracat, %2,1 oranında artarak 24,5 milyar dolar oldu. "
                                         "İthalat %3 oranında azalarak 30 milyar 120 milyon dolar oldu.")
        self.assertEqual(f["exports"], {"billion_usd": 24.5, "yoy_pct": 2.1})
        self.assertEqual(f["imports"], {"billion_usd": 30.12, "yoy_pct": -3.0})

    def test_unparsable_page_raises_instead_of_older_month(self):
        with mock.patch.object(build_sources, "ticaret_article", return_value=("t", None, "Kalıp değişti.")):
            with self.assertRaises(RuntimeError):
                build_sources.fetch_trade_month(2026, 11)


class Deadline(unittest.TestCase):
    def tearDown(self):
        build.llm._deadline = None

    def test_deadline_stops_trying_models(self):
        calls = []
        build.llm.set_deadline(0)
        with mock.patch.object(build.llm, "_attempts", return_value=[("a", lambda *x: calls.append(1) or "{}")] * 3):
            with self.assertRaises(RuntimeError):
                build.llm.ask_json("s", "u")
        self.assertEqual(calls, [])


class Check(unittest.TestCase):
    def test_problems(self):
        from pipeline import check
        self.assertTrue(check.problems(None)[0])
        good = {"tr_news": {"items": [{}] * 10}, "intl_news": {"items": [{}] * 10},
                "trade_data": {"exports_billion_usd": 25}, "wci": {"paragraphs": ["x"]},
                "next_week": {"days": [{}] * 6}, "charts": {"items": [{}, {}]}, "event": {"selected": {}}}
        self.assertEqual(check.problems(good)[0], [])
        bad = {**good, "tr_news": {"items": [{}] * 10}, "notices": {"tr_news": "Türkiye haberleri modelsiz, ..."}}
        self.assertTrue(check.problems(bad)[0])

    def test_fails_only_after_friday_morning(self):
        from pipeline import check
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(config, "DATA_DIR", Path(tmp)), \
                mock.patch.object(check, "live_index", return_value=[{"date": "2026-11-06"}]), \
                mock.patch("sys.argv", ["check"]):
            for now, code in ((datetime(2026, 11, 12, 22, 0, tzinfo=TR_TZ), 0),
                              (datetime(2026, 11, 13, 8, 30, tzinfo=TR_TZ), 1)):
                with mock.patch.object(check, "datetime", mock.Mock(wraps=datetime, now=lambda tz=None: now,
                                                                     combine=datetime.combine, min=datetime.min)):
                    self.assertEqual(check.main(), code)


if __name__ == "__main__":
    unittest.main()
