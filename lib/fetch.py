"""Read one JSON request from stdin and return a structured search response.

Only load the operator-supplied adapter. Never install or download one here.
"""

from __future__ import annotations

import argparse
from collections.abc import Callable, Mapping
from contextlib import contextmanager, redirect_stderr, redirect_stdout
import inspect
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
import time
from typing import Any, TypeAlias

JSON: TypeAlias = dict[str, Any]
ADAPTER_UNAVAILABLE = "ADAPTER_UNAVAILABLE"
COOKIE_INVALID = "COOKIE_INVALID"
FETCH_FAILED = "FETCH_FAILED"
LOGIN_FAILED = "LOGIN_FAILED"
PROCESS_FAILED = "PROCESS_FAILED"
MESSAGES = {
    ADAPTER_UNAVAILABLE: "小红书适配器未配置或依赖不可用。",
    COOKIE_INVALID: "本地 Cookie 缺失、失效或权限不正确。",
    FETCH_FAILED: "小红书笔记获取失败。",
    LOGIN_FAILED: "扫码登录未完成，或无法保存本地登录文件。",
    PROCESS_FAILED: "请求无效或子进程执行失败。",
}
COOKIE_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
NOTE_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")


class XhsError(RuntimeError):
    """Fixed outward messages keep adapter diagnostics and paths private."""

    def __init__(self, code: str) -> None:
        super().__init__(MESSAGES[code])
        self.code = code


def error_response(code: str) -> JSON:
    return {"ok": False, "error": {"code": code, "message": MESSAGES[code]}}


@contextmanager
def quiet_adapter():
    # Discard rather than accumulate diagnostics that may include credentials.
    with open(os.devnull, "w", encoding="utf-8") as quiet:
        with redirect_stdout(quiet), redirect_stderr(quiet):
            yield


def validate_cookies(cookies: Any, code: str) -> dict[str, str]:
    if not isinstance(cookies, Mapping) or any(
        not isinstance(key, str)
        or not COOKIE_NAME.fullmatch(key)
        or not isinstance(value, str)
        or any(ord(char) < 32 or ord(char) == 127 or char == ";" for char in value)
        for key, value in cookies.items()
    ):
        raise XhsError(code)
    if not cookies.get("a1") or not cookies.get("web_session"):
        raise XhsError(code)
    return dict(cookies)


def read_cookie(path: str | Path) -> dict[str, str]:
    """Accept a private, regular JSON file; never print its name or contents."""
    cookie_path = Path(path).expanduser()
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        with os.fdopen(os.open(cookie_path, flags), "r", encoding="utf-8") as handle:
            metadata = os.fstat(handle.fileno())
            if (
                not stat.S_ISREG(metadata.st_mode)
                or metadata.st_size > 256 * 1024
                or (
                    os.name == "posix"
                    and (metadata.st_mode & 0o077 or metadata.st_uid != os.geteuid())
                )
            ):
                raise XhsError(COOKIE_INVALID)
            value = json.load(handle)
    except (OSError, ValueError) as exc:
        raise XhsError(COOKIE_INVALID) from exc
    cookies = value.get("cookies", value) if isinstance(value, Mapping) else None
    return validate_cookies(cookies, COOKIE_INVALID)


def cookie_header(cookies: Mapping[str, str]) -> str:
    return "; ".join(f"{key}={value}" for key, value in cookies.items())


def add_vendor_path(vendor_dir: str | Path, *modules: str) -> Path:
    vendor = Path(vendor_dir).expanduser().resolve()
    if not vendor.is_dir() or any(
        not (vendor / module).is_file() for module in modules
    ):
        raise XhsError(ADAPTER_UNAVAILABLE)
    if str(vendor) not in sys.path:
        sys.path.insert(0, str(vendor))
    return vendor


def load_apis(vendor_dir: str | Path) -> tuple[type[Any], type[Any]]:
    add_vendor_path(vendor_dir, "apis/xhs_pc_apis.py", "xhs_utils/xhs_pc/auth.py")
    try:
        from apis.xhs_pc_apis import XHS_Apis
        from xhs_utils.xhs_pc.auth import XHSPcAuth
    except ImportError as exc:
        raise XhsError(ADAPTER_UNAVAILABLE) from exc
    return XHSPcAuth, XHS_Apis


def first_value(mapping: Mapping[str, Any], *keys: str, default: Any = "") -> Any:
    for key in keys:
        value = mapping.get(key)
        if value is not None:
            return value
    return default


