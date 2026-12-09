from contextlib import redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
from workflow_controls import import_review, scoped_paths


def digest(data):
    return hashlib.sha256(data).hexdigest()


class ControlsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        self.candidate = dict(id='fixture-id', head='fixture-head', base='fixture-base',
                              spec={'spec.md': 'frozen'})
        self.plan = dict(repo=str(self.repo), steps=[dict(id='review', kind='review', deps=[]),
                        dict(id='product', kind='human', deps=['review'])])
        self.state = dict(candidate=self.candidate, history=[], steps={'review': {'status': 'passed'}, 'product': {'status': 'passed'}})
        self.folder = self.root / 'state'
        self.folder.mkdir()
        self.report = dict(candidate_id='fixture-id', reviewer='explicit fixture reviewer', decision='rework', findings=['fixture defect'])
        self.source = self.root / 'manifest.json'
        self.report_path = self.root / 'report.json'
        self.log = self.root / 'original.log'
        self.log.write_text('explicit fixture execution')
        self.manifest()

    def manifest(self):
        self.report_path.write_text(json.dumps(self.report))
        self.data = dict(candidate=self.candidate, report=str(self.report_path), report_sha256=digest(self.report_path.read_bytes()),
                         evidence={str(self.log): digest(self.log.read_bytes())})
        self.source.write_text(json.dumps(self.data))

    def test_rework_invalidates_product_preserves_history(self):
        self.state['history'].append({'old': 'retained'})
        result = import_review(self.plan, self.state, self.folder, 'review', self.source)
        self.assertEqual(result['decision'], 'rework')
        self.assertEqual(self.state['steps']['review']['status'], 'failed')
        self.assertEqual(self.state['steps']['product']['status'], 'pending')
        self.assertEqual(self.state['history'][0], {'old': 'retained'})
        with self.assertRaises(ValueError):
            import_review(self.plan, self.state, self.folder, 'review', self.source)

    def test_unrelated_pass_cannot_erase_blocker(self):
        import_review(self.plan, self.state, self.folder, 'review', self.source)
        old_run = self.state['steps']['review']['run_id']
        self.report.update(decision='pass', findings=[], reviewer='other fixture reviewer')
        self.manifest()
        with self.assertRaises(ValueError):
            import_review(self.plan, self.state, self.folder, 'review', self.source)
        self.assertEqual(self.state['steps']['review']['status'], 'failed')
        self.data.update(supersedes=[old_run], resolution='Explicit fixture closure with new verification evidence')
        self.source.write_text(json.dumps(self.data))
        # The original evidence is still valid evidence of failure.
        before = json.loads(json.dumps(self.state))
        with self.assertRaises(ValueError):
            import_review(self.plan, self.state, self.folder, 'review', self.source)
        self.assertEqual(self.state, before)

    def test_wrong_candidate_and_tampering_rejected_before_mutation(self):
        for change in ['candidate', 'report', 'evidence']:
            with self.subTest(change=change):
                self.manifest()
                if change == 'candidate':
                    self.data['candidate'] = dict(self.candidate, id='wrong')
                    self.source.write_text(json.dumps(self.data))
                elif change == 'report':
                    self.report_path.write_text('tampered')
                else:
                    self.log.write_text('tampered')
                with self.assertRaises(ValueError):
                    import_review(self.plan, self.state, self.folder, 'review', self.source)
                self.assertEqual(self.state['history'], [])

    def test_empty_evidence_and_false_pass_rejected(self):
        self.data['evidence'] = {}
        self.source.write_text(json.dumps(self.data))
        with self.assertRaises(ValueError):
            import_review(self.plan, self.state, self.folder, 'review', self.source)
        self.report['decision'] = 'pass'
        self.manifest()
        with self.assertRaises(ValueError):
            import_review(self.plan, self.state, self.folder, 'review', self.source)

    def test_scope_requires_design_and_protects_frozen_and_escape(self):
        req = dict(repo=str(self.repo), candidate=self.candidate)
        with self.assertRaises(ValueError):
            scoped_paths(dict(write_paths=['a'], scope_paths=['b']), req, 'repair')
        for path in ['spec.md', '../escape', '/absolute', '.git/config']:
            with self.subTest(path=path), self.assertRaises(ValueError):
                scoped_paths(dict(write_paths=[path]), req, 'repair')

    def test_real_design_receipt_controls_cross_module_expansion(self):
        from task_budget import digest as episode_digest

        run = self.folder / 'runs' / 'design'
        run.mkdir(parents=True)
        failures = ['fixture-failure']
        episode = episode_digest({'candidate': self.candidate['id'], 'runs': failures})
        report = dict(candidate_id='fixture-id', decision='proceed', plan='fixture',
                      rationale='Fixture implementation', evidence_runs=failures,
                      write_paths=['other/module.ts'])
        (run / 'stdout.log').write_text(json.dumps(report))
        (run / 'stderr.log').write_text('')
        request = dict(run_id='design', candidate=self.candidate, failure_runs=failures,
                       step=dict(kind='design', episode=episode))
        (run / 'request.json').write_text(json.dumps(request))
        receipt = dict(run_id='design', returncode=0)
        for key in ['stdout', 'stderr']:
            path = run / (key + '.log')
            receipt[key] = str(path.relative_to(self.folder))
            receipt[key + '_sha256'] = digest(path.read_bytes())
        path = run / 'result.json'
        path.write_text(json.dumps(receipt))
        design = dict(run_id='design', grant_id=None, candidate=self.candidate, report=report,
                      status='passed', episode=episode,
                      receipt=str(path), receipt_sha256=digest(path.read_bytes()))
        req = dict(repo=str(self.repo), candidate=self.candidate, failure_runs=failures,
                   budget=dict(designs=[design]))
        policy = dict(write_paths=['a'], scope_paths=['other/module.ts'])
        allowed, proof = scoped_paths(policy, req, 'repair')
        self.assertEqual(allowed, ['a', 'other/module.ts'])
        self.assertEqual(proof['design_run'], 'design')
        with self.assertRaises(ValueError):
            scoped_paths(dict(write_paths=['a'], scope_paths=['different']), req, 'repair')
        (run / 'stdout.log').write_text('{}')
        with self.assertRaises(ValueError):
            scoped_paths(policy, req, 'repair')


class WorkflowEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.folder = Path(self.tmp.name)
        self.repo = SCRIPTS.parents[1]
        head = subprocess.check_output(
            ['git', '-C', str(self.repo), 'rev-parse', 'HEAD'], text=True,
        ).strip()
        self.candidate = dict(id='candidate', base=head, head=head, spec={'spec.md': 'frozen'})
        self.plan = dict(repo=str(self.repo), _adapter_hashes={}, steps=[
            dict(id='github-ci', kind='check', deps=[]),
            dict(id='review', kind='review', deps=['github-ci']),
            dict(id='product', kind='human', deps=['review']),
        ])
        self.state = dict(candidate=self.candidate, history=[], steps={
            'github-ci': {'status': 'waiting'},
            'review': {'status': 'pending'},
            'product': {'status': 'pending'},
        })
        self.evidence = self.folder / 'review-evidence.log'
        self.evidence.write_text('fixture reviewer inspected the check receipt')

    def receipt(self, run_id, report=None):
        run = self.folder / 'runs' / run_id
        run.mkdir(parents=True)
        receipt = {'run_id': run_id, 'returncode': 0}
        for name, body in (('stdout', json.dumps(report)), ('stderr', '')):
            log = run / (name + '.log')
            log.write_text(body)
            receipt.update({name: str(log.relative_to(self.folder)), name + '_sha256': digest(log.read_bytes())})
        path = run / 'result.json'
        path.write_text(json.dumps(receipt))
        return dict(run_id=run_id, candidate=self.candidate, status='passed',
                    receipt=str(path.relative_to(self.folder)), receipt_sha256=digest(path.read_bytes()))

    def request(self, record, **fields):
        path = self.folder / record['receipt']
        request = path.with_name('request.json')
        request.write_text(json.dumps(
            dict(run_id=record['run_id'], candidate=record['candidate'], **fields),
        ))
        receipt = json.loads(path.read_bytes())
        receipt['request_sha256'] = digest(request.read_bytes())
        path.write_text(json.dumps(receipt))
        record['receipt_sha256'] = digest(path.read_bytes())
        return record

    def ci(self, run_id):
        return self.request(self.receipt(run_id), step={'id': 'github-ci'})

    def manifest(self, decision, *, regression_tests=None, **fields):
        report = dict(candidate_id=self.candidate['id'], reviewer='fixture reviewer',
                      decision=decision, findings=[] if decision == 'pass' else ['fixture defect'])
        if regression_tests is not None:
            report['regression_tests'] = regression_tests
        path = self.folder / 'review.json'
        path.write_text(json.dumps(report))
        source = self.folder / 'manifest.json'
        source.write_text(json.dumps(dict(
            candidate=self.candidate, report=str(path), report_sha256=digest(path.read_bytes()),
            evidence={str(self.evidence): digest(self.evidence.read_bytes())}, **fields,
        )))
        return source

    def cli(self, *args):
        import loop

        output = io.StringIO()
        with redirect_stdout(output), patch.object(loop, 'load_plan', return_value=(self.plan, 'fixture-plan')), \
                patch.object(loop, 'git', return_value=str(self.folder / 'lock')), patch.object(loop, 'Budget'), \
                patch.object(loop, 'snapshot', return_value=self.candidate), \
                patch.object(sys, 'argv', ['loop.py', *args, '--plan', str(self.folder / 'plan.json'),
                                           '--state', str(self.folder)]):
            loop.main()
        return json.loads(output.getvalue())

    def save_state(self):
        self.state['plan_sha256'] = 'fixture-plan'
        (self.folder / 'lock').mkdir(exist_ok=True)
        path = self.folder / 'state.json'
        path.write_text(json.dumps(self.state))
        return path

    def recheck_receipt(self, run_id, check, test, *, candidate=None, status='passed'):
        record = self.receipt(run_id)
        if candidate is not None:
            record['candidate'] = candidate
        path = self.folder / record['receipt']
        artifact = path.parent / 'artifacts' / 'vitest.json'
        artifact.parent.mkdir()
        artifact.write_text(json.dumps(dict(success=True, testResults=[
            dict(assertionResults=[dict(fullName=test, status=status)]),
        ])))
        name = str(artifact.relative_to(self.folder))
        receipt = json.loads(path.read_bytes())
        receipt['attachments'] = {name: digest(artifact.read_bytes())}
        path.write_text(json.dumps(receipt))
        record = self.request(record, step=check)
        self.state['history'].append(dict(step=check['id'], **record))
        return dict(run_id=run_id, artifact=name)

    def test_imported_pass_requires_current_verified_ci(self):
        source = self.manifest('pass')
        for record in (
            {'status': 'waiting'},
            {**self.ci('old-ci'), 'candidate': {**self.candidate, 'id': 'old'}},
            {**self.ci('tampered-ci'), 'receipt_sha256': 'bad digest'},
        ):
            self.state['steps']['github-ci'] = record
            with self.subTest(record=record), self.assertRaises(ValueError):
                import_review(self.plan, self.state, self.folder, 'review', source)
            self.assertEqual(self.state['history'], [])
            self.assertEqual(self.state['steps']['product'], {'status': 'pending'})
        self.state['steps']['github-ci'] = self.ci('current-ci')
        import_review(self.plan, self.state, self.folder, 'review', source)
        self.assertEqual(self.state['steps']['review']['status'], 'passed')

    def test_refresh_preserves_unresolved_same_candidate_review(self):
        fail = import_review(self.plan, self.state, self.folder, 'review', self.manifest('rework'))
        self.state['history'].append(dict(event='refresh', prior=self.candidate, steps=self.state['steps'].copy()))
        self.state['steps']['review'] = {'status': 'pending'}
        self.state['steps']['github-ci'] = self.ci('ci')
        for fields in ({}, dict(supersedes=['wrong-run'], resolution='wrong target')):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                import_review(self.plan, self.state, self.folder, 'review', self.manifest('pass', **fields))
            self.assertEqual(self.state['steps']['review'], {'status': 'pending'})
        source = self.manifest('pass', supersedes=[fail['run_id']],
                               resolution='Fixture reran the checks that demonstrated the defect')
        with self.assertRaises(ValueError):
            import_review(self.plan, self.state, self.folder, 'review', source)
        self.assertEqual(self.state['steps']['review'], {'status': 'pending'})

    def test_gate_and_decide_recheck_transitive_ci_evidence(self):
        self.state['steps']['github-ci'] = self.ci('ci')
        import_review(self.plan, self.state, self.folder, 'review', self.manifest('pass'))
        path = self.save_state()
        source = self.folder / 'decision.json'
        source.write_text(json.dumps(dict(actor='Fixture', decision='accept',
                                         candidate_id=self.candidate['id'], step='product',
                                         source_ref='fixture only')))

        self.assertEqual(self.cli('gate')['ready'], ['product'])
        self.state['steps']['github-ci'] = {'status': 'waiting'}
        path.write_text(json.dumps(self.state))
        blocked = self.cli('gate')
        self.assertEqual(blocked['status'], 'environment-error')
        self.assertNotIn('product', blocked.get('ready', []))
        result = self.cli('decide', '--step', 'product', '--source', str(source),
                          '--actor', 'Fixture', '--decision', 'accept')
        self.assertEqual(result['status'], 'environment-error')
        self.assertEqual(json.loads(path.read_text()), self.state)

    def test_import_closes_only_with_a_fresh_bound_test_and_rechecks_on_gate(self):
        check = self.plan['steps'][0]
        finding = 'fixture defect'
        test = 'scenario restores the previous scene'
        old = self.recheck_receipt('old-test', check, test)
        original = self.manifest('rework', regression_tests={finding: dict(step=check['id'], test=test)})
        self.save_state()
        failure = self.cli('review-import', '--step', 'review', '--source', str(original))['run_id']
        self.state = json.loads((self.folder / 'state.json').read_bytes())
        failed_attachment = str(next((self.folder / 'runs' / failure / 'artifacts').glob('0-*')).relative_to(self.folder))
        unrelated = self.recheck_receipt('different-test', check, 'another scenario')
        skipped = self.recheck_receipt('skipped-test', check, test, status='pending')
        wrong_candidate = self.recheck_receipt('other-candidate', check, test, candidate={**self.candidate, 'id': 'old'})
        genuine = self.recheck_receipt('fresh-test', check, test)
        self.state['steps']['github-ci'] = self.ci('ci')

        for proof in ({'run_id': failure, 'artifact': failed_attachment}, old, unrelated, skipped,
                      wrong_candidate, {**genuine, 'artifact': failed_attachment}):
            with self.subTest(proof=proof):
                source = self.manifest('pass', supersedes=[failure], resolution='Rechecked the finding',
                                       rechecks={failure: {finding: proof}})
                path = self.save_state()
                result = self.cli('review-import', '--step', 'review', '--source', str(source))
                self.assertEqual(result['status'], 'environment-error')
                self.assertEqual(json.loads(path.read_bytes()), self.state)
                self.assertNotIn('product', self.cli('gate').get('ready', []))

        source = self.manifest('pass', supersedes=[failure], resolution='Rechecked the finding',
                               rechecks={failure: {finding: genuine}})
        self.state['steps']['github-ci'] = {'status': 'waiting'}
        path = self.save_state()
        result = self.cli('review-import', '--step', 'review', '--source', str(source))
        self.assertIn('dependency is not passed', result['reason'])
        self.assertEqual(json.loads(path.read_bytes()), self.state)

        self.state['steps']['github-ci'] = self.ci('current-ci')
        self.save_state()
        self.assertEqual(self.cli('review-import', '--step', 'review', '--source', str(source))['decision'], 'pass')
        self.assertEqual(self.cli('gate')['ready'], ['product'])

        closed = json.loads(path.read_bytes())
        self.state = closed
        self.state['history'][-1].pop('rechecks')
        self.save_state()
        self.assertNotIn('product', self.cli('gate').get('ready', []))
        closed['history'][-1]['rechecks'] = {failure: {finding: genuine}}
        self.save_state()
        (self.folder / genuine['artifact']).write_text('tampered fixture result')
        self.assertNotIn('product', self.cli('gate').get('ready', []))
        decision = self.folder / 'decision.json'
        decision.write_text(json.dumps(dict(actor='Fixture', decision='accept',
                                            candidate_id=self.candidate['id'], step='product',
                                            source_ref='fixture only')))
        result = self.cli('decide', '--step', 'product', '--source', str(decision),
                          '--actor', 'Fixture', '--decision', 'accept')
        self.assertEqual(result['status'], 'environment-error')
        self.assertEqual(json.loads(path.read_bytes()), closed)

    def test_configured_reviewer_can_recheck_a_finding_without_a_bound_test(self):
        import loop

        failure = import_review(self.plan, self.state, self.folder, 'review', self.manifest('rework'))['run_id']
        self.state['steps']['github-ci'] = self.ci('ci')
        step = self.plan['steps'][1]
        report = dict(candidate_id=self.candidate['id'], reviewer='fixture', decision='pass', findings=[],
                      supersedes=[failure], resolution='Rechecked fixture defect independently')
        for run_id, requested in (('unbound-review', []), ('independent-review', [failure])):
            review = self.request(self.receipt(run_id, report), step=step, unresolved_review_runs=requested)
            self.state['running'] = dict(run_id=review['run_id'], candidate=self.candidate, step=step)
            with patch.object(loop, 'snapshot', return_value=self.candidate):
                loop.finish(self.plan, self.state, self.folder)
            expected = 'passed' if requested else 'environment-error'
            self.assertEqual(self.state['steps']['review']['status'], expected)
        self.save_state()
        self.assertEqual(self.cli('gate')['ready'], ['product'])

    def test_completed_review_cannot_pass_before_ci(self):
        import loop

        report = dict(candidate_id=self.candidate['id'], reviewer='fixture', decision='pass', findings=[])
        review = self.request(self.receipt('review-run', report), step=self.plan['steps'][1])
        self.state['running'] = dict(run_id=review['run_id'], candidate=self.candidate, step=self.plan['steps'][1])
        with patch.object(loop, 'snapshot', return_value=self.candidate):
            loop.finish(self.plan, self.state, self.folder)
        result = self.state['steps']['review']
        self.assertEqual(result['status'], 'environment-error')
        self.assertIn('github-ci', result['review_validation_error'])
        self.assertEqual(self.state['steps']['product'], {'status': 'pending'})

    def test_scoped_budget_requires_design_for_current_failure_episode(self):
        from task_budget import Budget, digest as episode_digest

        candidate = self.candidate
        failure = self.receipt('new-failure')
        self.state['steps']['review'] = dict(failure, status='failed')
        episode = episode_digest({'candidate': candidate['id'], 'runs': ['new-failure']})
        report = dict(decision='proceed', scope_unchanged=True)
        assessment = self.receipt('assessment', report)
        assessment.update(receipt=str(self.folder / assessment['receipt']),
                          episode=episode, report=report, repair_count=1)
        budget = Budget.__new__(Budget)
        budget.task_id = 'fixture'
        budget.plan = dict(scope_policy='fixture', budget={'design': {'argv': []}})
        budget.task = dict(repairs=[{'run_id': 'old-repair'}], extensions=[],
                           observations=[assessment], designs=[dict(episode='old-episode', grant_id=None)])
        choice = budget.choose(self.state, self.folder, ['review'], lambda record, folder: None)
        self.assertEqual(choice['kind'], 'design')
        self.assertEqual(choice['episode'], episode)
        self.assertEqual(budget.task['repairs'], [{'run_id': 'old-repair'}])

    def test_scoped_human_design_acceptance_is_bound_to_current_failure(self):
        from task_budget import digest as episode_digest

        failures = ['review-failure']
        grant_id = 'fixture-grant'
        report = dict(candidate_id=self.candidate['id'], decision='human',
                      rationale='Confirm engineering scope', plan='Run the fixture checks',
                      write_paths=['cross/module.ts'], evidence_runs=failures)
        design = self.receipt('design', report)
        episode = episode_digest({'candidate': self.candidate['id'], 'runs': failures})
        design.update(receipt=str(self.folder / design['receipt']), report=report, grant_id=grant_id,
                      episode=episode)
        source = self.folder / 'authorization.json'
        authorization = dict(actor='Fixture', task_id='fixture-task', candidate_id=self.candidate['id'],
                             hold_run_id='design', decision='accept', resolution='In-scope fixture',
                             source_ref='fixture instruction')
        source.write_text(json.dumps(authorization))
        decision = dict(**authorization, source=str(source), source_sha256=digest(source.read_bytes()))
        grant_source = self.folder / 'grant.json'
        grant = dict(grant_id=grant_id, task_id='fixture-task', candidate_id=self.candidate['id'],
                     decision='resume', actor='Fixture', source_ref='fixture instruction',
                     resolution='Fixture authorization', repair_start=0, added=5)
        grant_source.write_text(json.dumps(grant))
        grant = dict(**grant, source=str(grant_source), source_sha256=digest(grant_source.read_bytes()))
        self.request(design, step=dict(kind='design', episode=episode), failure_runs=failures,
                     budget=dict(task_id='fixture-task', grants=[grant]))
        req = dict(repo=str(self.repo), candidate=self.candidate, failure_runs=failures,
                   budget=dict(task_id='fixture-task', grants=[grant], designs=[design], decisions=[decision]))
        policy = dict(write_paths=['local.ts'], scope_paths=['cross/module.ts'])
        paths, proof = scoped_paths(policy, req, 'repair')
        self.assertEqual(paths, ['cross/module.ts', 'local.ts'])
        self.assertEqual(proof['design_run'], 'design')

        for field, value in (('hold_run_id', 'wrong-design'), ('candidate_id', 'wrong-candidate'),
                             ('task_id', 'wrong-task'), ('decision', 'reject')):
            with self.subTest(field=field), self.assertRaises(ValueError):
                tampered = dict(req['budget'], decisions=[dict(decision, **{field: value})])
                scoped_paths(policy, dict(req, budget=tampered), 'repair')
        with self.assertRaises(ValueError):
            scoped_paths(policy, dict(req, failure_runs=['different-failure']), 'repair')
        source.write_text('{}')
        with self.assertRaises(ValueError):
            scoped_paths(policy, req, 'repair')


if __name__ == '__main__':
    unittest.main()
