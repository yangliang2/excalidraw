"""Bounded technical scope and provenance-preserving external review ingestion.

Caller owns the repository lock. These checks authenticate bytes, not people.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import time
import uuid


def sha(data):
    return hashlib.sha256(data).hexdigest()


def verified(path, expected):
    path = Path(path)
    data = path.read_bytes()
    if sha(data) != expected:
        raise ValueError('evidence digest mismatch: ' + str(path))
    return data


def scoped_paths(policy, request, mode):
    allowed = policy.get('write_paths', [])
    envelope = policy.get('scope_paths', [])
    for names in (allowed, envelope):
        if not isinstance(names, list) or not all(isinstance(n, str) and n for n in names):
            raise ValueError('scope paths must be explicit filenames')
        for name in names:
            p = Path(name)
            if p.is_absolute() or '..' in p.parts or '.git' in p.parts or name in request['candidate']['spec']:
                raise ValueError('invalid or frozen scope path')
            if not (Path(request['repo']) / p).resolve().is_relative_to(Path(request['repo']).resolve()):
                raise ValueError('scope path escapes repository')
    record = {'initial': allowed, 'added': [], 'design_run': None}
    if mode != 'repair' or not envelope:
        return allowed, record
    budget = request.get('budget', {})
    grant = (budget.get('grants') or [{}])[-1].get('grant_id')
    designs = [d for d in budget.get('designs', []) if d.get('grant_id') == grant]
    if not designs:
        raise ValueError('scope adjustment requires completed design review')
    design = designs[-1]
    from task_budget import Budget
    Budget.verify_control(None, design)
    report = design['report']
    source = json.loads(Path(design['receipt']).read_text())
    raw_report = json.loads((Path(design['receipt']).parents[2] / source['stdout']).read_text())
    if raw_report != report or report.get('decision') != 'proceed':
        raise ValueError('scope design not approved for implementation')
    if design['candidate']['spec'] != request['candidate']['spec'] or design['candidate']['base'] != request['candidate']['base']:
        raise ValueError('scope design specification changed')
    subprocess.run(['git', '-C', request['repo'], 'merge-base', '--is-ancestor',
                    design['candidate']['head'], request['candidate']['head']], check=True, capture_output=True)
    requested = report.get('write_paths', [])
    if not isinstance(requested, list) or not all(isinstance(n, str) for n in requested):
        raise ValueError('design requires explicit filenames')
    if not set(requested) <= set(allowed + envelope):
        raise ValueError('design exceeds preauthorized technical scope; human scope decision required')
    added = sorted(set(requested) - set(allowed))
    record.update(added=added, design_run=design['run_id'], receipt_sha256=design['receipt_sha256'])
    return sorted(set(allowed + added)), record


def import_review(plan, state, folder, step_id, source):
    step = next((s for s in plan['steps'] if s['id'] == step_id), None)
    if not step or step['kind'] != 'review' or source is None:
        raise ValueError('external review requires existing review step and source manifest')
    manifest_bytes = Path(source).read_bytes()
    manifest = json.loads(manifest_bytes)
    if manifest.get('candidate') != state['candidate']:
        raise ValueError('external review belongs to another candidate/base/spec')
    identity = sha(manifest_bytes)
    if any(h.get('external_review_sha256') == identity for h in state['history']):
        raise ValueError('external review already imported')
    report_bytes = verified(manifest['report'], manifest['report_sha256'])
    report = json.loads(report_bytes)
    if (report.get('candidate_id') != state['candidate']['id'] or not report.get('reviewer')
            or report.get('decision') not in ('pass', 'rework', 'human')
            or not isinstance(report.get('findings'), list)
            or not all(isinstance(f, str) and f for f in report['findings'])
            or (report['decision'] == 'pass' and report['findings'])):
        raise ValueError('invalid external review report')
    previous = state['steps'].get(step_id, {})
    if previous.get('status') in ('failed', 'awaiting-human', 'rejected'):
        if (manifest.get('supersedes') != [previous.get('run_id')]
                or not isinstance(manifest.get('resolution'), str)
                or not manifest['resolution'].strip()):
            raise ValueError('existing blocker requires explicit bound resolution; unrelated review cannot replace it')
    evidence = manifest.get('evidence')
    if not isinstance(evidence, dict) or not evidence:
        raise ValueError('external review needs original execution evidence')
    # Validate everything before creating a receipt or mutating state.
    blobs = {name: verified(name, digest) for name, digest in evidence.items()}
    run_id = uuid.uuid4().hex
    run = Path(folder) / 'runs' / run_id
    artifacts = run / 'artifacts'
    artifacts.mkdir(parents=True)
    (artifacts / 'source.json').write_bytes(manifest_bytes)
    for i, (name, data) in enumerate(blobs.items()):
        (artifacts / (str(i) + '-' + Path(name).name)).write_bytes(data)
    (run / 'stdout.log').write_bytes(report_bytes)
    (run / 'stderr.log').write_text('Imported external review; no new reviewer execution claimed.\n')
    request = {'run_id': run_id, 'repo': plan['repo'], 'candidate': state['candidate'],
               'step': step, 'external_review_source': str(Path(source).resolve())}
    (run / 'request.json').write_text(json.dumps(request, indent=2))
    receipt = {'run_id': run_id, 'returncode': 0, 'started_at': time.time(), 'finished_at': time.time(),
               'origin': 'external-review-import',
               'attachments': {str(p.relative_to(folder)): sha(p.read_bytes()) for p in artifacts.iterdir()}}
    for name in ('stdout', 'stderr'):
        p = run / (name + '.log')
        receipt[name] = str(p.relative_to(folder))
        receipt[name + '_sha256'] = sha(p.read_bytes())
    result_path = run / 'result.json'
    result_path.write_text(json.dumps(receipt, indent=2))
    record = {'status': {'pass': 'passed', 'rework': 'failed', 'human': 'awaiting-human'}[report['decision']],
              'candidate': state['candidate'], 'run_id': run_id, 'review': report,
              'receipt': str(result_path.relative_to(folder)), 'receipt_sha256': sha(result_path.read_bytes()),
              'external_review_sha256': identity}
    # Any new external result invalidates every downstream gate, including human acceptance.
    affected = {step_id}
    while True:
        more = {s['id'] for s in plan['steps'] if set(s.get('deps', [])) & affected}
        if more <= affected:
            break
        affected |= more
    for key in affected:
        state['steps'][key] = {'status': 'pending'}
    state['steps'][step_id] = record
    state['history'].append({'step': step_id, **record})
    return {'status': 'rework', 'reason': 'external review recorded; run continues normal budget/repair gates',
            'run_id': run_id, 'decision': report['decision'], 'invalidated': sorted(affected)}
