import asyncio
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import py_modules.library_match as library_match
import py_modules.metadata as metadata
from main import Plugin
from py_modules.backups import MatchBackups
from py_modules.heroic import FLATPAK_CACHE
from py_modules.metadata import RateLimited, cooldown_remaining
from py_modules.storage import Storage


def http_error(code, retry=None):
    headers = {"Retry-After": retry} if retry is not None else {}
    return urllib.error.HTTPError("https://store.steampowered.com/x", code, "error", headers, None)


class RateLimitTests(unittest.TestCase):
    def setUp(self):
        metadata._COOLDOWN.clear()
        self.addCleanup(metadata._COOLDOWN.clear)

    def test_429_pauses_the_host_and_fails_fast_until_the_cooldown_ends(self):
        with mock.patch("urllib.request.urlopen", side_effect=http_error(429, "120")) as urlopen:
            with self.assertRaises(RateLimited) as raised:
                metadata.search_steam_store("Hades")
            self.assertEqual(raised.exception.seconds, 120)
            self.assertEqual(str(raised.exception), "Steam is limiting requests. Try again in a few minutes.")
            self.assertIsInstance(raised.exception, urllib.error.URLError)
            self.assertGreater(cooldown_remaining(), 110)
            with self.assertRaises(RateLimited):
                metadata.search_steam_store("Hades")
            self.assertEqual(urlopen.call_count, 1)
            # Other hosts keep working.
            self.assertEqual(cooldown_remaining("www.protondb.com"), 0)

    def test_retry_after_is_bounded_and_503_needs_the_header(self):
        for value, expected in (("99999", 300), ("1", 5), (None, 60), ("soon", 60), ("nan", 60)):
            metadata._COOLDOWN.clear()
            with mock.patch("urllib.request.urlopen", side_effect=http_error(429, value)):
                with self.assertRaises(RateLimited) as raised:
                    metadata.search_steam_store("Hades")
            self.assertEqual(raised.exception.seconds, expected, value)
        metadata._COOLDOWN.clear()
        with mock.patch("urllib.request.urlopen", side_effect=http_error(503)):
            with self.assertRaises(urllib.error.HTTPError) as raised:
                metadata.search_steam_store("Hades")
            self.assertNotIsInstance(raised.exception, RateLimited)
            raised.exception.close()
        self.assertEqual(cooldown_remaining(), 0)
        with mock.patch("urllib.request.urlopen", side_effect=http_error(503, "Wed, 21 Oct 2099 07:28:00 GMT")):
            with self.assertRaises(RateLimited) as raised:
                metadata.search_steam_store("Hades")
            self.assertEqual(raised.exception.seconds, 300)

    def test_strict_metadata_raises_a_secondary_rate_limit(self):
        details = {"1": {"success": True, "data": {"name": "Game", "developers": ["Studio"]}}}

        def fetch(url):
            if "appdetails" in url:
                return details
            raise RateLimited("api.steampowered.com", 30)

        with mock.patch("py_modules.metadata._http_get_json", side_effect=fetch):
            self.assertEqual(metadata.fetch_steam_metadata(1)["reviews"], None)
            with self.assertRaises(RateLimited):
                metadata.fetch_steam_metadata(1, strict=True)
            self.assertEqual(metadata.fetch_app_basics(1), {"developers": ["Studio"], "releaseYear": None})


class LibraryFixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = self.root / FLATPAK_CACHE
        self.cache.mkdir(parents=True)
        env = mock.patch.dict(os.environ, {"DECKY_USER_HOME": str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        self.plugin = Plugin(db_path=self.root / "plugin.db")
        self.addCleanup(lambda: asyncio.run(self.plugin._unload()))
        metadata._COOLDOWN.clear()
        self.addCleanup(metadata._COOLDOWN.clear)

    def library(self, *rows):
        (self.cache / "legendary_library.json").write_text(json.dumps({"library": list(rows)}))

    def patch(self, target, **kwargs):
        patcher = mock.patch(target, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()


PREY = [{"steamAppId": 3970, "title": "Prey"}, {"steamAppId": 480490, "title": "Prey"}]
BASICS = {3970: {"developers": ["Human Head Studios"], "releaseYear": 2006},
          480490: {"developers": ["Arkane Studios"], "releaseYear": 2017}}


class EnrichmentTests(LibraryFixture):
    def test_ambiguous_match_accepts_only_a_developer_confirmed_candidate(self):
        self.library(
            {"title": "Prey", "app_name": "prey", "developer": "Arkane Studios", "release_date": "2017-05-05"},
            {"title": "Prey", "app_name": "year-only", "release_date": "2017-05-05"},
            {"title": "Prey", "app_name": "no-evidence"},
        )
        self.patch("main.search_steam_store", return_value=PREY)
        basics = self.patch("main.fetch_app_basics", side_effect=lambda app_id: BASICS[app_id])
        self.patch("main.fetch_steam_metadata", return_value=None)
        result = asyncio.run(self.plugin.match_game("legendary:prey"))
        self.assertEqual(result["mapping"]["matchSource"], "auto")
        self.assertEqual(result["mapping"]["steamAppId"], 480490)
        self.assertIn("Developer matches", result["candidates"][0]["reasons"])
        self.assertEqual(basics.call_count, 2)

        result = asyncio.run(self.plugin.match_game("legendary:year-only"))
        self.assertEqual(result["mapping"]["matchSource"], "ambiguous")
        self.assertEqual(result["candidates"][0]["developers"], ["Arkane Studios"])
        self.assertEqual(basics.call_count, 2, "cached for a day")

        result = asyncio.run(self.plugin.match_game("legendary:no-evidence"))
        self.assertEqual(result["mapping"]["matchSource"], "ambiguous")
        self.assertEqual(result["candidates"][0]["developers"], [])

    def test_a_failed_lookup_keeps_the_ambiguous_decision_except_in_the_background(self):
        self.library({"title": "Prey", "app_name": "prey", "developer": "Arkane Studios"})
        self.patch("main.search_steam_store", return_value=PREY)
        self.patch("main.fetch_app_basics", side_effect=RateLimited("store.steampowered.com", 30))
        result = asyncio.run(self.plugin.match_game("legendary:prey"))
        self.assertEqual(result["mapping"]["matchSource"], "ambiguous")
        with self.assertRaises(RateLimited):
            self.plugin._match_game_sync("legendary:prey", force=True, background=True)


class LibraryMatchTests(LibraryFixture):
    def setUp(self):
        super().setUp()
        self.patch("py_modules.library_match.PACE_SECONDS", new=0)
        self.library(
            {"title": "Hades", "app_name": "hades", "is_installed": True},
            {"title": "Prey", "app_name": "prey"},
            {"title": "Offline Game", "app_name": "offline"},
            {"title": "Limited", "app_name": "limited"},
        )
        self.limited_once = True

        def search(query):
            if query == "Offline Game":
                raise urllib.error.URLError("offline")
            if query == "Limited" and self.limited_once:
                self.limited_once = False
                raise RateLimited("store.steampowered.com", 0.05)
            return {"Hades": [{"steamAppId": 1145360, "title": "Hades"}],
                    "Prey": PREY, "Limited": [{"steamAppId": 7, "title": "Limited"}]}[query]

        self.search = self.patch("main.search_steam_store", side_effect=search)
        self.patch("main.fetch_app_basics", side_effect=lambda app_id: BASICS[app_id])
        self.details = self.patch("main.fetch_steam_metadata",
                                  side_effect=lambda app_id, strict=False: {"steamAppId": app_id, "title": str(app_id)})

    def run_job(self):
        state = asyncio.run(self.plugin.start_library_match())
        job = self.plugin._library_match()
        deadline = time.monotonic() + 10
        while job.running and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(job.running)
        return state["id"]

    def status(self, job_id, cursor=0):
        return asyncio.run(self.plugin.library_match_status(job_id, cursor))

    def test_match_job_backs_up_without_any_status_poll(self):
        self.run_job()
        backups = MatchBackups(self.root).list()["backups"]
        self.assertEqual([b["auto"] for b in backups], [2])

    def test_foreground_matches_schedule_backups_only_when_the_decision_changes(self):
        async def check():
            for method, key, count in ((self.plugin.match_game, "legendary:hades", 1),
                                       (self.plugin.get_game_metadata, "legendary:limited", 2)):
                await method(key)
                self.assertTrue(self.plugin._match_backup_due)
                await self.plugin._flush_match_backup()
                self.assertEqual(MatchBackups(self.root).list()["backups"][0]["auto"], count)
                await method(key)
                self.assertFalse(self.plugin._match_backup_due)

        self.limited_once = False
        asyncio.run(check())

    def test_matches_then_fetches_details_and_reports_changes_once(self):
        job_id = self.run_job()
        status = self.status(job_id)
        self.assertEqual(status["status"], "done")
        self.assertEqual((status["matched"], status["review"], status["failed"], status["details"]), (2, 1, 1, 2))
        self.assertEqual(status["phase"], "details")
        self.assertEqual(set(status["mappings"]), {"legendary:hades", "legendary:prey", "legendary:limited"})
        self.assertEqual(status["mappings"]["legendary:prey"]["matchSource"], "ambiguous")
        self.assertEqual(set(status["metadataSummaries"]), {"1145360", "7"})
        self.assertEqual(self.details.call_count, 2)
        self.assertTrue(all(call.kwargs.get("strict") for call in self.details.call_args_list))
        self.assertIn("2 matched, 1 need review, 2 with Steam details, 1 failed", status["message"])
        later = self.status(job_id, status["cursor"])
        self.assertEqual(later["mappings"], {})
        self.assertEqual(self.status("old-job", status["cursor"])["mappings"].keys(), status["mappings"].keys())

        # Starting again retries only what is still unknown.
        self.search.reset_mock()
        status = self.status(self.run_job())
        self.assertEqual([call.args[0] for call in self.search.call_args_list], ["Offline Game"])
        self.assertEqual((status["matched"], status["review"], status["failed"], status["details"]), (0, 0, 1, 0))
        self.assertEqual(self.details.call_count, 2)

    def test_cancel_stops_between_games_and_unload_stops_the_thread(self):
        def slow(query):
            time.sleep(0.05)
            return []

        self.search.side_effect = slow
        state = asyncio.run(self.plugin.start_library_match())
        self.assertEqual(asyncio.run(self.plugin.start_library_match())["id"], state["id"])
        asyncio.run(self.plugin.cancel_library_match())
        job = self.plugin._library_match()
        job.close(5)
        status = self.status(state["id"])
        self.assertEqual(status["status"], "cancelled")
        self.assertLess(status["done"], 4)
        self.assertIn("Start again to resume", status["message"])

    def test_waits_out_rate_limits_and_stops_when_steam_is_unreachable(self):
        waits = []
        real_wait = library_match.LibraryMatch._wait

        def wait(job, stop, seconds):
            waits.append(seconds)
            return real_wait(job, stop, 0.01)

        self.patch("py_modules.library_match.LibraryMatch._wait", new=wait)
        self.search.side_effect = RateLimited("store.steampowered.com", 45)
        status = self.status(self.run_job())
        # Three waits per game, then the game is skipped.
        self.assertEqual(waits, [45] * 3 * 4)
        self.assertEqual(status["failed"], 4)
        self.assertEqual(status["status"], "done")

        self.library(*({"title": f"Game {i}", "app_name": f"g{i}"} for i in range(8)))
        self.search.side_effect = urllib.error.URLError("offline")
        status = self.status(self.run_job())
        self.assertEqual(status["status"], "failed")
        self.assertEqual(status["failed"], library_match.MAX_FAILURES)
        self.assertIn("unreachable", status["message"])

    def test_rejects_malformed_status_requests(self):
        with self.assertRaises(ValueError):
            asyncio.run(self.plugin.library_match_status("id", "0"))

    def test_rematch_review_resets_only_ambiguous_and_unmatched(self):
        storage = self.plugin._get_storage()
        storage.save_auto_match("legendary:hades", 1145360, "auto", 0.94, "Hades", [])
        storage.record_shortcut_id("legendary:prey", 12345, True)
        storage.save_auto_match("legendary:prey", None, "ambiguous", 0.94, None, [])
        storage.save_auto_match("legendary:offline", None, "unmatched", 0.0, None, [])
        storage.save_manual_match("legendary:limited", 7, "Limited")
        self.search.side_effect = lambda q: {"Prey": [{"steamAppId": 480490, "title": "Prey"}], "Offline Game": []}[q]
        res = asyncio.run(self.plugin.rematch_review())
        self.assertEqual(res["count"], 2)
        job = self.plugin._library_match()
        deadline = time.monotonic() + 10
        while job.running and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(job.running)
        self.assertEqual(storage.get_mapping("legendary:hades")["matchSource"], "auto")
        self.assertEqual(storage.get_mapping("legendary:limited")["matchSource"], "manual")
        self.assertEqual(storage.get_mapping("legendary:prey")["shortcutId"], 12345)
        self.assertTrue(storage.get_mapping("legendary:prey")["managedByPlugin"])
        self.assertEqual(storage.get_mapping("legendary:prey")["steamAppId"], 480490)
        self.assertEqual(storage.get_mapping("legendary:offline")["matchSource"], "unmatched")

    def test_rematch_refreshes_cached_miss_and_limits_both_phases_to_review_games(self):
        storage = self.plugin._get_storage()
        storage.put_search_cache("v2:prey", [])
        storage.save_auto_match("legendary:prey", None, "unmatched", 0, None, [])
        storage.save_auto_match("legendary:gone", None, "unmatched", 0, None, [])
        storage.save_manual_match("legendary:limited", 7, "Limited")
        storage.save_auto_match("legendary:offline", None, "unmatched", 0, None, [])
        storage.set_skip_sync(["legendary:offline"], True)
        self.search.side_effect = lambda q: [{"steamAppId": 480490, "title": "Prey"}]
        res = asyncio.run(self.plugin.rematch_review())
        self.assertEqual(res["count"], 1)
        self.plugin._library_match()._thread.join(5)
        self.assertEqual(self.status(res["job"]["id"])["status"], "done")
        self.search.assert_called_once_with("Prey")
        self.assertEqual(storage.get_search_cache("v2:prey")[0]["steamAppId"], 480490)
        self.assertEqual([c.args[0] for c in self.details.call_args_list], [480490])
        self.assertIsNone(storage.get_mapping("legendary:hades"))
        self.assertEqual(storage.get_mapping("legendary:gone")["matchSource"], "unmatched")

    def test_rematch_refreshes_a_search_once_across_rate_limit_retries(self):
        self.library({"title": "Prey", "app_name": "prey", "developer": "Arkane Studios",
                      "release_date": "2017-05-05"})
        storage = self.plugin._get_storage()
        storage.save_auto_match("legendary:prey", None, "ambiguous", 0.8, None, PREY)
        storage.put_search_cache("v2:prey", [])
        self.search.side_effect = lambda q: PREY
        limited = [True]

        def basics(app_id):
            if limited[0]:
                limited[0] = False
                raise RateLimited("store.steampowered.com", 0.01)
            return BASICS[app_id]

        self.patch("main.fetch_app_basics", side_effect=basics)
        res = asyncio.run(self.plugin.rematch_review())
        self.plugin._library_match()._thread.join(5)
        self.assertEqual(self.status(res["job"]["id"])["status"], "done")
        self.search.assert_called_once_with("Prey")
        self.assertEqual(storage.get_mapping("legendary:prey")["steamAppId"], 480490)

        # The next job refreshes again.
        storage.save_auto_match("legendary:prey", None, "ambiguous", 0.8, None, PREY)
        res = asyncio.run(self.plugin.rematch_review())
        self.plugin._library_match()._thread.join(5)
        self.assertEqual(self.search.call_count, 2)

    def test_background_match_of_a_decided_game_fetches_no_details(self):
        storage = self.plugin._get_storage()
        storage.save_manual_match("legendary:limited", 7, "Limited")
        storage.save_auto_match("legendary:hades", 1145360, "auto", 1.0, "Hades", [])
        for key in ("legendary:limited", "legendary:hades"):
            result = self.plugin._match_game_sync(key, background=True)
            self.assertIsNone(result["metadata"])
        self.details.assert_not_called()
        self.search.assert_not_called()
        self.assertIsNotNone(self.plugin._match_game_sync("legendary:limited")["metadata"])

    def test_worker_that_outlives_unload_writes_no_backup_or_database(self):
        entered, release = threading.Event(), threading.Event()

        def slow_search(query):
            entered.set()
            release.wait(5)
            return [{"steamAppId": 1145360, "title": "Hades"}]

        self.search.side_effect = slow_search
        asyncio.run(self.plugin.start_library_match())
        job = self.plugin._library_match()
        self.assertTrue(entered.wait(5))
        job.close(0.01)
        self.assertTrue(job.running)
        self.plugin._get_storage().close(final=True)
        release.set()
        job._thread.join(5)
        self.assertFalse(job.running)
        self.assertEqual(MatchBackups(self.root).list()["backups"], [])
        with self.assertRaises(sqlite3.ProgrammingError):
            self.plugin._get_storage().get_mapping("legendary:hades")
        reopened = Storage(self.root / "plugin.db")
        self.addCleanup(reopened.close)
        self.assertIsNone(reopened.get_mapping("legendary:hades"))

    def test_cancel_during_last_rematch_preserves_candidates_and_reports_stopped(self):
        storage = self.plugin._get_storage()
        key = "legendary:prey"
        before = storage.save_auto_match(key, None, "ambiguous", 0.8, None, PREY)
        storage.put_search_cache("v2:prey", PREY)
        entered, release = threading.Event(), threading.Event()

        def slow_search(_):
            entered.set()
            release.wait(5)
            return []

        self.search.side_effect = slow_search
        res = asyncio.run(self.plugin.rematch_review())
        try:
            self.assertTrue(entered.wait(5))
            asyncio.run(self.plugin.cancel_library_match())
        finally:
            release.set()
        self.plugin._match_job._thread.join(5)
        status = self.status(res["job"]["id"])
        self.assertEqual(status["status"], "cancelled")
        self.assertEqual(status["failed"], 0)
        self.assertEqual(status["mappings"], {})
        self.assertEqual(storage.get_mapping(key), before)
        self.assertEqual(storage.get_search_cache("v2:prey"), PREY)

    def test_stop_during_candidate_enrichment_preserves_the_review_decision(self):
        self.library({"title": "Prey", "app_name": "prey", "developer": "Arkane Studios",
                      "release_date": "2017-05-05"})
        storage = self.plugin._get_storage()
        key = "legendary:prey"
        before = storage.save_auto_match(key, None, "ambiguous", 0.8, None, PREY)

        def basics(app_id):
            if app_id == 480490:
                self.plugin._match_job.cancel()
            return BASICS[app_id]

        self.patch("main.fetch_app_basics", side_effect=basics)
        res = asyncio.run(self.plugin.rematch_review())
        self.plugin._match_job._thread.join(5)
        self.assertEqual(self.status(res["job"]["id"])["status"], "cancelled")
        self.assertEqual(storage.get_mapping(key), before)

    def test_invalid_rematch_responses_preserve_candidates_and_search_cache(self):
        storage = self.plugin._get_storage()
        key = "legendary:prey"
        before = storage.save_auto_match(key, None, "ambiguous", 0.8, None, PREY)
        storage.put_search_cache("v2:prey", PREY)
        self.search.side_effect = metadata.search_steam_store
        for payload in ({"success": False}, {"success": False, "items": []}, None,
                        {"items": {}}, {"items": [{"type": "app", "name": "Missing ID"}]}):
            with self.subTest(payload=payload), mock.patch("py_modules.metadata._http_get_json", return_value=payload):
                res = asyncio.run(self.plugin.rematch_review())
                self.plugin._match_job._thread.join(5)
                self.assertEqual(self.status(res["job"]["id"])["failed"], 1)
                self.assertEqual(storage.get_mapping(key), before)
                self.assertEqual(storage.get_search_cache("v2:prey"), PREY)
        with mock.patch("py_modules.metadata._http_get_json", return_value={"total": 0, "items": []}):
            res = asyncio.run(self.plugin.rematch_review())
            self.plugin._match_job._thread.join(5)
            self.assertEqual(self.status(res["job"]["id"])["failed"], 0)
            self.assertEqual(storage.get_mapping(key)["matchSource"], "unmatched")
            self.assertEqual(storage.get_search_cache("v2:prey"), [])

    def test_offline_rematch_preserves_review_candidates(self):
        storage = self.plugin._get_storage()
        before = storage.save_auto_match("legendary:offline", None, "ambiguous", 0.8, None, PREY)
        res = asyncio.run(self.plugin.rematch_review())
        self.plugin._library_match()._thread.join(5)
        self.assertEqual(self.status(res["job"]["id"])["failed"], 1)
        self.assertEqual(storage.get_mapping("legendary:offline"), before)

    def test_skip_during_rematch_preserves_review_candidates(self):
        key = "legendary:prey"
        storage = self.plugin._get_storage()
        storage.save_auto_match(key, None, "ambiguous", 0.8, None, PREY)

        def skip_during_search(_):
            storage.set_skip_sync([key], True)
            return [PREY[1]]

        self.search.side_effect = skip_during_search
        res = asyncio.run(self.plugin.rematch_review())
        self.plugin._match_job._thread.join(5)
        state = self.status(res["job"]["id"])
        self.assertEqual((state["status"], state["failed"], state["matched"]), ("done", 0, 0))
        saved = storage.get_mapping(key)
        self.assertTrue(saved["skipSync"])
        self.assertEqual(saved["matchSource"], "ambiguous")
        self.assertEqual(saved["candidates"], PREY)
        self.details.assert_not_called()

    def test_rematch_rechecks_exclusions_during_details(self):
        storage = self.plugin._get_storage()
        keys = ["legendary:hades", "legendary:prey", "legendary:limited"]
        for key in keys:
            storage.save_auto_match(key, None, "unmatched", 0, None, [])

        def search(query):
            if query == "Prey":
                storage.set_skip_sync(["legendary:limited"], True)
            return [{"title": query, "steamAppId": {"Hades": 1, "Limited": 2, "Prey": 3}[query]}]

        def details(app_id, strict=False):
            storage.set_skip_sync(["legendary:prey"], True)
            return {"steamAppId": app_id, "title": "Hades"}

        self.search.side_effect = search
        self.details.side_effect = details
        res = asyncio.run(self.plugin.rematch_review())
        self.plugin._match_job._thread.join(5)
        state = self.status(res["job"]["id"])
        self.assertEqual((state["status"], state["total"], state["details"]), ("done", 2, 1))
        self.details.assert_called_once_with(1, strict=True)

    def test_skip_sync_persists_across_match_saves_and_skips_rematch(self):
        storage = self.plugin._get_storage()
        storage.save_auto_match("legendary:prey", None, "ambiguous", 0.5, None, [])
        updated = asyncio.run(self.plugin.set_skip_sync(["legendary:prey"], True))
        self.assertTrue(updated["mappings"]["legendary:prey"]["skipSync"])
        # Saving a manual or auto match must keep skipSync intact.
        saved = storage.save_manual_match("legendary:prey", 480490, "Prey")
        self.assertTrue(saved["skipSync"])
        # Resetting review rows ignores skipped items.
        storage.save_auto_match("legendary:offline", None, "unmatched", 0.0, None, [])
        self.assertEqual(storage.reset_review_matches(), 1)
        self.assertNotIn("legendary:prey", self.plugin._unmatched_keys())
        # Can be re-enabled anytime.
        cleared = asyncio.run(self.plugin.set_skip_sync(["legendary:prey"], False))
        self.assertFalse(cleared["mappings"]["legendary:prey"]["skipSync"])


if __name__ == "__main__":
    unittest.main()
