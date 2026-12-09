"""Bounded technical scope and provenance-preserving external review ingestion.

Caller owns the repository lock. These checks authenticate bytes, not people.
"""
import hashlib
import json
from pathlib import Path
import time
import uuid

from task_budget import scope_design_approved, select_scope_design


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
    design = select_scope_design(budget, request['candidate'], request.get('failure_runs'))
    if not design:
        raise ValueError('scope adjustment requires completed design review')
    if not scope_design_approved(budget, design):
        raise ValueError('scope design not approved for implementation')
    requested = design['report'].get('write_paths', [])
    if not isinstance(requested, list) or not all(isinstance(n, str) for n in requested):
        raise ValueError('design requires explicit filenames')
    if not set(requested) <= set(allowed + envelope):
        raise ValueError('design exceeds preauthorized technical scope; human scope decision required')
    added = sorted(set(requested) - set(allowed))
    record.update(added=added, design_run=design['run_id'], receipt_sha256=design['receipt_sha256'])
    return sorted(set(allowed + added)), record


def receipt_valid(receipt, folder):
    try:
        for name in ('stdout', 'stderr'):
            verified(folder / receipt[name], receipt[name + '_sha256'])
        for name, expected in receipt.get('attachments', {}).items():
            verified(folder / name, expected)
    except (ValueError, KeyError, OSError):
        return False
    return True


def verify_record(record, folder, step_id=None):
    path = folder / record['receipt']
    receipt = json.loads(verified(path, record['receipt_sha256']))
    if receipt.get('run_id') != record['run_id'] or not receipt_valid(receipt, folder):
        raise ValueError('run evidence changed; reconcile before retry/assessment')
    if step_id is not None:
        request_path = path.with_name('request.json')
        request = json.loads(verified(request_path, receipt['request_sha256'])
                             if 'request_sha256' in receipt else request_path.read_bytes())
        if (request.get('run_id') != record['run_id'] or request.get('candidate') != record['candidate']
                or request.get('step', {}).get('id') != step_id or receipt.get('returncode') != 0):
            raise ValueError('passed receipt is not bound to this candidate and step')
    return receipt


def verify_test_rechecks(source, blockers, history, folder, *, steps=None):
    """Resolve findings against receipt-covered Vitest results from registered checks.

    The original report can bind each finding to a regression_tests entry
    containing its configured step and test name. An imported pass supplies
    rechecks keyed by failed run and finding, each naming a check run and its
    result artifact. Other findings require the configured independent review.
    """
    rechecks = source.get('rechecks')
    if not isinstance(rechecks, dict) or set(rechecks) != set(blockers):
        raise ValueError('external review closure requires a fresh run-backed recheck for every blocker')

    runs = {item['run_id']: (position, item) for position, item in enumerate(history)
            if 'run_id' in item and 'step' in item}
    for failed_run, recheck in rechecks.items():
        original = blockers[failed_run]
        receipt = verify_record(original, folder, original['step'])
        report = json.loads((folder / receipt['stdout']).read_bytes())
        findings = report['findings']
        tests = report.get('regression_tests', {})
        if (not findings or not all(isinstance(finding, str) for finding in findings)
                or not isinstance(tests, dict) or not isinstance(recheck, dict)
                or set(findings) != set(recheck) or not set(findings) <= set(tests)):
            raise ValueError('findings without a bound regression test require independent review')
        for finding, proof in recheck.items():
            expected = tests[finding]
            if (not isinstance(expected, dict)
                    or not all(isinstance(expected.get(key), str) and expected[key] for key in ('step', 'test'))
                    or not isinstance(proof, dict)
                    or not all(isinstance(proof.get(key), str) and proof[key] for key in ('run_id', 'artifact'))):
                raise ValueError('invalid recheck binding for: ' + finding)
            check_run, artifact = proof['run_id'], proof['artifact']
            position, check = runs.get(check_run, (-1, {}))
            if (position <= runs[failed_run][0] or check.get('status') != 'passed'
                    or check.get('candidate') != original['candidate']
                    or check.get('step') != expected['step'] or check.get('external_review_sha256')):
                raise ValueError('recheck must be a newer passed run of the bound check for this candidate')
            check_receipt = verify_record(check, folder, expected['step'])
            request_path = (folder / check['receipt']).with_name('request.json')
            request = json.loads(verified(request_path, check_receipt['request_sha256']))
            step = request['step']
            if step.get('kind') != 'check' or (steps is not None and step != steps.get(expected['step'])):
                raise ValueError('recheck was not executed by the configured check')
            result_path = folder / artifact
            attachments = check_receipt.get('attachments', {})
            if (artifact not in attachments or not result_path.resolve().is_relative_to(
                    (folder / 'runs' / check_run / 'artifacts').resolve())):
                raise ValueError('recheck result is not an artifact of the bound check run')
            result = json.loads(verified(result_path, attachments[artifact]))
            try:
                matches = [test['status'] for suite in result['testResults']
                           for test in suite['assertionResults'] if test['fullName'] == expected['test']]
                passed = result['success'] is True and matches == ['passed']
            except (KeyError, TypeError) as exc:
                raise ValueError('invalid Vitest result in recheck evidence') from exc
            if not passed:
                raise ValueError('recheck did not pass the regression test for: ' + finding)
    return rechecks


