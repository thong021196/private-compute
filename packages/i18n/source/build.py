#!/usr/bin/env python3
"""Generates packages/i18n/messages/{en,vi}.json from ns_*.py modules.
Each module defines NS (namespace name) and M: nested dict whose leaves are (en, vi) tuples."""
import importlib.util, json, pathlib, sys, re

ROOT = pathlib.Path(__file__).parent
OUT = ROOT.parent / 'messages'
ORDER = ['meta', 'common', 'nav', 'errors', 'cmd', 'landing', 'docs', 'status', 'auth', 'invite', 'overview', 'machines', 'templates',
         'provision', 'hosts', 'people', 'agents', 'backups', 'audit', 'settings', 'me', 'addpc', 'session', 'ops']

def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.NS, mod.M

def split(node, path=''):
    en, vi = {}, {}
    for k, v in node.items():
        p = f'{path}.{k}' if path else k
        if isinstance(v, dict):
            en[k], vi[k] = split(v, p)
        elif isinstance(v, tuple) and len(v) == 2:
            en[k], vi[k] = v
        else:
            sys.exit(f'bad leaf at {p}: {v!r}')
    return en, vi

nss = {}
for f in sorted(ROOT.glob('ns_*.py')):
    ns, m = load(f)
    nss[ns] = m
EN, VI = {}, {}
for ns in ORDER + sorted(set(nss) - set(ORDER)):
    if ns in nss:
        EN[ns], VI[ns] = split(nss[ns], ns)
OUT.mkdir(parents=True, exist_ok=True)
(OUT / 'en.json').write_text(json.dumps(EN, ensure_ascii=False, indent=2) + '\n')
(OUT / 'vi.json').write_text(json.dumps(VI, ensure_ascii=False, indent=2) + '\n')
def count(d):
    return sum(count(v) if isinstance(v, dict) else 1 for v in d.values())
print('namespaces', len(EN), 'keys', count(EN))
