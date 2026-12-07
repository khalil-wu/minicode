"""Read-only production-function probe; no listener, credentials, user config, or network.

Only the exact AST definitions of the auth policy and two auth functions are run.
Tokens and secrets are synthetic. Clock is fixed for reproducible boundary checks.
Rust expectations are source-derived, not execution of a compiled Rust server.
"""
from __future__ import annotations

import ast
import base64
from dataclasses import dataclass
import hashlib
import hmac
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

ROOT = Path('/Volumes/D/MiniCode')
OUT = Path(__file__).parent
SOURCE = ROOT / 'backend/app_server/__main__.py'
raw = SOURCE.read_bytes()
tree = ast.parse(raw)
names = {'WebsocketAuthPolicy', '_verify_signed_bearer_token', 'authorize_ws_upgrade'}
nodes = [n for n in tree.body if getattr(n, 'name', None) in names]
assert len(nodes) == 3
namespace = {
    'dataclass': dataclass, 'base64': base64, 'hashlib': hashlib, 'hmac': hmac,
    'json': json, 'time': SimpleNamespace(time=lambda: 1_800_000_000), 'Any': Any,
}
exec(compile(ast.Module(body=nodes, type_ignores=[]), str(SOURCE), 'exec'), namespace)

def encoded(value):
    return base64.urlsafe_b64encode(json.dumps(value, separators=(',', ':')).encode()).decode().rstrip('=')

secret = 'audit-only-fixture-secret-32-bytes-or-longer'
def token(claims, signing_secret=secret):
    signing_input = encoded({'alg': 'HS256', 'typ': 'JWT'}) + '.' + encoded(claims)
    signature = hmac.new(signing_secret.encode(), signing_input.encode(), hashlib.sha256).digest()
    return signing_input + '.' + base64.urlsafe_b64encode(signature).decode().rstrip('=')

policy = namespace['WebsocketAuthPolicy'](mode='signed-bearer-token', signing_secret=secret)
cases = [
    ('valid_future_exp', {'exp': 1_800_000_060}, secret, True),
    ('missing_exp', {}, secret, True),
    ('other_issuer_and_audience', {'exp': 1_800_000_060, 'iss': 'other-issuer', 'aud': 'other-service'}, secret, True),
    ('expired_within_reference_default_skew', {'exp': 1_799_999_990}, secret, False),
    ('nbf_within_reference_default_skew', {'exp': 1_800_000_060, 'nbf': 1_800_000_010}, secret, False),
    ('wrong_signature_control', {'exp': 1_800_000_060}, 'wrong-audit-secret', False),
    ('expired_beyond_skew_control', {'exp': 1_799_999_900}, secret, False),
]
results = []
for name, claims, signing_secret, expected_local in cases:
    accepted, reason = namespace['authorize_ws_upgrade']({'Authorization': 'Bearer ' + token(claims, signing_secret)}, policy)
    assert accepted is expected_local, (name, accepted)
    results.append({'case': name, 'accepted': accepted, 'reason': reason})
payload = {
    'source': str(SOURCE.relative_to(ROOT)), 'source_sha256': hashlib.sha256(raw).hexdigest(),
    'ast_ranges': {n.name: [n.lineno, n.end_lineno] for n in nodes},
    'clock': 1_800_000_000, 'cases': results,
    'limits': [
        'Actual Python auth policy/functions; no WebSocket server started.',
        'No real tokens, signing secrets, files, network, or user configuration accessed.',
        'Expected issuer/audience cannot be configured in current local policy; other-issuer acceptance is not proof that a configured local issuer was bypassed.',
        'Rust source requires integer exp, checks issuer/audience only when configured, and defaults to 30 seconds skew. Rust not executed.',
    ],
}
(OUT / 'probe_signed_bearer.json').write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
print(json.dumps(payload, ensure_ascii=False, indent=2))