def verify_review_resolution(record, folder, step_id, blockers, history):
    if 'decision_source' in record:
        source = json.loads(verified(record['decision_source'], record['source_sha256']))
        if (source.get('step') != step_id or source.get('candidate_id') != record['candidate']['id']
                or source.get('decision') != 'accept' or record['supersedes'] != [record['review_run']]):
            raise ValueError('human review decision is not bound to the review')
        return
    receipt = verify_record(record, folder, step_id)
    path = folder / record['receipt']
    if record.get('external_review_sha256'):
        manifest = path.parent / 'artifacts' / 'source.json'
        source = json.loads(verified(manifest, record['external_review_sha256']))
        closed = {run: blockers[run] for run in record['supersedes']}
        if verify_test_rechecks(source, closed, history, folder) != record['rechecks']:
            raise ValueError('review rechecks differ from the recorded evidence')
    else:
        request_path = path.with_name('request.json')
        request = json.loads(verified(request_path, receipt['request_sha256'])
                             if 'request_sha256' in receipt else request_path.read_bytes())
        if request.get('unresolved_review_runs') != record['supersedes']:
            raise ValueError('review rerun did not cover the earlier failures')
        if record.get('rerun_resolution'):
            return
        source = json.loads((folder / receipt['stdout']).read_text())
    if (source.get('supersedes') != record['supersedes']
            or source.get('resolution') != record['resolution']):
        raise ValueError('review resolution differs from its recorded evidence')


def review_blockers(state, folder, step_id):
    blockers = {}
    for position, record in enumerate(state['history']):
        if record.get('step') != step_id or record.get('candidate') != state['candidate']:
            continue
        if record.get('status') in ('failed', 'awaiting-human', 'rejected') and record.get('review'):
            blockers[record['run_id']] = record
        elif record.get('status') == 'passed' and record.get('supersedes'):
            if record.get('external_review_sha256'):
                # Old or unreadable closure evidence cannot retire a blocker.
                # Keep the failure available to the next configured review.
                if not record.get('rechecks'):
                    continue
                try:
                    verify_review_resolution(record, folder, step_id, blockers, state['history'][:position])
                except (ValueError, KeyError, OSError, TypeError):
                    continue
            else:
                verify_review_resolution(record, folder, step_id, blockers, state['history'][:position])
            for run_id in record['supersedes']:
                blockers.pop(run_id, None)
    return blockers


def validate_review_closure(state, folder, step_id, source, *, plan=None):
    blockers = review_blockers(state, folder, step_id)
    supersedes = source.get('supersedes', [])
    resolution = source.get('resolution')
    if (not isinstance(supersedes, list) or not all(isinstance(run, str) for run in supersedes)
            or sorted(supersedes) != sorted(blockers)
            or (blockers and (not isinstance(resolution, str) or not resolution.strip()))):
        raise ValueError('existing blockers require explicit bound resolution and matching run IDs')
    for record in blockers.values():
        verify_record(record, folder)
    if not blockers:
        return {}
    closure = {'supersedes': supersedes, 'resolution': resolution}
    if plan is not None:
        steps = {step['id']: step for step in plan['steps']}
        closure['rechecks'] = verify_test_rechecks(source, blockers, state['history'], folder, steps=steps)
    elif state.get('running'):
        # A configured reviewer receives the outstanding run IDs in its own
        # execution request and reports its rechecks in the resolution.
        run = folder / 'runs' / state['running']['run_id']
        receipt = json.loads((run / 'result.json').read_bytes())
        request_path = run / 'request.json'
        request = json.loads(verified(request_path, receipt['request_sha256'])
                             if 'request_sha256' in receipt else request_path.read_bytes())
        if request.get('unresolved_review_runs') != supersedes:
            raise ValueError('configured review was not asked to recheck the earlier failures')
    return closure


def dependency_problem(plan, state, folder, step_id):
    steps = {step['id']: step for step in plan['steps']}
    pending = list(steps[step_id].get('deps', []))
    visited = set()
    while pending:
        key = pending.pop()
        if key in visited:
            continue
        visited.add(key)
        step, record = steps[key], state['steps'].get(key, {})
        if record.get('status') != 'passed':
            return 'dependency is not passed: ' + key
        try:
            kind = step['kind']
            if kind != 'work' and record.get('candidate') != state['candidate']:
                raise ValueError('dependency belongs to another candidate')
            if kind == 'human' or (kind == 'review' and 'decision_source' in record):
                verified(record['decision_source'], record['source_sha256'])
            elif kind == 'work':
                verify_record(record, folder)
            else:
                verify_record(record, folder, key)
            if kind == 'review' and review_blockers(state, folder, key):
                raise ValueError('dependency review has unresolved blockers')
        except (ValueError, KeyError, OSError, TypeError) as exc:
            return 'invalid dependency evidence for ' + key + ': ' + str(exc)
        pending.extend(step.get('deps', []))
    return None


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
    closure = {}
    if report['decision'] == 'pass':
        problem = dependency_problem(plan, state, folder, step_id)
        if problem:
            raise ValueError(problem)
        closure = validate_review_closure(state, folder, step_id, manifest, plan=plan)
    elif manifest.get('supersedes'):
        raise ValueError('only a passed review can resolve a blocker')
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
    request_path = run / 'request.json'
    request_path.write_text(json.dumps(request, indent=2))
    receipt = {'run_id': run_id, 'returncode': 0, 'started_at': time.time(), 'finished_at': time.time(),
               'origin': 'external-review-import',
               'request_sha256': sha(request_path.read_bytes()),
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
              'external_review_sha256': identity, **closure}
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