def cover_url(raw: Mapping[str, Any]) -> str:
    """Return the first usable cover image URL, or an empty string."""
    candidates: list[Any] = []
    cover = raw.get("cover")
    if isinstance(cover, Mapping):
        candidates.append(cover.get("url_default"))
        candidates.append(cover.get("urlDefault"))
        candidates.append(cover.get("url"))
        candidates.append(cover.get("url_pre"))
    elif isinstance(cover, str):
        candidates.append(cover)
    for key in ("image_list", "imageList", "images"):
        items = raw.get(key)
        if not isinstance(items, (list, tuple)):
            continue
        for item in items:
            if isinstance(item, Mapping):
                candidates.append(first_value(item, "url_default", "urlDefault", "url"))
            elif isinstance(item, str):
                candidates.append(item)
            break
    for candidate in candidates:
        if isinstance(candidate, str) and candidate.strip().lower().startswith(("http://", "https://")):
            return candidate.strip()
    return ""


def scalar(value: Any) -> int | float | str:
    if isinstance(value, str) or type(value) is int:
        return value
    return value if type(value) is float and math.isfinite(value) else 0


def note_row(item: Mapping[str, Any], keyword: str) -> JSON | None:
    """Project metadata and a public URL, never an access-token-bearing URL."""
    raw = item.get("note_card", item.get("noteCard", item))
    if not isinstance(raw, Mapping):
        return None
    note_id = first_value(
        item, "id", "note_id", default=first_value(raw, "note_id", "noteId", "id")
    )
    if not isinstance(note_id, str) or not NOTE_ID.fullmatch(note_id):
        return None
    user = raw.get("user") if isinstance(raw.get("user"), Mapping) else {}
    interactions = raw.get("interact_info", raw.get("interactInfo", {}))
    if not isinstance(interactions, Mapping):
        interactions = {}
    return {
        "note_id": note_id,
        "title": str(first_value(raw, "title", "display_title", "displayTitle")),
        "desc": str(first_value(raw, "desc", "description")),
        "url": f"https://www.xiaohongshu.com/explore/{note_id}",
        "author": str(first_value(user, "nickname", "nick_name", "name")),
        "likes": scalar(
            first_value(interactions, "liked_count", "likedCount", default=0)
        ),
        "time": scalar(
            first_value(raw, "time", "last_update_time", "lastUpdateTime", default=0)
        ),
        "keyword": keyword,
        "cover": cover_url(raw),
    }


def search_options(request: Mapping[str, Any]) -> tuple[int, int | float]:
    note_time = request.get("note_time", 2)
    delay = request.get("keyword_delay_ms", 2000)
    if type(note_time) is not int or not 0 <= note_time <= 3:
        raise XhsError(PROCESS_FAILED)
    if type(delay) not in (int, float) or not 0 <= delay <= 2_147_483_647:
        raise XhsError(PROCESS_FAILED)
    return note_time, delay


AUTH_ERROR_CODES = frozenset({401, 403, 461, 300012})
AUTH_ERROR_MARKERS = (
    "cookie",
    "登录",
    "登陆",
    "未登录",
    "unauthorized",
    "unauthenticated",
    "authentication",
)
PARAMETER_ALIASES = {
    "keyword": ("keyword", "query"),
    "count": ("count", "per_keyword", "limit"),
    "sort_type": ("sort_type_choice", "sort_type", "sortType"),
    "note_time": ("note_time", "note_time_days", "time_range", "time_range_days"),
}


def is_auth_error(error: object = None, message: object = "") -> bool:
    """Recognize explicit upstream auth signals, not arbitrary fetch failures."""
    if isinstance(error, Mapping):
        code = error.get("code", error.get("status"))
        if code in AUTH_ERROR_CODES or str(code) in {str(value) for value in AUTH_ERROR_CODES}:
            return True
        if error.get("kind") == "auth" or error.get("error_kind") == "auth":
            return True
        return is_auth_error(message=error.get("message", message))
    if error is not None:
        code = getattr(error, "status_code", getattr(error, "status", None))
        if code in AUTH_ERROR_CODES or str(code) in {str(value) for value in AUTH_ERROR_CODES}:
            return True
        if getattr(error, "kind", getattr(error, "error_kind", None)) == "auth":
            return True
        return is_auth_error(message=str(error))
    # Older adapters only expose prose. Keep this fallback deliberately narrow.
    text = str(message).casefold()
    return any(marker in text for marker in AUTH_ERROR_MARKERS) or any(
        re.search(rf"(?<![0-9]){code}(?![0-9])", text) for code in AUTH_ERROR_CODES
    )


