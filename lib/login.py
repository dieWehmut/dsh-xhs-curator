"""Explicit QR login through an operator-supplied adapter.

Never display or send QR data outside the Host. No login is initiated by search.
"""

from __future__ import annotations

import argparse
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
import json
import os
from pathlib import Path
import sys
import tempfile
from typing import Any, BinaryIO

from fetch import (
    ADAPTER_UNAVAILABLE,
    JSON,
    LOGIN_FAILED,
    PROCESS_FAILED,
    XhsError,
    add_vendor_path,
    error_response,
    quiet_adapter,
    validate_cookies,
)


@contextmanager
def private_atomic_file(destination: Path) -> Iterator[BinaryIO]:
    """Create a private temporary file before writing; replace only on success."""
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temporary = tempfile.mkstemp(
        prefix=f".{destination.name}.", dir=destination.parent
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            yield handle
        os.replace(temporary, destination)
    finally:
        Path(temporary).unlink(missing_ok=True)


def atomic_cookie_write(path: str | Path, cookies: dict[str, str]) -> None:
    safe = validate_cookies(cookies, LOGIN_FAILED)
    content = json.dumps({"cookies": safe}, ensure_ascii=False) + "\n"
    with private_atomic_file(Path(path).expanduser()) as handle:
        handle.write(content.encode("utf-8"))


def normalize_cookie(value: Any) -> dict[str, str]:
    if isinstance(value, Mapping):
        value = value.get("cookies", value)
    if isinstance(value, str):
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise XhsError(LOGIN_FAILED)
        fields = [
            item.strip().partition("=") for item in value.split(";") if item.strip()
        ]
        if any(not separator for _, separator, _ in fields):
            raise XhsError(LOGIN_FAILED)
        value = {key: item for key, _, item in fields}
        if len(value) != len(fields):
            raise XhsError(LOGIN_FAILED)
    return validate_cookies(value, LOGIN_FAILED)


def login(request: dict[str, Any], api_class: type[Any] | None = None) -> JSON:
    qr_path = Path(str(request["qr_path"])).expanduser()
    cookie_path = Path(str(request["cookie_path"])).expanduser()
    if qr_path.resolve() == cookie_path.resolve():
        raise XhsError(PROCESS_FAILED)
    timeout = request.get("timeout_seconds", 180)
    if type(timeout) is not int or timeout < 1:
        raise XhsError(PROCESS_FAILED)
    if api_class is None:
        add_vendor_path(str(request["vendor_dir"]), "apis/xhs_pc_login_apis.py")
        try:
            from apis.xhs_pc_login_apis import XHSLoginApi
        except ImportError as exc:
            raise XhsError(ADAPTER_UNAVAILABLE) from exc
        api_class = XHSLoginApi
    try:
        import qrcode
    except ImportError as exc:
        raise XhsError(ADAPTER_UNAVAILABLE) from exc
    api = api_class()

    def save_qrcode(url: str) -> None:
        try:
            with private_atomic_file(qr_path) as handle:
                qrcode.make(str(url)).save(handle, format="PNG")
        except Exception as exc:
            raise XhsError(LOGIN_FAILED) from exc

    api.show_qrcode_image = save_qrcode
    cookie = api.qrcode_login(
        show_in_terminal=False, timeout_seconds=timeout, poll_interval=2.0
    )
    atomic_cookie_write(cookie_path, normalize_cookie(cookie))
    return {"ok": True}


def process(request: dict[str, Any]) -> JSON:
    if not isinstance(request, dict):
        raise XhsError(PROCESS_FAILED)
    with quiet_adapter():
        return login(request)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args(argv)
    try:
        response = process(json.load(sys.stdin))
        status = 0
    except XhsError as exc:
        response = error_response(exc.code)
        status = 2 if exc.code == PROCESS_FAILED else 1
    except (KeyError, TypeError, ValueError):
        response = error_response(PROCESS_FAILED)
        status = 2
    except Exception:
        response = error_response(LOGIN_FAILED)
        status = 1
    sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
