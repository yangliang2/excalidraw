"""Real temporary Git fixtures; timeout and reviewer records are simulated."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / 'skills/app-workflow/scripts'
if not SCRIPTS.exists():
    SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
import repair_checkpoint as checkpoint


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value))


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        for args in [('init', '-q'), ('config', 'user.name', 'Fixture'), ('config', 'user.email', 'fixture@example.invalid')]:
            self.git(*args)
        (self.repo / 'spec').write_text('frozen')
        (self.repo / 'code').write_text('before')
        self.git('add', '.')
        self.git('commit', '-qm', 'fixture')
        self.head = self.git('rev-parse', 'HEAD')
        self.state = self.root / 'state'
        self.run = self.state / 'runs/failed'
        self.run.mkdir(parents=True)
        self.policy = self.root / 'policy.json'
        write(self.policy, {'fixture': True})
        self.instructions = self.root / 'instructions.md'
        self.instructions.write_text('explicit isolated fixture authorization')
        self.request = self.run / 'request.json'
        self.budget = dict(task_id='fixture#1', scope='fixture-scope', initial_work='fixture', repairs=[{'run_id':'earlier'},{'run_id':'failed'}], environment_retries=[{'run_id':'old-env'}])
        write(self.request, dict(repo=str(self.repo),run_id='failed',step=dict(kind='repair',argv=['--policy',str(self.policy),'--instructions',str(self.instructions)]),
            budget=self.budget,candidate=dict(id='fixture',head=self.head,spec={'spec':sha(self.repo/'spec')})))
        branch = self.git('symbolic-ref', 'HEAD')
        write(self.repo/'.git/workflow-task-budgets.json',dict(branches={branch:'fixture#1'},tasks={'fixture#1':self.budget}))
        self.ledger = (self.repo/'.git/workflow-task-budgets.json').read_bytes()
        write(self.run/'agents/scope-resolution.json',dict(initial=['code'],added=['new-code']))
        write(self.run/'agents/journal.json',dict(run_id='failed',candidate_id='fixture',fingerprint=checkpoint.digest(self.policy.read_bytes()+self.instructions.read_bytes()+self.request.read_bytes()),status='environment-error',attempts=[dict(status='timeout',pid=1073741824)]))
        for name in ['stdout','stderr']:
            (self.run/(name+'.log')).write_text('fixture')
        receipt=dict(run_id='failed',returncode=2,attachments={str(p.relative_to(self.state)):sha(p) for p in (self.run/'agents').iterdir()})
        for key in ['stdout','stderr']:
            p=self.run/(key+'.log');receipt[key]=str(p.relative_to(self.state));receipt[key+'_sha256']=sha(p)
        write(self.run/'result.json',receipt)
        (self.repo/'code').write_text('after')
        (self.repo/'new-code').write_text('new')
        self.manifest=self.root/'checkpoint.json'
        write(self.manifest,checkpoint.inspect(self.request))
        self.reviews=[]
        for axis in ['spec','standards']:
            p=self.root/(axis+'.json');write(p,dict(axis=axis,reviewer='fixture '+axis,patch_id=json.loads(self.manifest.read_text())['patch_id'],decision='pass',findings=[]));p.with_suffix('.md').write_text('explicit simulated review');self.reviews.append(p)

    def git(self,*args):
        return subprocess.check_output(['git','-C',str(self.repo),*args],stderr=subprocess.PIPE,text=True).strip()

    def test_checkpoint_preserves_code_budget_and_failed_receipt(self):
        failed=(self.run/'result.json').read_bytes()
        result=checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')
        self.assertEqual(self.git('rev-parse','HEAD^'),self.head)
        self.assertEqual(self.git('status','--porcelain'),'')
        self.assertEqual((self.repo/'.git/workflow-task-budgets.json').read_bytes(),self.ledger)
        self.assertEqual((self.run/'result.json').read_bytes(),failed)
        self.assertEqual(result['failed_run'],'failed')
        with self.assertRaises(ValueError):checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')

    def test_mutation_after_review_is_rejected(self):
        (self.repo/'code').write_text('unreviewed')
        with self.assertRaises(ValueError):checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')
        self.assertEqual(self.git('rev-parse','HEAD'),self.head)

    def test_missing_axis_or_rework_is_rejected(self):
        p=self.reviews[1];v=json.loads(p.read_text());v['axis']='spec';write(p,v)
        with self.assertRaises(ValueError):checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')
        v.update(axis='standards',decision='rework',findings=['fixture blocker']);write(p,v)
        with self.assertRaises(ValueError):checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')

    def test_frozen_outside_staged_and_live_process_are_rejected(self):
        (self.repo/'spec').write_text('changed')
        with self.assertRaises(ValueError):checkpoint.inspect(self.request)
        (self.repo/'spec').write_text('frozen')
        (self.repo/'outside').write_text('unexpected')
        with self.assertRaises(ValueError):checkpoint.inspect(self.request)
        (self.repo/'outside').unlink()
        self.git('add','code')
        with self.assertRaises(ValueError):checkpoint.inspect(self.request)
        self.git('reset','-q','HEAD','code')
        with patch.object(checkpoint.os,'killpg',return_value=None), self.assertRaises(ValueError):checkpoint.inspect(self.request)

    def test_request_authorization_and_evidence_tampering_rejected(self):
        self.instructions.write_text('changed authority')
        with self.assertRaises(ValueError):checkpoint.inspect(self.request)
        self.instructions.write_text('explicit isolated fixture authorization')
        (self.run/'stdout.log').write_text('changed evidence')
        with self.assertRaises(ValueError):checkpoint.inspect(self.request)

    def test_truncated_history_and_changed_scope_rejected(self):
        p=self.repo/'.git/workflow-task-budgets.json'
        data=json.loads(p.read_text());data['tasks']['fixture#1']['repairs']=[{'run_id':'failed'}];write(p,data)
        with self.assertRaises(ValueError):checkpoint.inspect(self.request)
        p.write_bytes(self.ledger)
        data=json.loads(p.read_text());data['tasks']['fixture#1']['scope']='changed';write(p,data)
        with self.assertRaises(ValueError):checkpoint.inspect(self.request)

    def test_new_file_mode_changes_review_identity(self):
        before = checkpoint.inspect(self.request)['patch_id']
        (self.repo/'new-code').chmod(0o755)
        self.assertNotEqual(before, checkpoint.inspect(self.request)['patch_id'])

    def test_hook_cannot_replace_new_file_with_external_symlink(self):
        target = self.root/'external'
        target.write_text('external')
        (self.repo/'new-code').write_text(str(target))
        (self.repo/'new-code').chmod(0o777)
        write(self.manifest, checkpoint.inspect(self.request))
        for report in self.reviews:
            data=json.loads(report.read_text());data['patch_id']=checkpoint.inspect(self.request)['patch_id'];write(report,data)
        hook=self.repo/'.git/hooks/pre-commit'
        hook.write_text('#!/bin/sh\nrm new-code\nln -s "'+str(target)+'" new-code\ngit add new-code\n')
        hook.chmod(0o755)
        with self.assertRaises(ValueError):checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')
        self.assertFalse((self.root/'adopted.json').exists())

    def test_hook_cannot_add_unreviewed_frozen_file_to_commit(self):
        hook=self.repo/'.git/hooks/pre-commit';hook.write_text('#!/bin/sh\nprintf tampered > spec\ngit add spec\n');hook.chmod(0o755)
        with self.assertRaises(ValueError):checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')
        self.assertFalse((self.root/'adopted.json').exists())

    def test_commit_hook_cannot_silently_change_reviewed_patch(self):
        hook=self.repo/'.git/hooks/pre-commit';hook.write_text('#!/bin/sh\nprintf tampered > code\ngit add code\n');hook.chmod(0o755)
        with self.assertRaises(ValueError):checkpoint.adopt(self.manifest,self.reviews,self.root/'adopted.json')
        self.assertFalse((self.root/'adopted.json').exists())
        self.assertTrue((self.root/'adopted.json.intent.json').exists())


if __name__=='__main__':unittest.main()
