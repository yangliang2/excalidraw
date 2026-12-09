"""Public CLI tests using real Git candidates, process crashes and negative evidence."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

CLI = Path(__file__).resolve().parents[1] / 'loop.py'


class LoopTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root/'repo'; self.repo.mkdir()
        self.state = self.root/'state'; self.plan_path = self.root/'plan.json'
        self.git('init', '-q')
        self.git('config', 'user.email', 'fixture@example.test')
        self.git('config', 'user.name', 'Fixture')
        (self.repo/'spec.md').write_text('AC-1: value must equal expected\n')
        (self.repo/'value').write_text('good')
        self.commit()
        self.git('branch', 'baseline')
        self.marker = self.root/'work-count'
        self.work = self.command('work', f"from pathlib import Path\np=Path({str(self.marker)!r});p.write_text(p.read_text()+'x' if p.exists() else 'x')")
        self.check = self.command('check', "from pathlib import Path\nassert Path('value').read_text()=='good'")
        self.review = self.command('review', "import json,os\nprint(json.dumps({'candidate_id':os.environ['WORKFLOW_CANDIDATE_ID'],'reviewer':'fixture-reviewer','decision':'pass','findings':[]}))")
        self.plan = {'schema': 1, 'repo': str(self.repo), 'base_ref': 'baseline', 'spec_files': ['spec.md'],
                     'acceptance': ['AC-1'], 'max_repairs': 1,
                     'steps': [{'id': 'implement', 'kind': 'work', 'ac': ['AC-1'], 'deps': [], 'argv': self.work},
                               {'id': 'verify', 'kind': 'check', 'ac': ['AC-1'], 'deps': ['implement'], 'argv': self.check},
                               {'id': 'review', 'kind': 'review', 'ac': ['AC-1'], 'deps': ['verify'], 'argv': self.review},
                               {'id': 'accept', 'kind': 'human', 'ac': ['AC-1'], 'deps': ['review']}]}
        self.write_plan()

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.repo), *args], stderr=subprocess.STDOUT).decode().strip()

    def commit(self):
        self.git('add', '.'); self.git('commit', '-qm', 'fixture')

    def command(self, name, code):
        path = self.root/(name+'.py'); path.write_text(code+'\n')
        return [sys.executable, str(path)]

    def write_plan(self):
        self.plan_path.write_text(json.dumps(self.plan))

    def args(self, cmd, *args):
        return [sys.executable, str(CLI), cmd, '--plan', str(self.plan_path), '--state', str(self.state), *map(str,args)]

    def cli(self, cmd, *args, code):
        proc = subprocess.run(self.args(cmd,*args), capture_output=True, text=True, timeout=15)
        self.assertEqual(proc.returncode, code, proc.stdout+proc.stderr)
        return json.loads(proc.stdout)

    def init(self):
        self.cli('init', code=1)

    def saved(self):
        return json.loads((self.state/'state.json').read_text())

    def decision_source(self, actor, step="accept"):
        source=self.root/f'decision-{step}.json'
        source.write_text(json.dumps({'actor':actor, 'step':step, 'decision':'accept',
                                     'candidate_id':self.saved()['candidate']['id'], 'source_ref':'SYNTHETIC decision fixture'}))
        return source

    def test_old_decision_source_cannot_accept_new_candidate(self):
        self.init();self.cli('run',code=3)
        source=self.decision_source('product')
        (self.repo/'extra').write_text('new candidate');self.commit()
        self.cli('refresh',code=1);self.cli('run',code=3)
        self.cli('decide','--step','accept','--actor','product','--source',source,'--decision','accept',code=2)

    def test_environment_exit_does_not_trigger_repair(self):
        self.plan['steps'][1]['argv']=self.command('env-error','raise SystemExit(2)')
        self.plan['repair']={'argv':self.command('should-not-run','pass')};self.write_plan()
        self.init();self.cli('run',code=2)
        self.assertEqual(self.saved()['repairs'],0)

    def test_pending_external_check_is_polled_without_repair(self):
        marker=self.root/'poll-count'
        self.plan['steps'][1]['argv']=self.command('poll',f"from pathlib import Path\np=Path({str(marker)!r});n=int(p.read_text()) if p.exists() else 0\np.write_text(str(n+1))\nraise SystemExit(75 if n==0 else 0)")
        self.write_plan();self.init();self.cli('run',code=3)
        self.assertEqual(marker.read_text(),'2')
        self.assertEqual(self.saved()['repairs'],0)

    def test_review_human_can_resume_and_does_not_block_independent_work(self):
        extra=self.root/'independent'
        self.plan['steps'][2]['argv']=self.command('review-human',"import os,json\nprint(json.dumps({'candidate_id':os.environ['WORKFLOW_CANDIDATE_ID'],'reviewer':'tool','decision':'human','findings':['needs human review']}))")
        self.plan['steps'].append({'id':'independent','kind':'work','deps':[], 'ac':['AC-1'],
                                  'argv':self.command('independent',f"from pathlib import Path\nPath({str(extra)!r}).touch()")})
        self.write_plan();self.init()
        out=self.cli('run',code=3)
        self.assertTrue(extra.exists())
        self.assertIn('review',out['ready'])
        source=self.decision_source('engineer','review')
        self.cli('decide','--step','review','--actor','engineer','--source',source,'--decision','accept',code=3)
        self.assertEqual(self.cli('run',code=3)['ready'],['accept'])
        self.assertEqual(self.marker.read_text(),'x')

    def test_github_cli_environment_error_does_not_repair(self):
        adapter=CLI.with_name('github_gate.py')
        fakebin=self.root/'bin';fakebin.mkdir()
        gh=fakebin/'gh';gh.write_text('#!'+sys.executable+'\nimport sys\nprint("simulated authentication failure",file=sys.stderr)\nsys.exit(1)\n');gh.chmod(0o755)
        self.plan['steps'][1]['argv']=[sys.executable,str(adapter),'--repo','owner/repo','--pr','14','--required','browser']
        self.plan['repair']={'argv':self.command('unused-repair','pass')};self.write_plan();self.init()
        env={**os.environ,'PATH':str(fakebin)+os.pathsep+os.environ['PATH']}
        result=subprocess.run(self.args('run'),env=env,capture_output=True,text=True,timeout=15)
        self.assertEqual(result.returncode,2,result.stdout+result.stderr)
        self.assertEqual(self.saved()['repairs'],0)

    def test_external_adapter_change_requires_new_plan_review(self):
        self.init()
        Path(self.review[1]).write_text('print("changed review policy")')
        self.assertIn('plan changed',self.cli('run',code=2)['reason'])

    def test_work_cannot_silently_change_confirmed_spec(self):
        self.plan['steps'][0]['argv']=self.command('scope-change',"from pathlib import Path\nimport subprocess\nPath('spec.md').write_text('AC-1 changed')\nsubprocess.run(['git','add','.'],check=True)\nsubprocess.run(['git','commit','-qm','scope change'],check=True)")
        self.write_plan();self.init()
        self.assertIn('specification',self.cli('run',code=3)['reason'])

    def test_review_human_does_not_block_independent_external_poll(self):
        marker=self.root/'pending-count'
        self.plan['steps'][2]['argv']=self.command('human-review',"import json,os\nprint(json.dumps({'candidate_id':os.environ['WORKFLOW_CANDIDATE_ID'],'reviewer':'r','decision':'human','findings':['human review']}))")
        cmd=self.command('independent-poll',f"from pathlib import Path\np=Path({str(marker)!r});n=int(p.read_text()) if p.exists() else 0\np.write_text(str(n+1))\nraise SystemExit(75 if n==0 else 0)")
        self.plan['steps'].append({'id':'external','kind':'check','ac':['AC-1'],'deps':[],'argv':cmd})
        self.write_plan();self.init()
        self.assertIn('review',self.cli('run',code=3)['ready'])
        self.assertEqual(marker.read_text(),'2')

    def test_human_decision_remains_available_while_external_check_pending(self):
        self.plan['steps'].append({'id':'external','kind':'check','ac':['AC-1'],'deps':[],
                                  'argv':self.command('always-pending','raise SystemExit(75)')})
        self.write_plan();self.init()
        result=self.cli('run',code=2)
        self.assertIn('accept',result['ready'])
        source=self.decision_source('product')
        self.cli('decide','--step','accept','--actor','product','--source',source,'--decision','accept',code=2)
        self.assertEqual(self.saved()['steps']['accept']['status'],'passed')
        self.assertEqual(self.saved()['steps']['external']['status'],'waiting')

    def test_automatic_steps_stop_only_at_human_and_resume_without_replay(self):
        self.init()
        out=self.cli('run',code=3)
        self.assertEqual(out['ready'],['accept'])
        self.assertEqual(self.marker.read_text(),'x')
        self.cli('run',code=3)
        self.assertEqual(self.marker.read_text(),'x')
        source=self.decision_source('product')
        self.cli('decide','--step','accept','--actor','product','--source',source,'--decision','accept',code=0)
        self.cli('gate',code=0)
        self.assertEqual(self.git('rev-parse','baseline'),self.git('rev-parse','HEAD'))

    def test_candidate_change_rejects_old_checks_and_human_decision(self):
        self.init();self.cli('run',code=3)
        (self.repo/'value').write_text('changed');self.commit()
        out=self.cli('gate',code=1)
        self.assertIn('changed',out['reason'])
        self.cli('refresh',code=1)
        self.assertTrue(all(x['status']=='pending' for x in self.saved()['steps'].values()))
        self.cli('run',code=1)

    def test_base_change_invalidates_candidate_even_if_head_same(self):
        self.init();self.cli('run',code=3)
        (self.repo/'new').write_text('new');self.commit()
        self.git('branch','-f','baseline','HEAD')
        self.git('checkout','-q','HEAD~1')
        self.assertIn('changed',self.cli('gate',code=1)['reason'])

    def test_failed_check_repairs_then_revalidates_automatically(self):
        (self.repo/'value').write_text('bad');self.commit()
        self.plan['repair']={'argv':self.command('repair',"from pathlib import Path\nimport subprocess\nPath('value').write_text('good')\nsubprocess.run(['git','add','value'],check=True)\nsubprocess.run(['git','commit','-qm','repair'],check=True)")}
        self.write_plan();self.init();self.cli('run',code=3)
        state=self.saved()
        self.assertEqual(state['repairs'],1)
        self.assertTrue(any(h['status']=='failed' for h in state['history']))
        self.assertEqual(state['steps']['verify']['status'],'passed')
        self.assertEqual(self.marker.read_text(),'x')

    def test_repair_budget_bounds_loop_and_refresh_does_not_reset_budget(self):
        (self.repo/'value').write_text('bad');self.commit()
        self.plan['repair']={'argv':self.command('no-repair','pass')};self.write_plan()
        self.init();out=self.cli('run',code=3)
        self.assertIn('budget',out['reason'])
        self.cli('refresh',code=1)
        self.assertEqual(self.saved()['repairs'],1)

    def test_malformed_review_is_not_success(self):
        self.plan['steps'][2]['argv']=self.command('fake-review',"print('all good')")
        self.write_plan();self.init()
        self.assertEqual(self.cli('run',code=2)['step'],'review')

    def test_wrong_candidate_review_cannot_pass(self):
        self.plan['steps'][2]['argv']=self.command('stale-review',"import json\nprint(json.dumps({'candidate_id':'old','reviewer':'r','decision':'pass','findings':[]}))")
        self.write_plan();self.init();self.cli('run',code=2)

    def test_review_findings_trigger_rework_not_human_acceptance(self):
        self.plan['steps'][2]['argv']=self.command('review-rework',"import os,json\nprint(json.dumps({'candidate_id':os.environ['WORKFLOW_CANDIDATE_ID'],'reviewer':'r','decision':'rework','findings':['missing browser evidence']}))")
        self.write_plan();self.init()
        self.assertEqual(self.cli('run',code=1)['failed'],['review'])

    def test_changed_policy_and_dirty_workspace_fail_closed(self):
        self.init();self.plan['max_repairs']=2;self.write_plan()
        self.assertIn('plan changed',self.cli('run',code=2)['reason'])
        self.plan['max_repairs']=1;self.write_plan()
        (self.repo/'untracked').write_text('preserve me')
        self.assertIn('dirty',self.cli('run',code=2)['reason'])
        self.assertEqual((self.repo/'untracked').read_text(),'preserve me')

    def test_modified_or_deleted_logs_invalidate_gate(self):
        self.init();self.cli('run',code=3)
        receipt=json.loads((self.state/self.saved()['steps']['verify']['receipt']).read_text())
        (self.state/receipt['stdout']).write_text('forged green')
        self.assertIn('changed',self.cli('gate',code=1)['reason'])
        (self.state/receipt['stdout']).unlink()
        self.cli('gate',code=1)

    def test_changed_human_source_invalidates_gate(self):
        self.init();self.cli('run',code=3)
        source=self.decision_source('product')
        self.cli('decide','--step','accept','--actor','product','--source',source,'--decision','accept',code=0)
        source.write_text('withdrawn')
        self.cli('gate',code=1)

    def test_missing_coverage_and_cycle_rejected_before_execution(self):
        self.plan['acceptance'].append('AC-2');self.write_plan()
        self.assertIn('coverage',self.cli('init',code=2)['reason'])
        self.plan['acceptance']=['AC-1'];self.plan['steps'][0]['deps']=['review'];self.write_plan()
        self.assertIn('cycle',self.cli('init',code=2)['reason'])
        self.assertFalse(self.marker.exists())

    def test_unknown_outcome_requires_reconciliation(self):
        self.init();state=self.saved()
        state['running']={'run_id':'missing','step':self.plan['steps'][0], 'candidate':state['candidate']}
        (self.state/'state.json').write_text(json.dumps(state))
        self.assertIn('unknown',self.cli('run',code=3)['reason'])
        self.assertFalse(self.marker.exists())
        source=self.root/'inspection.txt';source.write_text(json.dumps({'actor':'operator','decision':'retry','run_id':'missing','source_ref':'fixture inspection: no external write'}))
        self.cli('reconcile','--decision','retry','--source',source,'--actor','operator',code=1)
        self.cli('run',code=3)
        self.assertEqual(self.marker.read_text(),'x')

    def test_actual_parent_crash_worker_finishes_and_resume_does_not_repeat(self):
        started=self.root/'started'
        self.plan['steps'][0]['argv']=self.command('slow',f"from pathlib import Path\nimport time\nPath({str(started)!r}).touch()\ntime.sleep(1.5)\nPath({str(self.marker)!r}).write_text('one')")
        self.write_plan();self.init()
        parent=subprocess.Popen(self.args('run'),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            deadline=time.time()+5
            while not started.exists() and time.time()<deadline:time.sleep(.02)
            self.assertTrue(started.exists())
            parent.kill();parent.wait()
            self.assertIn('active runner',self.cli('run',code=2)['reason'])
            deadline=time.time()+5
            while not list((self.state/'runs').glob('*/result.json')) and time.time()<deadline:time.sleep(.03)
            self.cli('run',code=3)
            self.assertEqual(self.marker.read_text(),'one')
            self.assertEqual(len([h for h in self.saved()['history'] if h.get('step')=='implement']),1)
        finally:
            if parent.poll() is None:parent.kill();parent.wait()

    def test_command_timeout_is_environment_failure_not_automatic_repair(self):
        self.plan['steps'][0].update(argv=self.command('timeout','import time\ntime.sleep(20)'),timeout=1)
        self.write_plan();self.init();self.cli('run',code=2)
        self.assertEqual(self.saved()['repairs'],0)

    def test_check_that_commits_candidate_cannot_pass(self):
        self.plan['steps'][1]['argv']=self.command('bad-check',"from pathlib import Path\nimport subprocess\nPath('value').write_text('changed')\nsubprocess.run(['git','add','.'],check=True)\nsubprocess.run(['git','commit','-qm','unexpected mutation'],check=True)")
        self.write_plan();self.init();self.cli('run',code=1)
        self.assertEqual(self.saved()['steps']['verify']['status'],'environment-error')

    def test_second_state_cannot_run_same_repo_concurrently(self):
        import fcntl
        self.init()
        with (self.repo/'.git/workflow-loop.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.assertIn('active runner',self.cli('run',code=2)['reason'])

    def test_declared_human_decision_cannot_precede_checks(self):
        self.init();source=self.decision_source('p')
        self.cli('decide','--step','accept','--actor','p','--source',source,'--decision','accept',code=2)


if __name__=='__main__':unittest.main()
