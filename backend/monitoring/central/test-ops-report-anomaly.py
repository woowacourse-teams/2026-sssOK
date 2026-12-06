#!/usr/bin/env python3
"""이상 판정(#932) 회귀 시험. 실제 Prometheus 없이 지속 시간·기준선·최소 표본·상한·조회 실패를 검사한다."""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from ops_report import anomaly, cli
from ops_report.anomaly import BASELINE_OFFSET, STEP, Rule, evaluate, evaluate_rule, load_rules, measure
from ops_report.prometheus import QueryError

START = 1_764_000_000  # 1분 경계
VALUE = 'rate(x{{app}}[5m])'
VOLUME = 'increase(x_count{{app}}[5m])'


def rule(**overrides):
    base = dict(name='r', stage='단계', title='지표', unit='ratio', value=VALUE, minutes=10, threshold=0.05)
    base.update(overrides)
    return Rule(**base)


class FakeProm:
    """조회식별로 (시각 → 값) 함수를 돌려준다. 기준선 구간은 START보다 앞선 시각으로 구분한다."""

    def __init__(self, current=None, baseline=None, volume=None, fail=None, series=1, split=START):
        self.current, self.baseline, self.volume, self.split = current, baseline, volume, split
        self.fail, self.series, self.calls = fail, series, []

    def range(self, query, start, end, step):
        self.calls.append((query, start, end, step))
        if self.fail:
            raise QueryError(self.fail)
        if 'x_count' in query:
            source = self.volume
        else:
            source = self.baseline if start < self.split - BASELINE_OFFSET / 2 else self.current
        if source is None:
            return []
        values = [[at, str(source(at))] for at in range(int(start), int(end) + 1, step)
                  if source(at) is not None]
        return [{'metric': {}, 'values': values}] * self.series


def minute(at):
    return (at - START) // STEP


class EvaluateRuleTest(unittest.TestCase):
    end = START + 30 * STEP

    def test_triggers_when_condition_lasts_for_rule_minutes(self):
        prom = FakeProm(current=lambda at: 0.10 if 5 <= minute(at) < 15 else 0.01, baseline=lambda at: 0.01)
        found = evaluate_rule(prom, rule(), START, self.end)
        self.assertEqual(found.state, 'triggered')
        self.assertEqual(found.longest_minutes, 10)
        self.assertAlmostEqual(found.peak, 0.10)
        self.assertAlmostEqual(found.baseline_at_peak, 0.01)

    def test_short_spike_is_watch_not_trigger(self):
        prom = FakeProm(current=lambda at: 0.10 if 5 <= minute(at) < 11 else 0.01, baseline=lambda at: 0.01)
        self.assertEqual(evaluate_rule(prom, rule(), START, self.end).state, 'watch')

    def test_interrupted_condition_does_not_add_up(self):
        # 4분 + 1분 쉼 + 4분 = 8분이 충족됐어도 연속은 4분이다.
        on = {5, 6, 7, 8, 10, 11, 12, 13}
        prom = FakeProm(current=lambda at: 0.10 if minute(at) in on else 0.01, baseline=lambda at: 0.01)
        found = evaluate_rule(prom, rule(), START, self.end)
        self.assertEqual(found.longest_minutes, 4)
        self.assertEqual(found.state, 'normal')

    def test_same_as_last_week_is_normal(self):
        prom = FakeProm(current=lambda at: 0.10, baseline=lambda at: 0.09)
        self.assertEqual(evaluate_rule(prom, rule(), START, self.end).state, 'normal')

    def test_low_volume_minutes_are_ignored(self):
        prom = FakeProm(current=lambda at: 0.5, baseline=lambda at: 0.0, volume=lambda at: 3)
        found = evaluate_rule(prom, rule(volume=VOLUME, min_volume=20), START, self.end)
        self.assertEqual(found.state, 'normal')
        self.assertEqual(found.longest_minutes, 0)

    def test_ceiling_triggers_without_baseline(self):
        prom = FakeProm(current=lambda at: 900, baseline=None)
        found = evaluate_rule(prom, rule(unit='seconds', threshold=None, ceiling=600, minutes=5), START, self.end)
        self.assertEqual(found.state, 'triggered')
        self.assertIn('지난주 같은 시각 값 없음', found.detail)

    def test_threshold_needs_baseline(self):
        prom = FakeProm(current=lambda at: 0.9, baseline=None)
        self.assertEqual(evaluate_rule(prom, rule(), START, self.end).state, 'normal')

    def test_undecided_rule_is_not_queried(self):
        prom = FakeProm(current=lambda at: 1.0)
        found = evaluate_rule(prom, rule(threshold=None), START, self.end)
        self.assertEqual(found.state, 'undecided')
        self.assertEqual(prom.calls, [])

    def test_no_data_and_query_error(self):
        self.assertEqual(evaluate_rule(FakeProm(), rule(), START, self.end).state, 'no_data')
        found = evaluate_rule(FakeProm(fail='HTTP 503'), rule(), START, self.end)
        self.assertEqual((found.state, found.detail), ('error', 'HTTP 503'))

    def test_multiple_series_are_rejected(self):
        found = evaluate_rule(FakeProm(current=lambda at: 1.0, series=2), rule(), START, self.end)
        self.assertEqual(found.state, 'error')

    def test_baseline_is_queried_one_week_earlier_with_app_selector(self):
        prom = FakeProm(current=lambda at: 0.0, baseline=lambda at: 0.0)
        evaluate_rule(prom, rule(), START, self.end)
        (query, start, end, step), (_, base_start, base_end, _) = prom.calls[:2]
        self.assertEqual(query, 'rate(x{job="sssok-backend",environment="prod"}[5m])')
        self.assertEqual(start, START + STEP)
        self.assertEqual((base_start, base_end), (START + STEP - BASELINE_OFFSET, self.end - BASELINE_OFFSET))
        self.assertEqual(step, STEP)


