"""Read-only production-function probe; no imports of app, process or network calls."""
import ast
import __future__
import asyncio
import hashlib
import json
from pathlib import Path
import re


async def main():
    source_path = Path('/Volumes/D/MiniCode/backend/services/github_service.py')
    source_bytes = source_path.read_bytes()
    source = source_bytes.decode()
    tree = ast.parse(source)
    names = {
        '_validate_pr_number', '_validate_clean_text', '_validate_head_sha',
        'submit_pull_request_review',
    }
    selected = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
    assert len(selected) == len(names)
    calls = []

    async def capture_gh(root, *args, **kwargs):
        calls.append({
            'operation': 'captured_gh_only', 'root': str(root), 'args': list(args),
            'stdin': json.loads(kwargs['stdin_bytes']) if kwargs.get('stdin_bytes') else None,
        })
        return 0, 'captured; no subprocess executed', ''

    async def fake_repository_context(root):
        calls.append({'operation': 'fixture_repository_context', 'root': str(root)})
        return {'repository': 'fixture/repository', 'host': 'github.com'}

    namespace = {
        'Path': Path, 'json': json, '_SHA_RE': re.compile(r'^[0-9a-fA-F]{7,64}$'),
        '_run_gh': capture_gh, 'github_repository_context': fake_repository_context,
        'GitHubCommandError': RuntimeError,
    }
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(source_path), 'exec', flags=__future__.annotations.compiler_flag), namespace)
    production_function = namespace['submit_pull_request_review']
    scenarios = []
    for name, options in [
        ('approve_head_a', {'event': 'APPROVE', 'head_sha': 'a' * 40}),
        ('approve_head_b', {'event': 'APPROVE', 'head_sha': 'b' * 40}),
        ('ui_file_comment', {'event': 'COMMENT', 'head_sha': 'a' * 40, 'comments': [{'path': 'src/review.ts', 'body': 'fixture feedback'}]}),
        ('inline_control', {'event': 'COMMENT', 'head_sha': 'a' * 40, 'comments': [{'path': 'src/review.ts', 'line': 7, 'body': 'fixture feedback'}]}),
    ]:
        calls.clear()
        result = await production_function(Path('/fixture/no-files-read'), 17, **options)
        scenarios.append({'name': name, 'options': options, 'calls': list(calls), 'result': result})
    assert scenarios[0]['calls'] == scenarios[1]['calls']
    assert scenarios[2]['calls'][0]['args'] == ['pr', 'review', '17', '--comment', '--body=fixture feedback']
    assert scenarios[3]['calls'][-1]['stdin']['commit_id'] == 'a' * 40
    print(json.dumps({
        'source_path': str(source_path), 'source_sha256': hashlib.sha256(source_bytes).hexdigest(),
        'boundary': 'Production function plus actual validators, AST-extracted unchanged. _run_gh and repository-context are in-memory fixtures. No shell, GitHub, filesystem mutation or UI run.',
        'approve_command_ignores_head_sha': True,
        'ui_file_comment_drops_path_and_head_sha': True,
        'inline_control_retains_commit_id': True,
        'scenarios': scenarios,
    }, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    asyncio.run(main())
