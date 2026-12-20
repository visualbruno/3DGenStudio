"""Thread pools for Auto UV's independent work: one chart per task, one pelt
cut candidate per task.

Threads only pay because the C++ kernels (autouv._native) release the GIL
while they run; with the Python fallback every task would queue on the GIL, so
``pmap`` then runs serially. Results always come back in input order and each
task is a pure function of its input, so the layout does not depend on thread
timing.

Two pools, because chart tasks submit candidate tasks and wait for them: a
candidate task never waits on anything, so the nesting cannot deadlock.

``AUTOUV_THREADS`` sets the worker count (1 = serial); the default is the
core count, capped at 8.
"""
from __future__ import annotations

import os
import threading
from concurrent.futures import ThreadPoolExecutor

from . import _native

_lock = threading.Lock()
_pools: dict[str, ThreadPoolExecutor] = {}


def workers() -> int:
    env = os.environ.get("AUTOUV_THREADS", "").strip()
    if env.isdigit() and int(env) > 0:
        return int(env)
    return max(1, min(8, os.cpu_count() or 1))


def _pool(name: str) -> ThreadPoolExecutor:
    with _lock:
        pool = _pools.get(name)
        if pool is None:
            pool = ThreadPoolExecutor(max_workers=workers(), thread_name_prefix=f"autouv-{name}")
            _pools[name] = pool
        return pool


def enabled() -> bool:
    """True when pmap really runs tasks side by side."""
    return workers() > 1 and _native.available()


def pmap(fn, items, pool="charts", on_done=None):
    """``[fn(x) for x in items]``, on threads when that can help.

    ``on_done(i)`` is called on the calling thread, in order, as result ``i``
    becomes available (progress reporting).
    """
    items = list(items)
    if len(items) < 2 or not enabled():
        out = []
        for i, x in enumerate(items):
            out.append(fn(x))
            if on_done is not None:
                on_done(i)
        return out
    futures = [_pool(pool).submit(fn, x) for x in items]
    out = []
    try:
        for i, f in enumerate(futures):
            out.append(f.result())
            if on_done is not None:
                on_done(i)
    except BaseException:
        for f in futures:
            f.cancel()
        raise
    return out
