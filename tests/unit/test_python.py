"""Standard-library tests: no live XHS request, QR display, or dependency install."""

from __future__ import annotations

import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
LIB = ROOT / "lib"
sys.path.insert(0, str(LIB))
import fetch  # noqa: E402
import login  # noqa: E402


def valid_cookie() -> dict[str, str]:
    # Explicitly synthetic test credentials, never a real session.
    return {"a1": "test-a1", "web_session": "test-session"}


class FakeAuth:
    @classmethod
    def from_cookie(cls, cookies: dict[str, str]) -> "FakeAuth":
        assert cookies == valid_cookie()
        return cls()


class FakeApi:
    def __init__(self, auth: FakeAuth) -> None:
        self.auth = auth

    def search_some_note(
        self, keyword: str, count: int, **kwargs: object
    ) -> tuple[bool, str, list[dict[str, object]]]:
        assert count == 2
        assert kwargs == {"sort_type_choice": 1, "note_time": 2}
        return (
            True,
            "",
            [
                {
                    "id": "n1",
                    "xsec_token": "token",
                    "note_card": {
                        "title": "title",
                        "desc": "desc",
                        "user": {"nickname": "author"},
                        "interact_info": {"liked_count": "4"},
                    },
                }
            ],
        )


class FetchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix=".xhs-test-", dir=ROOT)
        self.addCleanup(self.temp.cleanup)
        self.cookie = Path(self.temp.name) / "cookie.json"
        self.cookie.write_text(json.dumps(valid_cookie()), encoding="utf-8")
        self.cookie.chmod(0o600)

    def request(self, **overrides: object) -> dict[str, object]:
        value: dict[str, object] = {
            "cookie_path": str(self.cookie),
            "vendor_dir": str(LIB),
            "keywords": ["AI", "Agent"],
            "per_keyword": 2,
            "keyword_delay_ms": 5,
        }
        value.update(overrides)
        return value

    def test_cookie_shapes_header_and_errors(self) -> None:
        self.assertEqual(fetch.read_cookie(self.cookie), valid_cookie())
        self.cookie.write_text(
            json.dumps({"cookies": valid_cookie()}), encoding="utf-8"
        )
        self.assertIn("a1=test-a1", fetch.cookie_header(fetch.read_cookie(self.cookie)))
        for value in ["not json", "[]", json.dumps({"a1": "test-a1"})]:
            self.cookie.write_text(value, encoding="utf-8")
            with self.assertRaises(fetch.XhsError) as caught:
                fetch.read_cookie(self.cookie)
            self.assertEqual(caught.exception.code, fetch.COOKIE_INVALID)
        with self.assertRaises(fetch.XhsError):
            fetch.read_cookie(Path(self.temp.name) / "missing")

    def test_search_normalizes_and_sleeps_between_keywords(self) -> None:
        sleeps: list[float] = []
        with patch.object(fetch, "load_apis", return_value=(FakeAuth, FakeApi)):
            result = fetch.search_notes(self.request(), sleep=sleeps.append)
        self.assertEqual(len(result), 2)
        self.assertEqual(sleeps, [0.005])
        self.assertEqual(result[0]["note_id"], "n1")
        self.assertEqual(result[0]["url"], "https://www.xiaohongshu.com/explore/n1")
        self.assertNotIn("token", json.dumps(result))

    def test_explicit_search_parameters_and_time_aliases(self) -> None:
        calls = []

        class ExplicitApi:
            def __init__(self, auth: FakeAuth) -> None:
                self.auth = auth

            def search_some_note(
                self, keyword: str, count: int, sort_type_choice: int, note_time: int
            ) -> tuple[bool, str, list[object]]:
                calls.append((keyword, count, sort_type_choice, note_time))
                return True, "", []

        with patch.object(fetch, "load_apis", return_value=(FakeAuth, ExplicitApi)):
            self.assertEqual(fetch.search_notes(self.request()), [])
        self.assertEqual(calls, [("AI", 2, 1, 2), ("Agent", 2, 1, 2)])

        class OlderApi(ExplicitApi):
            def search_some_note(
                self, query: str, limit: int, sort_type: int, time_range_days: int
            ) -> tuple[bool, str, list[object]]:
                calls.append((query, limit, sort_type, time_range_days))
                return True, "", []

        calls.clear()
        with patch.object(fetch, "load_apis", return_value=(FakeAuth, OlderApi)):
            fetch.search_notes(self.request(keywords=["AI"]))
        self.assertEqual(calls, [("AI", 2, 1, 2)])

        class InternalTypeError(FakeApi):
            def search_some_note(self, *args: object, **kwargs: object) -> object:
                raise TypeError("one actual request failed")

        with patch.object(fetch, "load_apis", return_value=(FakeAuth, InternalTypeError)):
            with self.assertRaises(fetch.XhsError) as caught:
                fetch.search_notes(self.request(keywords=["AI"]))
            self.assertEqual(caught.exception.code, fetch.FETCH_FAILED)

    def test_auth_and_adapter_initialization_are_not_conflated(self) -> None:
        for failure, code in [
            (ValueError("cookie is invalid"), fetch.COOKIE_INVALID),
            (RuntimeError("401 unauthorized"), fetch.COOKIE_INVALID),
            (RuntimeError("runtime helper failed"), fetch.FETCH_FAILED),
            (TypeError("constructor changed"), fetch.ADAPTER_UNAVAILABLE),
        ]:
            class FailedAuth:
                @classmethod
                def from_cookie(cls, cookies: object) -> object:
                    raise failure

            with self.subTest(failure=failure), patch.object(
                fetch, "load_apis", return_value=(FailedAuth, FakeApi)
            ):
                with self.assertRaises(fetch.XhsError) as caught:
                    fetch.search_notes(self.request(keywords=["AI"]))
                self.assertEqual(caught.exception.code, code)
        for message, code in [
            ("authentication required", fetch.COOKIE_INVALID),
            ("登录已失效", fetch.COOKIE_INVALID),
            ("461", fetch.COOKIE_INVALID),
            ("rate limited, 4610 notes allowed", fetch.FETCH_FAILED),
            ("network disconnected", fetch.FETCH_FAILED),
        ]:
            class FailedSearch(FakeApi):
                def search_some_note(self, *args: object, **kwargs: object) -> object:
                    return False, message, []

            with self.subTest(message=message), patch.object(
                fetch, "load_apis", return_value=(FakeAuth, FailedSearch)
            ):
                with self.assertRaises(fetch.XhsError) as caught:
                    fetch.search_notes(self.request(keywords=["AI"]))
                self.assertEqual(caught.exception.code, code)

    def test_bounds_before_adapter_or_cookie_access(self) -> None:
        with patch.object(fetch, "load_apis") as adapter:
            for changes in [
                {"note_time": None},
                {"note_time": False},
                {"note_time": -1},
                {"note_time": 4},
                {"note_time": 1.5},
                {"note_time": "2"},
                {"keyword_delay_ms": None},
                {"keyword_delay_ms": float("inf")},
                {"keyword_delay_ms": -1},
            ]:
                with (
                    self.subTest(changes=changes),
                    self.assertRaises(fetch.XhsError) as caught,
                ):
                    fetch.process(self.request(**changes))
                self.assertEqual(caught.exception.code, fetch.PROCESS_FAILED)
            adapter.assert_not_called()
        with patch.object(fetch, "read_cookie") as reader:
            with self.assertRaises(fetch.XhsError) as caught:
                fetch.process(
                    self.request(vendor_dir=str(self.cookie.parent / "missing"))
                )
            self.assertEqual(caught.exception.code, fetch.ADAPTER_UNAVAILABLE)
            reader.assert_not_called()

    @unittest.skipUnless(os.name == "posix", "requires POSIX file permissions")
    def test_read_cookie_rejects_group_access_or_symlink(self) -> None:
        self.cookie.chmod(0o640)
        with self.assertRaises(fetch.XhsError) as caught:
            fetch.read_cookie(self.cookie)
        self.assertEqual(caught.exception.code, fetch.COOKIE_INVALID)
        if hasattr(os, "O_NOFOLLOW"):
            self.cookie.chmod(0o600)
            link = self.cookie.with_name("cookie-link.json")
            link.symlink_to(self.cookie)
            with self.assertRaises(fetch.XhsError):
                fetch.read_cookie(link)

    def test_note_shapes_and_missing_ids(self) -> None:
        self.assertIsNone(fetch.note_row({}, "AI"))
        self.assertIsNone(fetch.note_row({"note_card": "bad"}, "AI"))
        row = fetch.note_row(
            {
                "note_id": "id",
                "noteCard": {
                    "displayTitle": "t",
                    "interactInfo": {"likedCount": 2},
                    "user": {},
                },
            },
            "AI",
        )
        self.assertEqual(row["likes"], 2)
        self.assertEqual(fetch.first_value({"a": None, "b": 1}, "a", "b"), 1)

    def test_failures_do_not_return_partial_notes(self) -> None:
        class FailedApi(FakeApi):
            def search_some_note(
                self, *args: object, **kwargs: object
            ) -> tuple[bool, str, list[object]]:
                return False, "Cookie 登录失效", []

        with patch.object(fetch, "load_apis", return_value=(FakeAuth, FailedApi)):
            with self.assertRaises(fetch.XhsError) as caught:
                fetch.search_notes(self.request())
            self.assertEqual(caught.exception.code, fetch.COOKIE_INVALID)

        class OtherFailure(FakeApi):
            def search_some_note(
                self, *args: object, **kwargs: object
            ) -> tuple[bool, str, list[object]]:
                return False, "rate limited", []

        with patch.object(fetch, "load_apis", return_value=(FakeAuth, OtherFailure)):
            with self.assertRaises(fetch.XhsError) as caught:
                fetch.search_notes(self.request())
            self.assertEqual(caught.exception.code, fetch.FETCH_FAILED)

        class ExceptionApi(FakeApi):
            def search_some_note(
                self, *args: object, **kwargs: object
            ) -> tuple[bool, str, list[object]]:
                raise RuntimeError("boom")

        with patch.object(fetch, "load_apis", return_value=(FakeAuth, ExceptionApi)):
            with self.assertRaises(fetch.XhsError):
                fetch.search_notes(self.request())

        class BadAuth:
            @classmethod
            def from_cookie(cls, value: object) -> None:
                raise ValueError("invalid")

        with patch.object(fetch, "load_apis", return_value=(BadAuth, FakeApi)):
            with self.assertRaises(fetch.XhsError):
                fetch.search_notes(self.request())

    def test_process_and_cli_protocol(self) -> None:
        self.assertEqual(fetch.process(self.request(keywords=[]))["notes"], [])
        with self.assertRaises(fetch.XhsError):
            fetch.process(self.request(keywords="AI"))
        with patch.object(fetch, "search_notes", return_value=[{"note_id": "1"}]):
            self.assertEqual(fetch.process(self.request())["notes"][0]["note_id"], "1")
        stdin = io.StringIO(json.dumps(self.request(keywords=[])))
        stdout = io.StringIO()
        with patch.object(sys, "stdin", stdin), patch.object(sys, "stdout", stdout):
            self.assertEqual(fetch.main([]), 0)
        self.assertTrue(json.loads(stdout.getvalue())["ok"])
        for source, expected in [
            ("bad", 2),
            ("[]", 2),
            (json.dumps(self.request(keywords="AI")), 2),
        ]:
            with (
                patch.object(sys, "stdin", io.StringIO(source)),
                patch.object(sys, "stdout", io.StringIO()) as output,
            ):
                self.assertEqual(fetch.main([]), expected)
                self.assertFalse(json.loads(output.getvalue())["ok"])
        with (
            patch.object(
                sys, "stdin", io.StringIO(json.dumps(self.request(keywords=[])))
            ),
            patch.object(sys, "stdout", io.StringIO()),
            patch.object(fetch, "process", side_effect=RuntimeError("boom")),
        ):
            self.assertEqual(fetch.main([]), 1)

    def test_import_path_validation(self) -> None:
        with patch.object(fetch.Path, "is_dir", return_value=False):
            with self.assertRaises(fetch.XhsError):
                fetch.add_vendor_path("/missing")
        self.assertEqual(fetch.add_vendor_path(LIB), LIB)
        fetch.add_vendor_path(LIB)  # Idempotent sys.path insertion.
        with patch.dict(sys.modules, {"apis.xhs_pc_apis": None}):
            with self.assertRaises(fetch.XhsError):
                fetch.load_apis(LIB)


