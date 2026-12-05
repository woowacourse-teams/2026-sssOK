"""운영 이상 판정(#932). 관찰 구간을 지난주 같은 시각과 1분 간격으로 비교해 조건이 몇 분 이어졌는지 본다.

판정은 규칙(anomaly_rules.json)만으로 결정하고 LLM은 쓰지 않는다. 에이전트는 이 결과를 받아 원인을 조사한다.
- 변화 폭(threshold): 현재 값 - 지난주 같은 시각 값. 비율 지표는 비율 차이(0.01 = 1%p)다.
- 상한(ceiling): 기준선과 상관없이 넘으면 안 되는 값. 기준선이 없는 지표(정리 배치 경과 시간 등)에 쓴다.
- 지속(minutes): 조건이 연속으로 이어진 시간. 한 번 튄 값으로 판정하지 않는다.
- 최소 표본(min_volume): 트래픽이 적은 시간대에 몇 건으로 비율이 흔들려 생기는 오탐을 막는다.

threshold·ceiling이 모두 비어 있는 규칙은 기준선을 재기 전이라 판정하지 않고 '미확정'으로 보고한다.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import math
from pathlib import Path

from . import ENVIRONMENT
from .prometheus import QueryError

RULES = Path(__file__).resolve().parent / 'anomaly_rules.json'
STEP = 60
# 중앙 Prometheus 보존 기간(15일) 안에 들어오는 비교 기준.
BASELINE_OFFSET = 7 * 86400
TRIGGERS = ('daily', 'deploy', 'alert')
FIELDS = {'name', 'stage', 'title', 'unit', 'value', 'volume', 'min_volume', 'threshold', 'ceiling', 'minutes'}


@dataclass(frozen=True)
class Rule:
    name: str
    stage: str
    title: str
    unit: str
    value: str
    minutes: int
    volume: str | None = None
    min_volume: float = 0
    threshold: float | None = None
    ceiling: float | None = None

    @property
    def decided(self) -> bool:
        return self.threshold is not None or self.ceiling is not None

    def render(self, text: str) -> str:
        return text.replace('{app}', f'job="sssok-backend",environment="{ENVIRONMENT}"')


@dataclass(frozen=True)
class Finding:
    rule: Rule
    state: str  # triggered | watch | normal | undecided | no_data | error
    longest_minutes: int = 0
    peak: float | None = None
    baseline_at_peak: float | None = None
    detail: str = ''


@dataclass
class Verdict:
    trigger: str
    start: float
    end: float
    findings: list = field(default_factory=list)

    @property
    def decision(self) -> str:
        """유지 / 관찰 연장 / 롤백 권고. 배포가 아닌 계기에서는 '롤백 권고'를 '이상'으로 읽는다."""
        states = {f.state for f in self.findings}
        if 'triggered' in states:
            return 'rollback' if self.trigger == 'deploy' else 'anomaly'
        if 'watch' in states or 'error' in states:
            return 'watch'
        return 'keep'

    def triggered(self) -> list:
        return [f for f in self.findings if f.state == 'triggered']


def load_rules(path: Path = RULES) -> list:
    try:
        raw = json.loads(path.read_text())
    except (OSError, ValueError) as error:
        raise SystemExit(f'이상 판정 규칙을 읽을 수 없습니다: {path} ({error})') from None
    rules, names = [], set()
    for item in raw.get('rules', []):
        unknown = set(item) - FIELDS
        if unknown:
            raise SystemExit(f'알 수 없는 규칙 항목 {sorted(unknown)}: {item.get("name")}')
        rule = Rule(**item)
        if rule.name in names:
            raise SystemExit(f'규칙 이름이 겹칩니다: {rule.name}')
        if rule.minutes < 1:
            raise SystemExit(f'지속 시간은 1분 이상이어야 합니다: {rule.name}')
        names.add(rule.name)
        rules.append(rule)
    return rules


def _series(prom, query: str, start: float, end: float) -> dict:
    """1분 간격 값. 결과가 여러 시계열이면 쓸 수 없으므로 거절한다(규칙은 sum·max로 하나로 모아야 한다)."""
    result = prom.range(query, start, end, STEP)
    if not result:
        return {}
    if len(result) > 1:
        raise QueryError(f'시계열이 {len(result)}개입니다. 규칙 조회식을 하나로 모으세요')
    values = {}
    for at, text in result[0]['values']:
        number = float(text)
        if not math.isnan(number):
            values[round(float(at))] = number
    return values


def _met(rule: Rule, current: float, baseline: float | None) -> bool:
    if rule.ceiling is not None and current > rule.ceiling:
        return True
    return rule.threshold is not None and baseline is not None and current - baseline >= rule.threshold


def evaluate_rule(prom, rule: Rule, start: float, end: float) -> Finding:
    if not rule.decided:
        return Finding(rule, 'undecided', detail='기준선 측정 전이라 변화 폭·상한이 비어 있음')
    # 구간 시작 시각의 점은 빼서 30분 구간이 30개 점(30분)이 되게 한다.
    first = start + STEP
    try:
        current = _series(prom, rule.render(rule.value), first, end)
        baseline = _series(prom, rule.render(rule.value), first - BASELINE_OFFSET, end - BASELINE_OFFSET)
        volume = _series(prom, rule.render(rule.volume), first, end) if rule.volume else None
    except QueryError as error:
        return Finding(rule, 'error', detail=str(error))
    if not current:
        return Finding(rule, 'no_data', detail='관찰 구간 값 없음')
    run = longest = 0
    peak = peak_base = None
    for at in sorted(current):
        value = current[at]
        before = baseline.get(at - BASELINE_OFFSET)
        enough = volume is None or volume.get(at, 0) >= rule.min_volume
        if enough and _met(rule, value, before):
            run += 1
            if longest < run:
                longest = run
            if peak is None or value > peak:
                peak, peak_base = value, before
        else:
            run = 0
    if longest >= rule.minutes:
        state = 'triggered'
    elif longest * 2 >= rule.minutes:
        state = 'watch'
    else:
        state = 'normal'
    detail = '' if baseline else '지난주 같은 시각 값 없음(상한만 판정)'
    return Finding(rule, state, longest, peak, peak_base, detail)


def evaluate(prom, rules: list, trigger: str, start: float, end: float) -> Verdict:
    if trigger not in TRIGGERS:
        raise ValueError(f'알 수 없는 계기: {trigger}')
    if end <= start:
        raise ValueError('관찰 구간의 끝이 시작보다 늦어야 합니다')
    verdict = Verdict(trigger, start, end)
    for rule in rules:
        verdict.findings.append(evaluate_rule(prom, rule, start, end))
    return verdict


def _percentile(values: list, q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, math.ceil(q * len(ordered)) - 1)]


def measure(prom, rule: Rule, start: float, end: float) -> dict:
    """평소 흔들림을 잰다. 변화 폭 후보는 정상 기간의 (현재 - 지난주) 분포 상단에서 사람이 고른다.

    조회는 하루씩 나눈다. 1분 간격으로 며칠을 한 번에 조회하면 Prometheus 점 개수 제한(11,000)을 넘는다.
    """
    values, diffs = [], []
    day = 86400
    at = start
    while at < end:
        until = min(at + day, end)
        first = at + STEP  # 하루 경계의 점이 두 번 세지지 않게 한다.
        current = _series(prom, rule.render(rule.value), first, until)
        before = _series(prom, rule.render(rule.value), first - BASELINE_OFFSET, until - BASELINE_OFFSET)
        volume = _series(prom, rule.render(rule.volume), first, until) if rule.volume else None
        for moment, value in current.items():
            if volume is not None and volume.get(moment, 0) < rule.min_volume:
                continue
            values.append(value)
            previous = before.get(moment - BASELINE_OFFSET)
            if previous is not None:
                diffs.append(value - previous)
        at = until
    return {
        'rule': rule.name, 'samples': len(values), 'diff_samples': len(diffs),
        'value': {q: _percentile(values, p) for q, p in (('p50', .5), ('p95', .95), ('p99', .99), ('max', 1))},
        'diff': {q: _percentile(diffs, p) for q, p in (('p50', .5), ('p95', .95), ('p99', .99), ('max', 1))},
    }


DECISIONS = {'rollback': '롤백 권고', 'anomaly': '이상', 'watch': '관찰 연장', 'keep': '유지'}
STATES = {'triggered': '충족', 'watch': '절반 이상 지속', 'normal': '정상', 'undecided': '미확정',
          'no_data': '값 없음', 'error': '조회 실패'}


def _format(value: float | None, unit: str) -> str:
    if value is None:
        return '-'
    if unit == 'ratio':
        return f'{value * 100:.2f}%'
    if unit == 'seconds':
        return f'{value:.2f}s'
    return f'{value:.1f}'


def summary(verdict: Verdict) -> str:
    """에이전트 입력과 사람이 읽는 보고에 함께 쓰는 평문 요약."""
    lines = [f'계기: {verdict.trigger} · 판정: {DECISIONS[verdict.decision]}']
    for f in verdict.findings:
        rule = f.rule
        line = f'- [{STATES[f.state]}] {rule.stage} / {rule.title}'
        if f.state in ('triggered', 'watch'):
            line += (f': 최대 {_format(f.peak, rule.unit)} (지난주 {_format(f.baseline_at_peak, rule.unit)}),'
                     f' {f.longest_minutes}분 지속 / 기준 {rule.minutes}분')
        if f.detail:
            line += f' · {f.detail}'
        lines.append(line)
    return '\n'.join(lines)
