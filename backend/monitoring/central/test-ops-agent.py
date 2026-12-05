#!/usr/bin/env python3
"""조사 에이전트(#932) 회귀 시험. 실제 Claude Code·GitHub·Discord 없이 실행 옵션·상한·도구 제한·중복 방지를 검사한다."""
from contextlib import redirect_stdout
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import sys
import os
import shutil
import subprocess
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from ops_report import agent, agent_mcp, agent_report, cli
from ops_report.agent_tools import MAX_POINTS, MAX_SERIES, ToolError, Tools
from ops_report.anomaly import Finding, Rule, Verdict
from ops_report.prometheus import QueryError

NOW = datetime(2026, 12, 4, 1, 0, tzinfo=timezone.utc)  # 10:00 KST
RULE = Rule(name='upload_rejected_ratio', stage='업로드 접수됨', title='업로드 파일 거절 비율', unit='ratio',
            value='rate(x{{app}}[5m])', minutes=10, threshold=0.05)
RESULT = {'title': '배포 직후 업로드 거절 비율 증가', 'summary': '배포 뒤 HEIC 업로드가 거절됨', 'inconclusive': False,
          'hypotheses': [{'cause': '새 형식 검증 누락', 'confidence': 'medium',
                          'evidence': [{'query': 'sum(rate(...))', 'observation': '거절 0.5%→12%'}]}],
          'checks': ['거절 사유 로그 확인']}


def verdict(state='triggered', trigger='deploy'):
    v = Verdict(trigger, NOW.timestamp() - 1800, NOW.timestamp())
    v.findings.append(Finding(RULE, state, 12, 0.12, 0.005))
    return v


class FakeRun:
    """subprocess.run 대역. claude가 MCP 도구를 부른 것처럼 호출 기록 파일을 쓰고 결과 JSON을 돌려준다."""

    def __init__(self, output=None, calls=(), returncode=0, raise_error=None):
        self.output = {'type': 'result', 'subtype': 'success', 'is_error': False, 'num_turns': 3,
                       'usage': {'input_tokens': 10, 'cache_creation_input_tokens': 900,
                                 'cache_read_input_tokens': 4000, 'output_tokens': 300},
                       'structured_output': RESULT} if output is None else output
        self.calls, self.returncode, self.raise_error, self.seen = calls, returncode, raise_error, None

    def __call__(self, argv, **kwargs):
        config = json.loads(Path(argv[argv.index('--mcp-config') + 1]).read_text())
        server = config['mcpServers']['sssok']
        calls_path = Path(server['args'][server['args'].index('--calls') + 1])
        self.seen = {'argv': argv, 'config': config, **kwargs, 'workdir_files': sorted(os.listdir(kwargs['cwd']))}
        with calls_path.open('a') as out:
            for call in self.calls:
                out.write(json.dumps(call) + '\n')
        if self.raise_error:
            raise self.raise_error
        stdout = self.output if isinstance(self.output, str) else json.dumps(self.output)
        return subprocess.CompletedProcess(argv, self.returncode, stdout, 'stderr tail')


class InvestigateTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.env = self.dir / '.env'
        self.env.write_text('ANTHROPIC_API_KEY=sk-ant-api03-should-not-be-used\n'
                            'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-test_token-value\n')

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def run_agent(self, run):
        return agent.investigate(verdict(), self.env, self.dir, 'http://prom:9090', claude='/bin/claude',
                                 run=run, log=lambda *_: None)

    def test_structured_result_completed(self):
        call = {'name': 'prometheus_query_range', 'input': {'query': 'q'}, 'error': False}
        result = self.run_agent(FakeRun(calls=[call, call]))
        self.assertEqual((result.status, result.result['title'], result.turns), ('completed', RESULT['title'], 3))
        self.assertEqual(len(result.tool_calls), 2)
        self.assertEqual(result.tokens, {'input': 10, 'cache_creation': 900, 'cache_read': 4000, 'output': 300})

    def test_claude_runs_with_only_read_tools_and_no_api_key(self):
        run = FakeRun()
        with patch.dict(os.environ, {'ANTHROPIC_API_KEY': 'sk-ant-api03-from-env'}):
            self.run_agent(run)
        argv, env = run.seen['argv'], run.seen['env']
        option = lambda name: argv[argv.index(name) + 1]
        self.assertEqual((argv[0], argv[1]), ('/bin/claude', '-p'))
        self.assertEqual(option('--tools'), '')  # Bash·파일·웹 등 기본 도구 전부 끔
        self.assertIn('--strict-mcp-config', argv)
        self.assertEqual(option('--allowedTools').split(','),
                         ['mcp__sssok__prometheus_query_range', 'mcp__sssok__loki_query_range',
                          'mcp__sssok__deploy_history'])
        self.assertEqual((option('--permission-mode'), option('--setting-sources')), ('dontAsk', ''))
        self.assertEqual(option('--model'), 'claude-opus-5-5')
        self.assertEqual(json.loads(option('--json-schema')), agent.RESULT_SCHEMA)
        self.assertIn('--no-session-persistence', argv)
        self.assertIn('upload_rejected_ratio', option('-p'))
        # 구독 토큰만 넘기고 API 키는 넘기지 않는다(과금 방지).
        self.assertEqual(env['CLAUDE_CODE_OAUTH_TOKEN'], 'sk-ant-oat01-test_token-value')
        self.assertNotIn('ANTHROPIC_API_KEY', env)
        self.assertNotIn('sk-ant-oat01', json.dumps(run.seen['config']))
        # 빈 작업 폴더에서 실행하고(CLAUDE.md 등 없음) 끝나면 지운다.
        self.assertEqual(run.seen['workdir_files'], ['mcp.json'])
        self.assertFalse(Path(run.seen['cwd']).exists())
        self.assertEqual(run.seen['timeout'], agent.MAX_SECONDS)

    def test_missing_oauth_token_fails_without_running(self):
        self.env.write_text('ANTHROPIC_API_KEY=sk-ant-api03-x\n')
        run = FakeRun()
        result = self.run_agent(run)
        self.assertEqual(result.status, 'failed')
        self.assertIn('CLAUDE_CODE_OAUTH_TOKEN', result.reason)
        self.assertIsNone(run.seen)

    def test_timeout_stops_and_keeps_calls(self):
        call = {'name': 'loki_query_range', 'input': {}, 'error': False}
        result = self.run_agent(FakeRun(calls=[call], raise_error=subprocess.TimeoutExpired('claude', 600)))
        self.assertEqual((result.status, len(result.tool_calls)), ('stopped', 1))
        self.assertIn('시간 상한', result.reason)

    def test_failures(self):
        for output, reason in (('not json', 'JSON이 아님'),
                               ({'subtype': 'error_during_execution', 'is_error': True, 'result': 'boom'}, 'error_during_execution'),
                               ({'subtype': 'success', 'is_error': False, 'structured_output': None}, '조사 실패'),
                               ({'subtype': 'success', 'is_error': False, 'structured_output': {'title': 'x'}}, '없음')):
            result = self.run_agent(FakeRun(output=output))
            self.assertEqual(result.status, 'failed')
            self.assertIn(reason, result.reason)


