#!/usr/bin/env python3
"""Checkpoint an interrupted local repair after two independent patch reviews.

This does not mark the failed provider completed or approve product acceptance.
It is a trusted-host reconciliation tool, not reviewer identity authentication.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

from agent_router import snapshot


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    return json.loads(Path(path).read_text())


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], stderr=subprocess.PIPE).decode().strip()


def checked(path, expected):
    if digest(Path(path).read_bytes()) != expected:
        raise ValueError('changed evidence: ' + str(path))


def inspect(request_path):
    request_path = Path(request_path).resolve()
    request = read(request_path)
    repo = Path(request['repo']).resolve()
    folder = request_path.parent
    state = folder.parents[1]
    receipt_path = folder / 'result.json'
    receipt = read(receipt_path)
    if request['step']['kind'] != 'repair' or receipt['run_id'] != request['run_id'] or receipt['returncode'] != 2:
        raise ValueError('only completed environment-failed repair receipts may be reconciled')
    for key in ('stdout', 'stderr'):
        checked(state / receipt[key], receipt[key + '_sha256'])
    for name, expected in receipt.get('attachments', {}).items():
        checked(state / name, expected)
    journal_path = folder / 'agents/journal.json'
    scope_path = folder / 'agents/scope-resolution.json'
    for p in (journal_path, scope_path):
        if str(p.relative_to(state)) not in receipt.get('attachments', {}):
            raise ValueError('required checkpoint evidence is not receipt-bound')
    journal = read(journal_path)
    argv = request['step']['argv']
    policy = Path(argv[argv.index('--policy') + 1])
    instructions = Path(argv[argv.index('--instructions') + 1])
    fingerprint = digest(policy.read_bytes() + instructions.read_bytes() + request_path.read_bytes())
    if (journal.get('fingerprint') != fingerprint or journal.get('run_id') != request['run_id']
            or journal.get('candidate_id') != request['candidate']['id']):
        raise ValueError('original request or authorization changed')
    if (journal.get('status') != 'environment-error' or not journal.get('attempts')
            or journal['attempts'][-1].get('status') != 'timeout'):
        raise ValueError('only terminated provider timeout is eligible; other failures need separate reconciliation')
    for attempt in journal['attempts']:
        pid = attempt.get('pid')
        if not isinstance(pid, int) or pid <= 1:
            raise ValueError('provider process identity missing')
        try:
            os.killpg(pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise ValueError('provider process group still exists')
    current = snapshot(repo)
    if current['head'] != request['candidate']['head'] or not current['status']:
        raise ValueError('checkpoint requires the original HEAD and preserved dirty patch')
    if git(repo, 'diff', '--cached', '--name-only'):
        raise ValueError('index changed; preserve for separate reconciliation')
    for name, expected in request['candidate']['spec'].items():
        checked(repo / name, expected)
    scope = read(scope_path)
    allowed = set(scope['initial'] + scope['added'])
    changes = set(git(repo, 'diff', '--name-only', 'HEAD').splitlines()) | set(current['untracked'])
    if not changes or not changes <= allowed or changes & set(request['candidate']['spec']):
        raise ValueError('patch exceeds receipt-bound technical scope')
    for name in changes:
        if '.git' in Path(name).parts or not (repo / name).resolve().is_relative_to(repo):
            raise ValueError('unsafe checkpoint path')
    common = Path(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    ledger_path = common / 'workflow-task-budgets.json'
    ledger = read(ledger_path)
    task_id = request['budget']['task_id']
    branch = git(repo, 'symbolic-ref', 'HEAD')
    if ledger['branches'].get(branch) != task_id or not any(x['run_id'] == request['run_id'] for x in ledger['tasks'][task_id]['repairs']):
        raise ValueError('interrupted repair is not reserved in the branch task ledger')
    task = ledger['tasks'][task_id]
    original = request['budget']
    if not original.get('scope') or task.get('scope') != original['scope']:
        raise ValueError('task scope changed')
    for key, value in original.items():
        if isinstance(value, list):
            if not isinstance(task.get(key), list) or task[key][:len(value)] != value:
                raise ValueError('task history changed: ' + key)
    if task.get('initial_work') != original.get('initial_work'):
        raise ValueError('initial work history changed')
    modes = {name: (repo / name).lstat().st_mode
             if (repo / name).exists() or (repo / name).is_symlink() else None for name in changes}
    return dict(repo=str(repo), snapshot=current, file_modes=modes,
                patch_id=digest(json.dumps(dict(snapshot=current, file_modes=modes), sort_keys=True).encode()),
                request=str(request_path), request_sha256=digest(request_path.read_bytes()),
                receipt=str(receipt_path), receipt_sha256=digest(receipt_path.read_bytes()),
                ledger=str(ledger_path), ledger_sha256=digest(ledger_path.read_bytes()),
                task_id=task_id, failed_run=request['run_id'], changes=sorted(changes))


def write_new(path, value):
    with Path(path).open('x') as output:
        json.dump(value, output, ensure_ascii=False, indent=2)
        output.flush()
        os.fsync(output.fileno())


def adopt(checkpoint, review_paths, output):
    if Path(output).exists():
        raise ValueError('adoption output already exists; reconcile instead of replaying')
    initial = read(checkpoint)
    fresh = inspect(initial['request'])
    if fresh != initial:
        raise ValueError('checkpoint changed since review')
    if len(review_paths) != 2:
        raise ValueError('both independent Spec and Standards review reports required')
    reviewers = set()
    axes = set()
    reviews = []
    for path in review_paths:
        path = Path(path).resolve()
        report = read(path)
        prose = path.with_suffix('.md')
        if (report.get('patch_id') != fresh['patch_id'] or report.get('decision') != 'pass'
                or report.get('findings') != [] or not isinstance(report.get('reviewer'), str)
                or not report['reviewer'].strip() or not prose.is_file()):
            raise ValueError('unresolved or unbound checkpoint review')
        reviewers.add(report['reviewer'])
        axes.add(report.get('axis'))
        reviews.append(dict(report=str(path), sha256=digest(path.read_bytes()),
                            prose=str(prose), prose_sha256=digest(prose.read_bytes())))
    if len(reviewers) != 2 or axes != {'spec', 'standards'}:
        raise ValueError('reviews require two distinct execution contexts')
    repo = Path(fresh['repo'])
    # Preserve an immutable intent before Git writes; never blindly replay after interruption.
    intent = Path(str(output) + '.intent.json')
    write_new(intent, dict(checkpoint=fresh, reviews=reviews))
    if snapshot(repo) != fresh['snapshot']:
        raise ValueError('patch changed before checkpoint commit')
    subprocess.run(['git', '-C', str(repo), 'add', '--', *fresh['changes']], check=True)
    subprocess.run(['git', '-C', str(repo), 'commit', '-m',
                    'chore: checkpoint independently reviewed interrupted repair'], check=True)
    after = snapshot(repo)
    if after['status'] or git(repo, 'rev-parse', 'HEAD^') != fresh['snapshot']['head']:
        raise ValueError('checkpoint commit needs reconciliation')
    committed = set(git(repo, 'diff', '--name-only', fresh['snapshot']['head'], 'HEAD').splitlines())
    if committed != set(fresh['changes']):
        raise ValueError('commit hooks changed the reviewed file set')
    for name, expected in read(fresh['request'])['candidate']['spec'].items():
        checked(repo / name, expected)
    for name, expected in fresh['file_modes'].items():
        p = repo / name
        mode = p.lstat().st_mode if p.exists() or p.is_symlink() else None
        if not p.resolve().is_relative_to(repo):
            raise ValueError('commit introduced unsafe checkpoint path')
        if mode != expected:
            raise ValueError('commit changed a reviewed file mode')
    tracked = sorted(set(fresh['changes']) - set(fresh['snapshot']['untracked']))
    patch = subprocess.check_output(['git', '-C', str(repo), 'diff', '--binary',
                                    fresh['snapshot']['head'], 'HEAD', '--', *tracked]) if tracked else b''
    if digest(patch) != fresh['snapshot']['diff']:
        raise ValueError('commit hooks changed the reviewed tracked patch')
    for name, expected in fresh['snapshot']['untracked'].items():
        p = repo / name
        data = os.readlink(p).encode() if p.is_symlink() else p.read_bytes()
        if digest(data) != expected:
            raise ValueError('commit changed a reviewed new file')
    checked(fresh['ledger'], fresh['ledger_sha256'])
    result = dict(origin='interrupted-repair-checkpoint', head=after['head'],
                  patch_id=fresh['patch_id'], failed_run=fresh['failed_run'], reviews=reviews,
                  notice='Original timeout retained; full checks and final independent review still required. No acceptance or merge.')
    write_new(output, result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['inspect', 'adopt'])
    parser.add_argument('--request', type=Path, required=True)
    parser.add_argument('--checkpoint', type=Path, required=True)
    parser.add_argument('--review', type=Path, action='append', default=[])
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    request = read(args.request)
    repo = Path(request['repo']).resolve()
    for p in [args.checkpoint, *args.review, *([args.output] if args.output else [])]:
        if p.resolve().is_relative_to(repo):
            raise ValueError('checkpoint evidence must be outside the candidate repository')
    common = Path(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    for p in [args.request, args.checkpoint, *args.review, *([args.output] if args.output else [])]:
        if p.resolve().is_relative_to(repo) or p.resolve().is_relative_to(common):
            raise ValueError('checkpoint evidence must be outside repository metadata')
    with (common / 'workflow-loop.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.command == 'inspect':
            result = inspect(args.request)
            write_new(args.checkpoint, result)
        else:
            if args.output is None or read(args.checkpoint)['request'] != str(args.request.resolve()):
                raise ValueError('adoption requires matching request and output')
            result = adopt(args.checkpoint, args.review, args.output)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        print(json.dumps(dict(status='environment-error', reason=str(error))))
        raise SystemExit(2)
