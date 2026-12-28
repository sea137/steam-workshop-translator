"""Mixed-language batch regression: non-English paragraphs must not starve English ones.

Requires lupa (same harness as providers_test.py).
Run from the source folder:
    python tests/language_routing_test.py
"""
import json
import os
import tempfile
import urllib.parse
from pathlib import Path

if os.environ.get('HAIJING_LUAJIT'):
    from lupa.luajit21 import LuaRuntime, lua_type
else:
    from lupa import LuaRuntime, lua_type

ROOT = Path(os.environ.get('HAIJING_BACKEND_DIR', Path(__file__).resolve().parent.parent / 'backend'))


def make_fixture(local_ready=True):
    temp = tempfile.TemporaryDirectory(prefix='haijing-lang-')
    lua = LuaRuntime(unpack_returned_tuples=True)
    state = {'clock': 1000000, 'local': local_ready, 'local_calls': [], 'mm_calls': [], 'gg_calls': []}
    lua.globals().os.time = lambda: state['clock']

    def to_lua(v):
        if isinstance(v, dict):
            return lua.table_from({k: to_lua(x) for k, x in v.items()})
        if isinstance(v, list):
            return lua.table_from([to_lua(x) for x in v])
        return v

    def from_lua(v):
        if lua_type(v) != 'table':
            return v
        keys = list(v.keys())
        if keys and set(keys) == set(range(1, len(keys) + 1)):
            return [from_lua(v[i]) for i in range(1, len(keys) + 1)]
        return {str(k): from_lua(x) for k, x in v.items()}

    def request(url, body=None, options=None):
        if options is None:
            options, body = body, None
        if options and options['method'] == 'POST':
            body = options['data']
        if 'googleapis.com' in url:
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).get('q', [''])[0]
            state['gg_calls'].append(q)
            # Simulate Google's numbered batch marker protocol.
            if '⟦HJ_' in q:
                lines = []
                for part in q.split('\n'):
                    if part.startswith('⟦HJ_') and not part.startswith('⟦HJ_END'):
                        lines.append(part + '\n译:' + part.split('⟧', 1)[1])
                lines.append('⟦HJ_END⟧')
                body_text = '[[[' + json.dumps('\n'.join(lines), ensure_ascii=False) + ']]]'
            else:
                body_text = '[[[' + json.dumps('译:' + q, ensure_ascii=False) + ']]]'
            return to_lua({'status': 200, 'body': body_text})
        if 'mymemory.translated.net' in url:
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['q'][0]
            state['mm_calls'].append(q)
            return to_lua({'status': 200, 'body': json.dumps({'responseStatus': 200, 'responseData': {'translatedText': 'MM:' + q}})})
        assert url.startswith('http://127.0.0.1:17653/')
        assert options['proxy'] == '' and options['method'] == 'POST'
        texts = json.loads(body)['texts']
        state['local_calls'].append(texts)
        if not state['local']:
            return None, 'Failed to connect'
        return to_lua({'status': 200, 'body': json.dumps({'ok': True, 'items': [{'ok': True, 'text': '本地:' + t[:10]} for t in texts]})})

    modules = {
        'http': lua.table_from({'get': request, 'request': request}),
        'json': lua.table_from({'decode': lambda s: to_lua(json.loads(s)), 'encode': lambda v: json.dumps(from_lua(v), ensure_ascii=False)}),
        'fs': lua.table_from({'create_directories': lambda p: Path(p).mkdir(parents=True, exist_ok=True)}),
        'millennium': lua.table_from({'steam_path': lambda: Path(temp.name).as_posix()}),
    }

    def require(name):
        if name not in modules:
            modules[name] = lua.execute((ROOT / (name + '.lua')).read_text(encoding='utf-8'))
        return modules[name]

    lua.globals().require = require
    lua.execute((ROOT / 'translator.lua').read_text(encoding='utf-8'))

    def batch(texts, provider='auto'):
        return json.loads(lua.globals().translateTexts(json.dumps({'texts': texts, 'provider': provider}, ensure_ascii=False)))

    lua.globals().lua_error = lua.execute('return error')
    return temp, state, batch


# 1. Manual offline with mixed English / Russian / Chinese-Japanese / pure symbols.
temp, state, batch = make_fixture(local_ready=True)
with temp:
    items = batch(['Harmony is a runtime patching library.', '-----Вызов загрузки не возвращал управление.', '关键那条崩溃栈需要修复', 'これは日本語の説明です'], 'offline')['items']
    assert [len(c) for c in state['local_calls']] == [1], 'Only the 1 English item should reach local model'
    assert state['local_calls'][0] == ['Harmony is a runtime patching library.']
    assert items[0]['ok'] is True and items[0]['text'].startswith('本地:') and items[0]['provider'] == 'offline'
    assert items[1]['ok'] is False and '英语' in items[1]['error'], items[1]
    assert items[2]['ok'] is False and '英语' in items[2]['error'], items[2]
    assert items[3]['ok'] is False and '英语' in items[3]['error'], items[3]

# 2. Auto mode: non-English items are skipped by offline and Google (which supports multi-lang) handles them!
temp, state, batch = make_fixture(local_ready=True)
with temp:
    items = batch(['Harmony runtime patch library works well', 'С помощью ИИ смог починить Harmony', 'これは日本語です'], 'auto')['items']
    assert items[0]['provider'] == 'offline' and items[0]['ok'] is True, items
    assert items[1]['provider'] == 'google' and items[1]['ok'] is True and items[1]['text'].startswith('译:'), items[1]
    assert items[2]['provider'] == 'google' and items[2]['ok'] is True and items[2]['text'].startswith('译:'), items[2]
    # Non-English items never hit MyMemory when Google succeeds.
    assert len(state['mm_calls']) == 0

# 3. Manual MyMemory with mixed batch: English items keep their original positions; unsupported ones fail cleanly.
temp, state, batch = make_fixture(local_ready=True)
with temp:
    items = batch(['First english sentence', 'Это русский текст', 'Second english sentence'], 'mymemory')['items']
    assert items[0]['ok'] is True and items[0]['text'] == 'MM:First english sentence'
    assert items[1]['ok'] is False and '仅支持英语' in items[1]['error']
    assert items[2]['ok'] is True and items[2]['text'] == 'MM:Second english sentence'

# 4. Items already served by cache are not re-sent to offline.
temp, state, batch = make_fixture(local_ready=True)
with temp:
    batch(['Cached offline line one'], 'offline')
    state['local_calls'].clear()
    items = batch(['Cached offline line one', 'Fresh offline line two'], 'offline')['items']
    assert all(it['ok'] for it in items)
    assert items[0]['cached'] is True
    assert state['local_calls'] == [['Fresh offline line two']], state['local_calls']

# 5. Greek / Arabic / Thai scripts are not mistaken for English (previously slipped past english()).
temp, state, batch = make_fixture(local_ready=True)
with temp:
    items = batch(['Ελληνικό κείμενο για μετάφραση', 'نص عربي للترجمة', 'ข้อความภาษาไทย'], 'offline')['items']
    assert all(not it['ok'] for it in items)
    assert len(state['local_calls']) == 0

print('PASS: mixed-language batches never starve English items; unsupported items skip local/MyMemory cleanly and auto-mode falls back to Google')
