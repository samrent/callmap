"""pytest plugin: records which repo function was really called from which repo line.

Usage: CALLMAP_TRACE=out.json PYTHONPATH=bench python -m pytest -p trace_calls
"""
import json
import os
import sys

ROOT = os.path.realpath(os.getcwd()) + os.sep
MON, TOOL = sys.monitoring, 4
calls: set[tuple[str, int, str, int, str]] = set()
lines: set[tuple[str, int]] = set()
wrappers: set[tuple[str, int]] = set()


def ours(path: str) -> bool:
    return path.startswith(ROOT) and "/.venv/" not in path and "/site-packages/" not in path


def wraps(frame, code) -> bool:
    outer = frame.f_code
    if "<locals>" not in outer.co_qualname or not ours(outer.co_filename):
        return False
    held = (frame.f_locals.get(n) for n in outer.co_freevars)
    return any(getattr(getattr(h, "__func__", h), "__code__", None) is code for h in held)


def on_start(code, _offset):
    if not ours(code.co_filename):
        return MON.DISABLE
    caller = sys._getframe(1).f_back
    # `@deco def f` makes callers run deco's inner function, which then calls f from its closure.
    # The source line still says `f`, so look through the wrapper and remember that it was one.
    while caller and wraps(caller, code):
        wrappers.add((caller.f_code.co_filename[len(ROOT):], caller.f_code.co_firstlineno))
        caller = caller.f_back
    if caller and ours(caller.f_code.co_filename):
        calls.add((caller.f_code.co_filename[len(ROOT):], caller.f_lineno, code.co_filename[len(ROOT):], code.co_firstlineno, code.co_qualname))


def on_line(code, line):
    if ours(code.co_filename):
        lines.add((code.co_filename[len(ROOT):], line))
    return MON.DISABLE


def pytest_configure(config):
    MON.use_tool_id(TOOL, "callmap")
    MON.register_callback(TOOL, MON.events.PY_START, on_start)
    MON.register_callback(TOOL, MON.events.LINE, on_line)
    MON.set_events(TOOL, MON.events.PY_START | MON.events.LINE)


def pytest_unconfigure(config):
    MON.set_events(TOOL, 0)
    with open(os.environ["CALLMAP_TRACE"], "w") as f:
        json.dump({"calls": sorted(calls), "lines": sorted(lines), "wrappers": sorted(wrappers)}, f)
