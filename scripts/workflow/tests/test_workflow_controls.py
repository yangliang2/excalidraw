import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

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
        for args in [('init', '-q'), ('config', 'user.email', 'test@example.invalid'),
                     ('config', 'user.name', 'fixture'), ('commit', '--allow-empty', '-qm', 'fixture')]:
            subprocess.run(['git', '-C', str(self.repo), *args], check=True)
        head = subprocess.check_output(['git', '-C', str(self.repo), 'rev-parse', 'HEAD'], text=True).strip()
        self.candidate = dict(id='fixture-id', head=head, base=head, spec={'spec.md': 'frozen'})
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
        import_review(self.plan, self.state, self.folder, 'review', self.source)
        self.assertEqual(self.state['steps']['review']['status'], 'passed')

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
        run = self.folder / 'runs' / 'design'
        run.mkdir(parents=True)
        report = dict(candidate_id='fixture-id', decision='proceed', plan='fixture', write_paths=['other/module.ts'])
        (run / 'stdout.log').write_text(json.dumps(report))
        (run / 'stderr.log').write_text('')
        receipt = {}
        for key in ['stdout', 'stderr']:
            path = run / (key + '.log')
            receipt[key] = str(path.relative_to(self.folder))
            receipt[key + '_sha256'] = digest(path.read_bytes())
        path = run / 'result.json'
        path.write_text(json.dumps(receipt))
        design = dict(run_id='design', grant_id='grant', candidate=self.candidate, report=report,
                      receipt=str(path), receipt_sha256=digest(path.read_bytes()))
        req = dict(repo=str(self.repo), candidate=self.candidate, budget=dict(grants=[dict(grant_id='grant')], designs=[design]))
        policy = dict(write_paths=['a'], scope_paths=['other/module.ts'])
        allowed, proof = scoped_paths(policy, req, 'repair')
        self.assertEqual(allowed, ['a', 'other/module.ts'])
        self.assertEqual(proof['design_run'], 'design')
        with self.assertRaises(ValueError):
            scoped_paths(dict(write_paths=['a'], scope_paths=['different']), req, 'repair')
        (run / 'stdout.log').write_text('{}')
        with self.assertRaises(ValueError):
            scoped_paths(policy, req, 'repair')


if __name__ == '__main__':
    unittest.main()
