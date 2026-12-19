"""Match the whole library against Steam in the background, within Steam's request limits."""
from __future__ import annotations

import secrets
import threading
import time
from concurrent.futures import CancelledError
from typing import Any, Callable, Dict, List, Optional, Tuple

from .metadata import RateLimited, request_count

PACE_SECONDS = 1.5  # Between games that needed the network.
MAX_WAITS = 3  # Rate limits for one game before it is skipped.
MAX_FAILURES = 5  # Network failures in a row before the job stops.

_STOPPED = object()
_FAILED = object()


def check_cancelled(stop: Optional[threading.Event]) -> None:
    if stop is not None and stop.is_set():
        raise CancelledError


class LibraryMatch:
    """One pass at a time. Every step is idempotent, so starting again resumes."""

    def __init__(
        self,
        *,
        unmatched: Callable[[], List[str]],
        match: Callable[[str, bool, threading.Event], Optional[str]],
        missing_details: Callable[[Optional[List[str]]], List[Tuple[str, int]]],
        details: Callable[[str, int, bool], bool],
        on_finish: Callable[[], None],
        log: Callable[[str, str], None],
    ) -> None:
        self._unmatched = unmatched
        self._match = match
        self._missing_details = missing_details
        self._details = details
        self._on_finish = on_finish
        self._log = log
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._closed = False  # Unloading: storage is going away.
        self._thread: Optional[threading.Thread] = None
        self._changes: List[str] = []
        self._state: Dict[str, Any] = {"id": "", "status": "idle"}

    def _update(self, **fields: Any) -> None:
        with self._lock:
            self._state.update(fields)

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def start(self, review_keys: Optional[List[str]] = None) -> Dict[str, Any]:
        with self._lock:
            if self.running:
                return dict(self._state)
            self._stop = threading.Event()
            self._changes = []
            self._state = {
                "id": secrets.token_hex(8), "status": "running", "phase": "match", "done": 0, "total": 0,
                "matched": 0, "review": 0, "details": 0, "failed": 0, "waiting": 0, "message": "",
            }
            self._thread = threading.Thread(target=self._run, args=(self._stop, review_keys),
                                            name="library-match", daemon=True)
            self._thread.start()
            return dict(self._state)

    def cancel(self) -> Dict[str, Any]:
        with self._lock:
            self._stop.set()
            return dict(self._state)

    def status(self, job_id: str, cursor: int) -> Tuple[Dict[str, Any], List[str], int]:
        """The state, plus keys changed since `cursor` in the job `job_id`."""
        with self._lock:
            if job_id != self._state["id"]:
                cursor = 0
            cursor = max(0, min(int(cursor), len(self._changes)))
            return dict(self._state), self._changes[cursor:], len(self._changes)

    def close(self, timeout: float = 2.0) -> None:
        with self._lock:
            self._closed = True
            self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout)

    def _wait(self, stop: threading.Event, seconds: float) -> bool:
        deadline = time.monotonic() + seconds
        try:
            while (left := deadline - time.monotonic()) > 0:
                self._update(waiting=int(left) + 1)
                if stop.wait(min(1.0, left)):
                    return False
            return True
        finally:
            self._update(waiting=0)

    def _step(self, stop: threading.Event, action: Callable[[], Any]) -> Any:
        for attempt in range(MAX_WAITS + 1):
            before, started = request_count(), time.monotonic()
            try:
                result = action()
            except CancelledError:
                return _STOPPED
            except RateLimited as exc:
                if attempt == MAX_WAITS:
                    return _FAILED
                if not self._wait(stop, exc.seconds):
                    return _STOPPED
                continue
            except Exception as exc:  # Network or parse failure for this game only.
                self._log("warning", f"Library match step failed: {type(exc).__name__}")
                result = _FAILED
            if request_count() != before:
                stop.wait(max(0.0, PACE_SECONDS - (time.monotonic() - started)))
            return result
        return _FAILED

    def _run(self, stop: threading.Event, review_keys: Optional[List[str]]) -> None:
        failures = 0
        try:
            keys = self._unmatched() if review_keys is None else review_keys
            self._update(phase="match", total=len(keys), done=0)
            for done, key in enumerate(keys, 1):
                if stop.is_set():
                    return self._finish("cancelled")
                result = self._step(stop, lambda: self._match(key, review_keys is not None, stop))
                if result is _STOPPED:
                    return self._finish("cancelled")
                if result is _FAILED:
                    failures += 1
                    self._bump("failed")
                    if failures >= MAX_FAILURES:
                        return self._finish("failed", "Steam is unreachable. Check your connection, then start again.")
                elif result is not None:  # A game excluded mid-search was skipped.
                    failures = 0
                    self._bump("matched" if result in ("auto", "manual") else "review")
                    with self._lock:
                        self._changes.append(key)
                self._update(done=done)

            if stop.is_set():
                return self._finish("cancelled")
            pairs = self._missing_details(review_keys)
            self._update(phase="details", total=len(pairs), done=0)
            for done, (key, app_id) in enumerate(pairs, 1):
                if stop.is_set():
                    return self._finish("cancelled")
                result = self._step(stop, lambda: self._details(key, app_id, review_keys is not None))
                if result is _STOPPED:
                    return self._finish("cancelled")
                if result is _FAILED:
                    failures += 1
                    self._bump("failed")
                    if failures >= MAX_FAILURES:
                        return self._finish("failed", "Steam is unreachable. Check your connection, then start again.")
                else:
                    failures = 0
                    if result:
                        self._bump("details")
                        with self._lock:
                            self._changes.append(key)
                self._update(done=done)
            self._finish("done")
        except Exception as exc:
            self._log("error", f"Library match stopped: {type(exc).__name__}: {exc}")
            self._finish("failed", "Matching stopped unexpectedly. Start it again to resume.")

    def _bump(self, field: str) -> None:
        with self._lock:
            self._state[field] += 1

    def _finish(self, status: str, message: str = "") -> None:
        # The UI may have closed while the worker was running. After unload,
        # a worker that outlived close() must not write a backup.
        if not self._closed:
            self._on_finish()
        with self._lock:
            if status == "done" and self._stop.is_set():
                status = "cancelled"
            state = self._state
            if not message:
                summary = (f"{state['matched']} matched, {state['review']} need review, "
                           f"{state['details']} with Steam details")
                if state["failed"]:
                    summary += f", {state['failed']} failed"
                message = ("Stopped. Start again to resume. " if status == "cancelled" else "Done. ") + summary + "."
            state.update(status=status, waiting=0, message=message)