class VerdictTest(unittest.TestCase):
    end = START + 30 * STEP

    def verdict(self, trigger, current):
        return evaluate(FakeProm(current=current, baseline=lambda at: 0.0), [rule()], trigger, START, self.end)

    def test_decision_by_trigger(self):
        high = lambda at: 0.2
        self.assertEqual(self.verdict('deploy', high).decision, 'rollback')
        self.assertEqual(self.verdict('daily', high).decision, 'anomaly')
        self.assertEqual(self.verdict('deploy', lambda at: 0.0).decision, 'keep')

    def test_query_failure_is_not_reported_as_keep(self):
        verdict = evaluate(FakeProm(fail='down'), [rule()], 'deploy', START, self.end)
        self.assertEqual(verdict.decision, 'watch')

    def test_summary_shows_numbers_and_duration(self):
        text = anomaly.summary(self.verdict('deploy', lambda at: 0.2))
        self.assertIn('판정: 롤백 권고', text)
        self.assertIn('최대 20.00% (지난주 0.00%), 30분 지속 / 기준 10분', text)

    def test_rejects_bad_window_and_trigger(self):
        with self.assertRaises(ValueError):
            evaluate(FakeProm(), [rule()], 'deploy', self.end, START)
        with self.assertRaises(ValueError):
            evaluate(FakeProm(), [rule()], 'cron', START, self.end)


