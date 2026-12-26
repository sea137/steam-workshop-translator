"""Runtime log backend checks: appendRuntimeLog writes plain text under millennium/config and validates input.
Run from the source folder: python tests/runtime_log_test.py
"""
import json
import os
import tempfile
from pathlib import Path
if os.environ.get('HAIJING_LUAJIT'):
    from lupa.luajit21 import LuaRuntime, lua_type
else:
    from lupa import LuaRuntime, lua_type

source = Path(os.environ.get('HAIJING_BACKEND_SOURCE', Path(__file__).resolve().parent.parent / 'backend/translator.lua')).read_text(encoding='utf-8')
with tempfile.TemporaryDirectory(prefix='swt-log-') as temp:
    runtime = LuaRuntime(unpack_returned_tuples=True)
    def from_lua(v):
        if lua_type(v) == 'table':
            return {str(k): from_lua(x) for k, x in v.items()}
        return v
    modules = {
        'json': runtime.table_from({
            'decode': lambda s: json.loads(s),
            'encode': lambda v: json.dumps(from_lua(v), ensure_ascii=False),
        }),
        'fs': runtime.table_from({'create_directories': lambda p: Path(p).mkdir(parents=True, exist_ok=True)}),
        'millennium': runtime.table_from({'steam_path': lambda: Path(temp).as_posix()}),
    }
    runtime.globals()['require'] = lambda name: modules.setdefault(name, runtime.table_from({}))
    runtime.execute(source)
    append = runtime.globals().appendRuntimeLog
    log_path = Path(temp) / 'millennium/config/haijing-tools.log'

    ok = json.loads(append('2026-12-27T00:00:00Z [INFO] panel.mount version=0.4.0\n'))
    assert ok['ok'] is True, ok
    assert log_path.exists() and 'panel.mount' in log_path.read_text(encoding='utf-8')

    # Multiple appends accumulate as plain text lines.
    assert json.loads(append('2026-12-27T00:00:01Z [ERROR] translate.failed provider=offline\n'))['ok'] is True
    content = log_path.read_text(encoding='utf-8')
    assert content.count('\n') == 2 and 'translate.failed' in content

    # Invalid payloads are rejected instead of writing empty/garbage data.
    assert json.loads(append(''))['ok'] is False
    assert json.loads(append(123))['ok'] is False
    assert json.loads(append('x' * 20001))['ok'] is False
    assert log_path.read_text(encoding='utf-8').count('\n') == 2

    # The file is trimmed once it exceeds the size cap, keeping the newest tail.
    big = ('2026-12-27T00:00:02Z [INFO] padding ' + 'x' * 100 + '\n')
    for _ in range(6000):
        append(big)
    size = log_path.stat().st_size
    assert size <= 600 * 1024, size
    assert log_path.read_text(encoding='utf-8').strip().splitlines()[-1].startswith('2026-12-27T00:00:02Z')
    print('PASS: appendRuntimeLog writes, validates, accumulates and trims the runtime log')