def create_api(auth_class: type, api_class: type, cookie: dict[str, str]):
    """Keep authentication, missing adapter and initialization failures distinct."""
    try:
        auth = auth_class.from_cookie(cookie)
    except (TypeError, AttributeError) as exc:
        raise XhsError(ADAPTER_UNAVAILABLE) from exc
    except Exception as exc:
        if isinstance(exc, ValueError) or is_auth_error(exc):
            raise XhsError(COOKIE_INVALID) from exc
        raise XhsError(FETCH_FAILED) from exc
    try:
        return api_class(auth)
    except (TypeError, AttributeError) as exc:
        raise XhsError(ADAPTER_UNAVAILABLE) from exc
    except Exception as exc:
        if is_auth_error(exc):
            raise XhsError(COOKIE_INVALID) from exc
        raise XhsError(FETCH_FAILED) from exc


def search_some_note(api: object, keyword: str, request: Mapping[str, Any], note_time: int):
    """Bind canonical parameters by name for current and older Spider_XHS APIs.

    Inspect before calling: never retry a TypeError from inside a live request.
    """
    method = getattr(api, "search_some_note", None)
    if not callable(method):
        raise XhsError(ADAPTER_UNAVAILABLE)
    try:
        parameters = inspect.signature(method).parameters
    except (TypeError, ValueError) as exc:
        raise XhsError(ADAPTER_UNAVAILABLE) from exc
    if any(parameter.kind == inspect.Parameter.VAR_KEYWORD for parameter in parameters.values()):
        return method(
            keyword,
            int(request.get("per_keyword", 12)),
            sort_type_choice=int(request.get("sort_type", 1)),
            note_time=note_time,
        )
    values = {
        "keyword": keyword,
        "count": int(request.get("per_keyword", 12)),
        "sort_type": int(request.get("sort_type", 1)),
        "note_time": note_time,
    }
    args: list[Any] = []
    kwargs: dict[str, Any] = {}
    for name, parameter in parameters.items():
        if parameter.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD):
            continue
        source = next((key for key, aliases in PARAMETER_ALIASES.items() if name in aliases), None)
        if source is None:
            if parameter.default is inspect.Parameter.empty:
                raise XhsError(ADAPTER_UNAVAILABLE)
            continue
        if parameter.kind == inspect.Parameter.POSITIONAL_ONLY:
            args.append(values[source])
        else:
            kwargs[name] = values[source]
    return method(*args, **kwargs)


def search_notes(
    request: Mapping[str, Any],
    *,
    sleep: Callable[[float], None] = time.sleep,
) -> list[JSON]:
    note_time, delay = search_options(request)
    auth_class, api_class = load_apis(str(request["vendor_dir"]))
    cookie = read_cookie(str(request["cookie_path"]))
    api = create_api(auth_class, api_class, cookie)
    notes: list[JSON] = []
    keywords = request["keywords"]
    for index, keyword in enumerate(keywords):
        try:
            result = search_some_note(api, keyword, request, note_time)
            if not isinstance(result, (tuple, list)) or len(result) != 3:
                raise XhsError(FETCH_FAILED)
            success, message, items = result
            if success is not True:
                raise XhsError(COOKIE_INVALID if is_auth_error(message=message) else FETCH_FAILED)
            if items is not None and not isinstance(items, (list, tuple)):
                raise XhsError(FETCH_FAILED)
        except XhsError:
            raise
        except Exception as exc:
            if is_auth_error(exc):
                raise XhsError(COOKIE_INVALID) from exc
            raise XhsError(FETCH_FAILED) from exc
        for item in items or []:
            if isinstance(item, Mapping) and (row := note_row(item, keyword)):
                notes.append(row)
        if delay and index + 1 < len(keywords):
            sleep(delay / 1000)
    return notes


def process(request: Mapping[str, Any]) -> JSON:
    """Dependency-free orchestration seam used by unit tests and the CLI."""
    keywords = request.get("keywords")
    if not isinstance(keywords, list) or not all(
        isinstance(keyword, str) for keyword in keywords
    ):
        raise XhsError(PROCESS_FAILED)
    if not keywords:
        search_options(request)
        return {"ok": True, "notes": []}
    with quiet_adapter():
        notes = search_notes(request)
    return {"ok": True, "notes": notes}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args(argv)  # Rejects accidental cookie-bearing CLI arguments.
    try:
        request = json.load(sys.stdin)
        if not isinstance(request, dict):
            raise XhsError(PROCESS_FAILED)
        content = json.dumps(process(request), ensure_ascii=False, allow_nan=False)
        sys.stdout.write(content + chr(10))
        return 0
    except XhsError as exc:
        response = error_response(exc.code)
        status = 2 if exc.code == PROCESS_FAILED else 1
    except (KeyError, TypeError, ValueError, OverflowError):
        response = error_response(PROCESS_FAILED)
        status = 2
    except Exception:
        response = error_response(FETCH_FAILED)
        status = 1
    sys.stdout.write(json.dumps(response, ensure_ascii=False, allow_nan=False) + "\n")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