class RulesFileTest(unittest.TestCase):
    def test_shipped_rules_load_and_render(self):
        rules = load_rules()
        self.assertGreaterEqual(len(rules), 10)
        for item in rules:
            for text in filter(None, (item.value, item.volume)):
                rendered = item.render(text)
                self.assertNotIn('{app}', rendered)
                self.assertEqual(rendered.count('{'), rendered.count('}'), item.name)
                self.assertIn('environment="prod"', rendered)
            if item.volume:
                self.assertGreater(item.min_volume, 0, item.name)

    def test_shipped_rules_use_measured_ceilings(self):
        # 2026-12-04 운영 14일 측정으로 상한만 정했다(README 근거 표). 트래픽이 적어 지난주 대비 변화 폭은 쓰지 않는다.
        # 운영에 아직 없는 SSE 지표는 근거가 없어 미확정으로 둔다.
        rules = {item.name: item for item in load_rules()}
        undecided = {name for name, item in rules.items() if not item.decided}
        self.assertEqual(undecided, {'sse_send_failure_ratio', 'sse_delivery_mean'})
        self.assertTrue(all(item.threshold is None for item in rules.values()))
        self.assertEqual(rules['thumbnail_ready_p95'].ceiling, 600)

    def test_rejects_unknown_field_duplicate_and_bad_minutes(self):
        cases = [
            [dict(name='a', stage='s', title='t', unit='ratio', value='v', minutes=5, typo=1)],
            [dict(name='a', stage='s', title='t', unit='ratio', value='v', minutes=5)] * 2,
            [dict(name='a', stage='s', title='t', unit='ratio', value='v', minutes=0)],
        ]
        for rules in cases:
            with tempfile.NamedTemporaryFile('w', suffix='.json') as handle:
                json.dump({'rules': rules}, handle)
                handle.flush()
                with self.assertRaises(SystemExit):
                    load_rules(Path(handle.name))


class MeasureTest(unittest.TestCase):
    def test_splits_by_day_and_reports_diff_distribution(self):
        prom = FakeProm(current=lambda at: 0.02 + (minute(at) % 100) / 10000, baseline=lambda at: 0.02,
                        volume=lambda at: 0 if minute(at) % 10 == 0 else 50)
        stats = measure(prom, rule(volume=VOLUME, min_volume=20), START, START + 2 * 86400)
        self.assertEqual(len({call[1] for call in prom.calls if 'x_count' not in call[0]}), 4)  # 이틀 × (현재·기준선)
        self.assertGreater(stats['samples'], 2500)
        self.assertEqual(stats['samples'], stats['diff_samples'])
        self.assertAlmostEqual(stats['diff']['max'], 0.0099)
        self.assertLessEqual(stats['diff']['p95'], stats['diff']['p99'])


class CliTest(unittest.TestCase):
    NOW = 1_796_346_000  # 2026-12-04T10:00:00+09:00

    def run_cli(self, *argv, prom):
        out = io.StringIO()
        with patch.object(cli, 'prometheus', return_value=prom), redirect_stdout(out):
            code = cli.main(['--now', '2026-12-04T10:00:00+09:00', *argv])
        return code, out.getvalue()

    def rules_file(self, **overrides):
        handle = tempfile.NamedTemporaryFile('w', suffix='.json', delete=False)
        item = dict(name='r', stage='s', title='t', unit='ratio', value='v', minutes=10, threshold=0.05)
        item.update(overrides)
        json.dump({'rules': [item]}, handle)
        handle.close()
        self.addCleanup(Path(handle.name).unlink)
        return handle.name

    def test_anomaly_exit_code_and_json(self):
        path = self.rules_file()
        code, out = self.run_cli('anomaly', '--trigger', 'deploy', '--rules', path, '--json',
                                 prom=FakeProm(current=lambda at: 0.3, baseline=lambda at: 0.0, split=self.NOW))
        self.assertEqual(code, 1)
        body = json.loads(out)
        self.assertEqual(body['decision'], 'rollback')
        self.assertEqual(body['end'] - body['start'], 30 * 60)
        code, _ = self.run_cli('anomaly', '--rules', path,
                               prom=FakeProm(current=lambda at: 0.0, baseline=lambda at: 0.0, split=self.NOW))
        self.assertEqual(code, 0)

    def test_baseline_days_limited_by_retention(self):
        with self.assertRaises(SystemExit), redirect_stdout(io.StringIO()), patch('sys.stderr', io.StringIO()):
            cli.main(['anomaly-baseline', '--days', '8'])


if __name__ == '__main__':
    unittest.main()
