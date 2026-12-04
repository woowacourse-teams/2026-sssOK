#!/usr/bin/env python3
"""조사 에이전트(#932) 회귀 시험. 실제 Claude API·GitHub·Discord 없이 루프·상한·도구 제한·중복 방지를 검사한다."""
from contextlib import redirect_stdout
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from ops_report import agent, agent_report, cli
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


def usage(n=1000):
    return NS(input_tokens=n, cache_creation_input_tokens=0, cache_read_input_tokens=0, output_tokens=n // 10)


def tool_use(name='prometheus_query_range', id='t1', **arguments):
    return NS(type='tool_use', name=name, id=id, input=arguments)


def text(value):
    return NS(type='text', text=value)


class FakeClient:
    def __init__(self, responses):
        self.responses, self.requests = list(responses), []
        self.beta = NS(messages=NS(create=self.create))

    def create(self, **request):
        self.requests.append({**request, 'messages': list(request['messages'])})
        return self.responses.pop(0)


class FakeTools:
    def __init__(self, fail=False):
        self.fail, self.calls = fail, []

    @staticmethod
    def definitions():
        return [{'name': 'prometheus_query_range'}]

    def run(self, name, arguments):
        self.calls.append((name, arguments))
        if self.fail:
            raise ToolError('HTTP 400')
        return '{"series": []}'


def response(content, stop='tool_use', tokens=1000):
    return NS(content=content, stop_reason=stop, usage=usage(tokens))


class InvestigateTest(unittest.TestCase):
    def run_agent(self, responses, tools=None, clock=None):
        client = FakeClient(responses)
        kwargs = {'clock': clock} if clock else {}
        result = agent.investigate(client, tools or FakeTools(), verdict(), log=lambda *_: None, **kwargs)
        return client, result

    def test_tool_round_then_structured_result(self):
        calls = [tool_use(id='a', query='q1', start='s', end='e', step_seconds=60),
                 tool_use(id='b', query='q2', start='s', end='e', step_seconds=60)]
        client, result = self.run_agent([response(calls), response([text(json.dumps(RESULT))], 'end_turn')])
        self.assertEqual((result.status, result.result['title'], result.turns), ('completed', RESULT['title'], 2))
        second = client.requests[1]['messages']
        # 같은 응답의 도구 결과 두 개를 한 메시지로 돌려준다.
        self.assertEqual([r['tool_use_id'] for r in second[-1]['content']], ['a', 'b'])
        self.assertEqual(second[-2], {'role': 'assistant', 'content': calls})

    def test_request_shape(self):
        client, _ = self.run_agent([response([text(json.dumps(RESULT))], 'end_turn')])
        request = client.requests[0]
        self.assertEqual(request['model'], 'claude-opus-5-5')
        self.assertEqual(request['output_config']['effort'], 'high')
        self.assertEqual(request['output_config']['format']['type'], 'json_schema')
        self.assertEqual((request['betas'], request['fallbacks']), ([agent.FALLBACK_BETA], 'default'))
        self.assertNotIn('tool_choice', request)  # Opus 5.5는 강제 도구 선택을 받지 않는다
        self.assertIn('upload_rejected_ratio', request['messages'][0]['content'])
        self.assertIn('environment=\\"prod\\"', request['messages'][0]['content'])

    def test_tool_error_is_returned_not_raised(self):
        client, result = self.run_agent([response([tool_use(query='bad', start='s', end='e', step_seconds=60)]),
                                         response([text(json.dumps(RESULT))], 'end_turn')], FakeTools(fail=True))
        returned = client.requests[1]['messages'][-1]['content'][0]
        self.assertTrue(returned['is_error'])
        self.assertIn('HTTP 400', returned['content'])
        self.assertEqual(result.status, 'completed')

    def test_stops_at_turn_limit(self):
        loop = [response([tool_use(query='q', start='s', end='e', step_seconds=60)])] * agent.MAX_TURNS
        _, result = self.run_agent(loop)
        self.assertEqual((result.status, result.turns), ('stopped', agent.MAX_TURNS))
        self.assertIn('회차 상한', result.reason)

    def test_stops_at_token_limit(self):
        big = [response([tool_use(query='q', start='s', end='e', step_seconds=60)], tokens=agent.MAX_RUN_TOKENS)]
        _, result = self.run_agent(big * 2)
        self.assertEqual((result.status, result.turns), ('stopped', 1))
        self.assertIn('토큰 상한', result.reason)

    def test_stops_at_time_limit(self):
        ticks = iter([0, 0, agent.MAX_SECONDS])
        _, result = self.run_agent([response([tool_use(query='q', start='s', end='e', step_seconds=60)])] * 3,
                                   clock=lambda: next(ticks))
        self.assertIn('시간 상한', result.reason)

    def test_refusal_max_tokens_and_bad_output_fail(self):
        for content, stop, reason in (([], 'refusal', '거절'), ([text('{')], 'max_tokens', '응답 길이'),
                                      ([text('결론은')], 'end_turn', 'JSON이 아님'),
                                      ([text('{"title": "x"}')], 'end_turn', '없음')):
            _, result = self.run_agent([response(content, stop)])
            self.assertEqual(result.status, 'failed')
            self.assertIn(reason, result.reason)

    def test_pause_turn_continues(self):
        _, result = self.run_agent([response([], 'pause_turn'), response([text(json.dumps(RESULT))], 'end_turn')])
        self.assertEqual((result.status, result.turns), ('completed', 2))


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
        with patch.object(agent, 'create_client') as create, redirect_stdout(io.StringIO()):
            self.assertEqual(cli.respond(args, verdict('normal', 'daily'), NOW), 0)
        create.assert_not_called()

    def test_deploy_keep_reports_verdict_without_model(self):
        args = NS(agent_db=':memory:', env_file=Path('/nonexistent'), dry_run=True)
        out = io.StringIO()
        with patch.object(agent, 'create_client') as create, redirect_stdout(out):
            self.assertEqual(cli.respond(args, verdict('normal', 'deploy'), NOW), 0)
        create.assert_not_called()
        self.assertIn('조건을 충족한 규칙이 없어 조사하지 않았습니다', out.getvalue())


if __name__ == '__main__':
    unittest.main()