class FakeLoginApi:
    result: object = "a1=test-a1; web_session=test-session"
    observed: dict[str, object] = {}

    def qrcode_login(self, **kwargs: object) -> object:
        type(self).observed = kwargs
        self.show_qrcode_image("https://qr.test")
        return self.result


class LoginTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix=".xhs-test-", dir=ROOT)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.request = {
            "vendor_dir": str(LIB),
            "cookie_path": str(self.root / "private/cookie.json"),
            "qr_path": str(self.root / "qr.png"),
        }

    def test_dict_and_string_cookie_normalization(self) -> None:
        expected = valid_cookie()
        self.assertEqual(login.normalize_cookie(expected), expected)
        self.assertEqual(login.normalize_cookie({"cookies": expected}), expected)
        self.assertEqual(login.normalize_cookie(FakeLoginApi.result), expected)
        for value in [
            None,
            "",
            "a1=only",
            {"a1": 1},
            "a1=one; a1=two; web_session=test",
            "a1=x; web_session=y\r\n",
        ]:
            with self.assertRaises(login.XhsError):
                login.normalize_cookie(value)

    def test_qr_is_saved_locally_and_cookie_is_private(self) -> None:
        calls: list[str] = []

        class Image:
            def save(self, handle, *, format: str) -> None:
                calls.append(format)
                if os.name == "posix":
                    self_mode = stat.S_IMODE(os.fstat(handle.fileno()).st_mode)
                    assert self_mode == 0o600
                handle.write(b"fake-test-image")

        with patch.dict(
            sys.modules, {"qrcode": type("Module", (), {"make": lambda url: Image()})}
        ):
            result = login.login(self.request, FakeLoginApi)
        self.assertEqual(result, {"ok": True})
        self.assertEqual(calls, ["PNG"])
        self.assertFalse(FakeLoginApi.observed["show_in_terminal"])
        cookie = Path(self.request["cookie_path"])
        qr = Path(self.request["qr_path"])
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(cookie.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(qr.stat().st_mode), 0o600)
        self.assertEqual(qr.read_bytes(), b"fake-test-image")
        self.assertEqual(fetch.read_cookie(cookie), valid_cookie())
        self.assertEqual(list(qr.parent.glob(".qr.png.*")), [])
        self.assertEqual(list(cookie.parent.glob(".cookie.json.*")), [])

    def test_dict_login_and_qr_import_failure(self) -> None:
        class DictApi(FakeLoginApi):
            result = valid_cookie()

        with patch.dict(
            sys.modules,
            {
                "qrcode": type(
                    "Module",
                    (),
                    {"make": lambda url: (_ for _ in ()).throw(RuntimeError("no qr"))},
                )
            },
        ):
            with self.assertRaises(login.XhsError):
                login.login(self.request, DictApi)

        class NoQrApi(FakeLoginApi):
            def qrcode_login(self, **kwargs: object) -> object:
                return self.result

        with patch.dict(sys.modules, {"qrcode": None}):
            with self.assertRaises(login.XhsError) as caught:
                login.login(self.request, NoQrApi)
            self.assertEqual(caught.exception.code, login.ADAPTER_UNAVAILABLE)
        with patch.dict(sys.modules, {"qrcode": object()}):
            self.assertTrue(login.login(self.request, NoQrApi)["ok"])
            self.assertEqual(
                fetch.read_cookie(self.request["cookie_path"]), valid_cookie()
            )

    def test_login_cli_and_error_mapping(self) -> None:
        with (
            patch.object(sys, "stdin", io.StringIO(json.dumps(self.request))),
            patch.object(sys, "stdout", io.StringIO()) as output,
            patch.object(login, "process", return_value={"ok": True}),
        ):
            self.assertEqual(login.main([]), 0)
            self.assertTrue(json.loads(output.getvalue())["ok"])
        for source, code in [("bad", 2), ("[]", 2)]:
            with (
                patch.object(sys, "stdin", io.StringIO(source)),
                patch.object(sys, "stdout", io.StringIO()),
            ):
                self.assertEqual(login.main([]), code)
        with (
            patch.object(sys, "stdin", io.StringIO(json.dumps(self.request))),
            patch.object(sys, "stdout", io.StringIO()),
            patch.object(login, "process", side_effect=RuntimeError("boom")),
        ):
            self.assertEqual(login.main([]), 1)
        with self.assertRaises(login.XhsError):
            login.process([])


if __name__ == "__main__":
    unittest.main()
