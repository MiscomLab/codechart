"""Runs one generated Python program and reports what its marked call reached.

COD-59 Python oracle: the program is executed by CPython 3.13 itself, never by a reimplementation of core's binding
rules. Every repo `def` the program declares appends `<file>::def:<qualname>` to a trace, a class builds through a
metaclass that appends `<file>::class:<qualname>`, and every non-repo callable the generated bindings can hold appends
a `!` marker. The program clears the trace and sets the `called` mark immediately before its one marked call, so the
trace after execution is the target of that call: a repo def (the arrow core must draw) or nothing (no arrow).

Usage: python -I py-runtime-oracle.py <program.py>   (the test picks the interpreter from CODECHART_TEST_PYTHON)
The script asserts CPython 3.13 and prints one JSON line; the test fails on a missing interpreter or a SyntaxError.
"""

import builtins
import json
import os
import sys

if sys.version_info[:2] != (3, 13):
    print(json.dumps({"ok": False, "error": "need CPython 3.13, got %s" % sys.version.split()[0]}))
    sys.exit(2)

path = sys.argv[1]
# -I keeps the program's folder (and cwd) off sys.path; the generated local-import programs need their helper module.
sys.path.insert(0, os.path.dirname(os.path.abspath(path)))
try:
    with open(path, encoding="utf-8") as handle:
        source = handle.read()
except OSError as error:
    print(json.dumps({"ok": False, "error": "cannot read program: %s" % error}))
    sys.exit(0)

try:
    code = compile(source, path, "exec")
except SyntaxError as error:
    print(json.dumps({"ok": False, "error": "SyntaxError: %s" % error}))
    sys.exit(0)

builtins.__chart_trace__ = []
builtins.__chart_mark__ = {"called": False}
namespace = {"__name__": "__main__", "__file__": path, "__builtins__": builtins}
error = None
try:
    exec(code, namespace)
except BaseException as caught:  # the marked call may raise by design (del, a type parameter, a type alias)
    error = "%s: %s" % (type(caught).__name__, caught)

trace = namespace.get("__trace__", builtins.__chart_trace__)
mark = namespace.get("__mark__", builtins.__chart_mark__)
print(json.dumps({"ok": True, "called": bool(mark.get("called")), "trace": list(trace), "error": error}))