class McpServerTest(unittest.TestCase):
    def server(self, tools=None, max_calls=20):
        self.calls = Path(tempfile.mkdtemp()) / 'calls.jsonl'
        return agent_mcp.Server(tools or Tools(FakeProm()), self.calls, max_calls)

    def test_handshake_and_tool_list(self):
        stdin = io.StringIO('\n'.join(json.dumps(m) for m in (
            {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18'}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
            {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'},
            {'jsonrpc': '2.0', 'id': 3, 'method': 'resources/list'})) + '\n')
        stdout = io.StringIO()
        agent_mcp.serve(self.server(), stdin, stdout)
        replies = [json.loads(line) for line in stdout.getvalue().splitlines()]
        self.assertEqual([r['id'] for r in replies], [1, 2, 3])  # 알림에는 응답하지 않는다
        self.assertEqual(replies[0]['result']['protocolVersion'], '2025-06-18')
        self.assertEqual([t['name'] for t in replies[1]['result']['tools']],
                         ['prometheus_query_range', 'loki_query_range', 'deploy_history'])
        self.assertIn('inputSchema', replies[1]['result']['tools'][0])
        self.assertEqual(replies[2]['error']['code'], -32601)

    def test_tool_call_result_error_and_record(self):
        server = self.server()
        ok = server.handle({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {
            'name': 'prometheus_query_range', 'arguments': {'query': 'up', 'start': '2026-12-04T09:00:00+09:00',
                                                            'end': '2026-12-04T10:00:00+09:00', 'step_seconds': 60}}})
        self.assertFalse(ok['result']['isError'])
        bad = server.handle({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call',
                             'params': {'name': 'restart_server', 'arguments': {}}})
        self.assertTrue(bad['result']['isError'])
        self.assertEqual([json.loads(l)['name'] for l in self.calls.read_text().splitlines()],
                         ['prometheus_query_range', 'restart_server'])

    def test_call_budget(self):
        server = self.server(max_calls=1)
        call = {'jsonrpc': '2.0', 'method': 'tools/call',
                'params': {'name': 'deploy_history', 'arguments': {'start': 'x', 'end': 'y'}}}
        server.handle({**call, 'id': 1})
        over = server.handle({**call, 'id': 2})
        self.assertTrue(over['result']['isError'])
        self.assertIn('조사 예산', over['result']['content'][0]['text'])


class FakeProm:
    def __init__(self, result=None, fail=None):
        self.result, self.fail, self.calls = result or [], fail, []

    def range(self, query, start, end, step):
        self.calls.append((query, start, end, step))
        if self.fail:
            raise QueryError(self.fail)
        return self.result


class ToolsTest(unittest.TestCase):
    window = {'start': '2026-12-04T09:00:00+09:00', 'end': '2026-12-04T10:00:00+09:00'}

    def test_definitions_are_strict_and_read_only(self):
        names = [tool['name'] for tool in Tools.definitions()]
        self.assertEqual(names, ['prometheus_query_range', 'loki_query_range', 'deploy_history'])
        for tool in Tools.definitions():
            self.assertTrue(tool['strict'])
            self.assertFalse(tool['input_schema']['additionalProperties'])

    def test_window_validation(self):
        tools = Tools(FakeProm())
        for start, end in (('2026-12-04T09:00:00', self.window['end']), (self.window['end'], self.window['start']),
                           ('2026-12-02T09:00:00+09:00', self.window['end']), ('어제', self.window['end'])):
            with self.assertRaises(ToolError):
                tools.run('prometheus_query_range', {'query': 'up', 'start': start, 'end': end, 'step_seconds': 60})

    def test_prometheus_result_is_limited(self):
        series = [{'metric': {'i': str(i)}, 'values': [[1_796_346_000 + j, '1'] for j in range(1000)]}
                  for i in range(15)]
        prom = FakeProm(series)
        body = json.loads(Tools(prom).run('prometheus_query_range',
                                          {'query': 'up', **self.window, 'step_seconds': 1}))
        self.assertEqual((body['series_total'], len(body['series'])), (15, MAX_SERIES))
        self.assertLessEqual(sum(len(item['points']) for item in body['series']), 240)
        self.assertLessEqual(len(body['series'][0]['points']), MAX_POINTS)
        self.assertEqual(body['series'][0]['points'][-1][0], '2026-12-04T10:16:39+09:00')  # 끝 점은 남긴다
        self.assertEqual(prom.calls[0][3], 15)  # 최소 간격

    def test_query_error_and_unknown_tool(self):
        with self.assertRaisesRegex(ToolError, 'bad_data'):
            Tools(FakeProm(fail='bad_data: parse error')).run(
                'prometheus_query_range', {'query': 'up(', **self.window, 'step_seconds': 60})
        with self.assertRaises(ToolError):
            Tools(FakeProm()).run('restart_server', {})

    def test_deploy_history_needs_token(self):
        with self.assertRaisesRegex(ToolError, '토큰'):
            Tools(FakeProm()).run('deploy_history', self.window)

    def test_loki_lines_sorted_and_clipped(self):
        body = {'status': 'success', 'data': {'result': [
            {'stream': {'level': 'ERROR'}, 'values': [['1796346000000000000', 'a' * 900], ['1796346060000000000', 'b']]}]}}
        with patch('ops_report.agent_tools._get_json', return_value=body) as get:
            lines = json.loads(Tools(FakeProm()).run('loki_query_range',
                                                     {'query': '{environment="prod"}', **self.window, 'limit': 500}))
        self.assertIn('limit=100', get.call_args[0][0])
        self.assertEqual([line['line'][:1] for line in lines], ['b', 'a'])
        self.assertEqual(len(lines[1]['line']), 500)


class FakeGitHub:
    def __init__(self, open_reports=()):
        self.reports, self.created, self.comments = list(open_reports), [], []

    def open_reports(self):
        return self.reports

    def create_issue(self, title, body):
        self.created.append((title, body))
        return 950 + len(self.created)

    def comment(self, number, body):
        self.comments.append((number, body))


def investigation(status='completed'):
    return agent.Investigation(status, RESULT if status == 'completed' else None,
                               '' if status == 'completed' else '토큰 상한 도달', turns=3)


class PublishTest(unittest.TestCase):
    def setUp(self):
        self.records = agent_report.Records(':memory:')

    def test_creates_issue_with_marker_template_and_labels(self):
        github = FakeGitHub()
        action, number = agent_report.publish(github, self.records, verdict(), investigation(), NOW)
        self.assertEqual((action, number), ('issue_created', 951))
        title, body = github.created[0]
        self.assertEqual(title, '[BE] 배포 직후 업로드 거절 비율 증가')
        self.assertTrue(body.startswith('<!-- agent-report:upload_rejected_ratio -->'))
        for section in ('## 작업 내용', '## 재현 방법', '## 기대 동작 / 실제 동작', '## 완료 조건', '롤백 권고',
                        '거절 0.5%→12%', '- [ ] 거절 사유 로그 확인'):
            self.assertIn(section, body)
        self.assertEqual(agent_report.LABELS, ['bug', 'backend', 'agent-report'])

    def test_same_cause_comments_on_open_issue(self):
        github = FakeGitHub([{'number': 940, 'body': agent_report.marker(verdict()) + '\n...'},
                             {'number': 941, 'body': None}])
        action, number = agent_report.publish(github, self.records, verdict(trigger='daily'), investigation(), NOW)
        self.assertEqual((action, number, github.created), ('commented', 940, []))
        self.assertIn('같은 규칙이 다시 충족', github.comments[0][1])

    def test_daily_limit(self):
        for _ in range(agent_report.DAILY_ISSUE_LIMIT):
            self.records.record(NOW, verdict(), investigation(), 'issue_created', 1)
        action, number = agent_report.publish(FakeGitHub(), self.records, verdict(), investigation(), NOW)
        self.assertEqual((action, number), ('limit_reached', None))
        # 다음 날(KST)은 다시 만들 수 있다.
        tomorrow = datetime(2026, 12, 4, 15, 30, tzinfo=timezone.utc)
        self.assertEqual(agent_report.publish(FakeGitHub(), self.records, verdict(), investigation(), tomorrow)[0],
                         'issue_created')

    def test_stopped_investigation_still_reports_verdict(self):
        github = FakeGitHub()
        agent_report.publish(github, self.records, verdict(), investigation('stopped'), NOW)
        title, body = github.created[0]
        self.assertEqual(title, '[BE] 운영 이상 감지: upload_rejected_ratio')
        self.assertIn('조사 중단: 토큰 상한 도달', body)

    def test_dry_run_writes_nothing(self):
        github = FakeGitHub()
        with redirect_stdout(io.StringIO()):
            action, _ = agent_report.publish(github, self.records, verdict(), investigation(), NOW, dry_run=True)
        self.assertEqual((action, github.created, github.comments), ('dry_run', [], []))

    def test_discord_keeps_issue_link_and_cuts_at_sentence(self):
        long = investigation()
        long.result = {**long.result, 'summary': '정리 배치는 정상으로 보입니다. ' * 200}
        content = agent_report.discord_payload(verdict(), 'issue_created', 951, long)['content']
        self.assertLessEqual(len(content), agent_report.DISCORD_LIMIT)
        self.assertTrue(content.endswith('새 이슈: https://github.com/woowacourse-teams/2026-sssOK/issues/951'))
        self.assertIn('보입니다. …', content)
        self.assertEqual(agent_report.shorten('짧은 문장', 100), '짧은 문장')

    def test_discord_payload_mentions_nobody(self):
        payload = agent_report.discord_payload(verdict(), 'issue_created', 951, investigation())
        self.assertEqual(payload['allowed_mentions'], {'parse': []})
        self.assertIn('issues/951', payload['content'])
        self.assertLessEqual(len(payload['content']), 1900)


class ReadKeyTest(unittest.TestCase):
    def test_reads_only_named_key(self):
        with tempfile.NamedTemporaryFile('w', suffix='.env') as env:
            env.write('OTHER=x\nexport ANTHROPIC_API_KEY="sk-ant-api03-abc_DEF-1"\n')
            env.flush()
            self.assertEqual(agent_report.read_key(Path(env.name), 'ANTHROPIC_API_KEY', r'sk-ant-[A-Za-z0-9_-]+'),
                             'sk-ant-api03-abc_DEF-1')
            with self.assertRaises(RuntimeError) as error:
                agent_report.read_key(Path(env.name), 'OPS_AGENT_GITHUB_TOKEN', r'ghp_[A-Za-z0-9_]+')
            self.assertNotIn('sk-ant', str(error.exception))


class StartTimeProm:
    def __init__(self, started):
        self.started = started

    def instant(self, query, at):
        return [{'metric': {}, 'value': [at, str(self.started)]}]

    def range(self, query, start, end, step):
        return []


class WatchDeploysTest(unittest.TestCase):
    def run_watch(self, started, *extra):
        db = Path(tempfile.mkdtemp()) / 'agent.sqlite3'
        out = io.StringIO()
        with patch.object(cli, 'prometheus', return_value=StartTimeProm(started)), \
                patch.object(cli, 'respond', return_value=0) as respond, redirect_stdout(out):
            code = cli.main(['--now', NOW.isoformat(), 'watch-deploys', '--agent-db', str(db), *extra])
        return code, respond, out.getvalue(), db

    def test_waits_until_window_closes(self):
        _, respond, out, _ = self.run_watch(NOW.timestamp() - 600)
        respond.assert_not_called()
        self.assertIn('감시 중: 10/30분', out)

    def test_evaluates_once_after_30_minutes(self):
        started = NOW.timestamp() - 40 * 60
        _, respond, _, db = self.run_watch(started)
        given = respond.call_args[0][1]
        self.assertEqual((given.trigger, given.start, given.end), ('deploy', started, started + 1800))
        records = agent_report.Records(str(db))
        self.assertTrue(records.deploy_handled(started))
        records.close()

    def test_old_restart_is_only_marked(self):
        _, respond, out, _ = self.run_watch(NOW.timestamp() - 5 * 3600)
        respond.assert_not_called()
        self.assertIn('오래된', out)


class RespondTest(unittest.TestCase):
    def test_normal_daily_does_not_call_model_or_discord(self):
        args = NS(agent_db=':memory:', env_file=Path('/nonexistent'), dry_run=False)
        with patch.object(agent, 'investigate') as create, redirect_stdout(io.StringIO()):
            self.assertEqual(cli.respond(args, verdict('normal', 'daily'), NOW), 0)
        create.assert_not_called()

    def test_deploy_keep_reports_verdict_without_model(self):
        args = NS(agent_db=':memory:', env_file=Path('/nonexistent'), dry_run=True)
        out = io.StringIO()
        with patch.object(agent, 'investigate') as create, redirect_stdout(out):
            self.assertEqual(cli.respond(args, verdict('normal', 'deploy'), NOW), 0)
        create.assert_not_called()
        self.assertIn('조건을 충족한 규칙이 없어 조사하지 않았습니다', out.getvalue())


    def test_dry_run_investigates_without_github_token(self):
        env = Path(tempfile.mkdtemp()) / '.env'
        env.write_text('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-x\n')
        args = NS(agent_db=':memory:', env_file=env, dry_run=True, prometheus='http://prom', prometheus_token_file=None,
                  claude='/bin/claude')
        done = agent.Investigation('completed', RESULT)
        out = io.StringIO()
        with patch.object(agent, 'investigate', return_value=done) as run, redirect_stdout(out):
            self.assertEqual(cli.respond(args, verdict(), NOW), 1)
        run.assert_called_once()
        self.assertIn('GitHub 토큰 없음', out.getvalue())
        self.assertIn('(미리보기) 이슈 제목: [BE] ' + RESULT['title'], out.getvalue())

    def test_real_run_requires_github_token(self):
        env = Path(tempfile.mkdtemp()) / '.env'
        env.write_text('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-x\n')
        args = NS(agent_db=':memory:', env_file=env, dry_run=False, prometheus='http://prom', prometheus_token_file=None,
                  claude='/bin/claude')
        with patch.object(agent, 'investigate') as run, redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                cli.respond(args, verdict(), NOW)
        run.assert_not_called()

if __name__ == '__main__':
    unittest.main()
