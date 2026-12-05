"""조사 결과를 GitHub 이슈와 디스코드로 알린다(#932). 이 파일이 에이전트 흐름에서 유일하게 쓰기를 한다.

쓰기는 모델이 아니라 이 코드가 규칙대로 한다.
- 같은 원인(충족한 규칙 묶음)의 열린 agent-report 이슈가 있으면 새로 만들지 않고 댓글을 단다.
- 하루 이슈 생성 상한을 넘으면 이슈 없이 디스코드로만 알린다.
- 담당자 지정·우선순위·닫기는 하지 않는다. 사람이 한다.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sqlite3
import urllib.error
import urllib.request

from .agent_tools import GITHUB_API, REPOSITORY
from .anomaly import DECISIONS, STATES, Verdict, summary
from .periods import KST

LABEL = 'agent-report'
LABELS = ['bug', 'backend', LABEL]
DAILY_ISSUE_LIMIT = 3
GITHUB_KEY = 'OPS_AGENT_GITHUB_TOKEN'
SCHEMA = """
CREATE TABLE IF NOT EXISTS agent_runs (
    id INTEGER PRIMARY KEY,
    started_at TEXT NOT NULL,
    trigger TEXT NOT NULL,
    window_start REAL NOT NULL,
    window_end REAL NOT NULL,
    decision TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    turns INTEGER NOT NULL DEFAULT 0,
    tokens TEXT NOT NULL DEFAULT '{}',
    action TEXT NOT NULL DEFAULT '',
    issue_number INTEGER
);
CREATE TABLE IF NOT EXISTS handled_deploys (start_time REAL PRIMARY KEY, handled_at TEXT NOT NULL);
"""


def read_key(env_file: Path, key: str, pattern: str) -> str:
    """.env에서 지정한 한 줄만 읽는다. 값은 로그·오류 문구에 넣지 않는다."""
    value = None
    for line in env_file.read_text().splitlines():
        name, sep, raw = line.strip().partition('=')
        if sep and name.strip().removeprefix('export ').strip() == key:
            value = raw.strip().strip('"').strip("'")
    if not value or not re.fullmatch(pattern, value):
        raise RuntimeError(f'{env_file}의 {key} 값이 없거나 형식이 다릅니다')
    return value


class Records:
    def __init__(self, path: str):
        if path != ':memory:':
            Path(path).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def issues_created_today(self, now: datetime) -> int:
        day = now.astimezone(KST).date().isoformat()
        rows = self.db.execute("SELECT started_at FROM agent_runs WHERE action = 'issue_created'").fetchall()
        return sum(1 for row in rows if datetime.fromisoformat(row['started_at']).astimezone(KST).date().isoformat() == day)

    def record(self, now: datetime, verdict: Verdict, investigation, action: str, issue: int | None) -> None:
        self.db.execute(
            'INSERT INTO agent_runs (started_at, trigger, window_start, window_end, decision, status, reason, turns,'
            ' tokens, action, issue_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (now.isoformat(), verdict.trigger, verdict.start, verdict.end, verdict.decision,
             investigation.status if investigation else 'skipped', investigation.reason if investigation else '',
             investigation.turns if investigation else 0,
             json.dumps(investigation.tokens if investigation else {}), action, issue))
        self.db.commit()

    def deploy_handled(self, start_time: float) -> bool:
        return self.db.execute('SELECT 1 FROM handled_deploys WHERE start_time = ?', (start_time,)).fetchone() is not None

    def mark_deploy(self, start_time: float, now: datetime) -> None:
        self.db.execute('INSERT OR IGNORE INTO handled_deploys VALUES (?, ?)', (start_time, now.isoformat()))
        self.db.commit()

    def close(self) -> None:
        self.db.close()


class GitHub:
    def __init__(self, token: str, repository: str = REPOSITORY, timeout: float = 30):
        self.token, self.repository, self.timeout = token, repository, timeout

    def _call(self, method: str, path: str, body: dict | None = None):
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(
            f'{GITHUB_API}/repos/{self.repository}{path}', data=data, method=method,
            headers={'Authorization': f'Bearer {self.token}', 'Accept': 'application/vnd.github+json',
                     'User-Agent': 'sssok-ops-agent', 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            raise RuntimeError(f'GitHub {method} {path.split("?")[0]}: HTTP {error.code}') from None

    def open_reports(self) -> list:
        return self._call('GET', f'/issues?labels={LABEL}&state=open&per_page=50')

    def create_issue(self, title: str, body: str) -> int:
        return self._call('POST', '/issues', {'title': title, 'body': body, 'labels': LABELS})['number']

    def comment(self, number: int, body: str) -> None:
        self._call('POST', f'/issues/{number}/comments', {'body': body})


def fingerprint(verdict: Verdict) -> str:
    """같은 원인 판단 기준: 충족한 규칙 묶음. 계기(배포·일간·알림)가 달라도 같은 묶음이면 같은 이슈로 모은다."""
    return '+'.join(sorted(f.rule.name for f in verdict.triggered())) or 'none'


def marker(verdict: Verdict) -> str:
    return f'<!-- {LABEL}:{fingerprint(verdict)} -->'


def _kst(at: float) -> str:
    return datetime.fromtimestamp(at, KST).strftime('%Y-%m-%d %H:%M')


def _evidence(investigation) -> str:
    if investigation is None:
        return '- 조사를 실행하지 않음'
    if investigation.status != 'completed':
        return f'- 조사 중단: {investigation.reason} (도구 호출 {len(investigation.tool_calls)}회)'
    result, lines = investigation.result, []
    for item in result['hypotheses']:
        lines.append(f"- **{item['cause']}** (확신도 {item['confidence']})")
        lines += [f"  - `{e['query']}` → {e['observation']}" for e in item['evidence']]
    if result['inconclusive']:
        lines.append('- 원인을 특정하지 못함')
    return '\n'.join(lines) or '- 가설 없음'


def issue_body(verdict: Verdict, investigation) -> str:
    result = investigation.result if investigation and investigation.status == 'completed' else None
    checks = '\n'.join(f'- [ ] {item}' for item in (result['checks'] if result else [])) or '- [ ] 사람이 원인 확인'
    rows = '\n'.join(
        f'| {f.rule.stage} | {f.rule.title} | {STATES[f.state]} | {f.longest_minutes}분 / {f.rule.minutes}분 |'
        for f in verdict.findings if f.state in ('triggered', 'watch'))
    return f"""{marker(verdict)}
> 운영 이상 조사 에이전트(#932)가 등록한 이슈입니다. 담당자 지정·우선순위·닫기는 사람이 합니다. 오탐이면 닫아 주세요.

## 작업 내용
- {result['summary'] if result else '규칙 판정이 이상으로 본 구간. 조사 결과는 아래 참고'}

## 작업 범위
- [ ] Frontend
- [x] Backend

## 재현 방법
1. 관찰 구간: {_kst(verdict.start)} ~ {_kst(verdict.end)} (KST), 계기: {verdict.trigger}
2. 비교 기준: 지난주 같은 시각

## 기대 동작 / 실제 동작
- 판정: **{DECISIONS[verdict.decision]}**

| 단계 | 지표 | 상태 | 지속 / 기준 |
| --- | --- | --- | --- |
{rows}

## 원인 가설 (1차 조사)
{_evidence(investigation)}

## 완료 조건 (Acceptance Criteria)
{checks}

## 참고 사항
- 롤백 실행·근본 원인 분석은 사람이 합니다.
- 조사 비용: 회차 {investigation.turns if investigation else 0}, 토큰 {json.dumps(investigation.tokens if investigation else {})}
"""


def comment_body(verdict: Verdict, investigation) -> str:
    return (f'같은 규칙이 다시 충족됐습니다.\n\n- 관찰 구간: {_kst(verdict.start)} ~ {_kst(verdict.end)} (KST), '
            f'계기: {verdict.trigger}, 판정: **{DECISIONS[verdict.decision]}**\n\n'
            f'```\n{summary(verdict)}\n```\n\n### 조사\n{_evidence(investigation)}')


def publish(github, records: Records, verdict: Verdict, investigation, now: datetime, dry_run: bool = False,
            log=print) -> tuple[str, int | None]:
    """(action, issue_number). action: commented | issue_created | limit_reached | dry_run"""
    title = '[BE] ' + ((investigation.result['title'] if investigation and investigation.status == 'completed'
                        else None) or f'운영 이상 감지: {fingerprint(verdict)}')
    if dry_run:
        log(f'(미리보기) 이슈 제목: {title}\n{issue_body(verdict, investigation)}')
        return 'dry_run', None
    existing = next((item for item in github.open_reports() if marker(verdict) in (item.get('body') or '')), None)
    if existing:
        github.comment(existing['number'], comment_body(verdict, investigation))
        return 'commented', existing['number']
    if records.issues_created_today(now) >= DAILY_ISSUE_LIMIT:
        return 'limit_reached', None
    return 'issue_created', github.create_issue(title[:200], issue_body(verdict, investigation))


DISCORD_LIMIT = 2000


def shorten(text: str, limit: int) -> str:
    """limit 안에서 문장(또는 줄) 경계로 자르고 생략 표시를 붙인다."""
    if len(text) <= limit:
        return text
    cut = text[:limit - 2]
    end = max(cut.rfind('다. '), cut.rfind('. '), cut.rfind('\n'))
    if end >= limit // 2:
        cut = cut[:end + 1]
    return cut.rstrip() + ' …'


def discord_payload(verdict: Verdict, action: str, issue: int | None, investigation) -> dict:
    link = f'https://github.com/{REPOSITORY}/issues/{issue}' if issue else None
    head = f'**[운영 이상 조사] {DECISIONS[verdict.decision]}** · {verdict.trigger} · ' \
           f'{_kst(verdict.start)} ~ {_kst(verdict.end)} KST'
    block = '```\n' + shorten(summary(verdict), 1200) + '\n```'
    if investigation is not None and investigation.status == 'completed':
        detail = investigation.result['summary']
    elif investigation is not None:
        detail = f'조사 중단: {investigation.reason}'
    else:
        detail = ''
    tail = {'issue_created': f'새 이슈: {link}', 'commented': f'기존 이슈에 덧붙임: {link}',
            'limit_reached': f'오늘 이슈 생성 상한({DAILY_ISSUE_LIMIT}건)에 도달해 디스코드로만 알립니다.',
            'verdict_only': '조건을 충족한 규칙이 없어 조사하지 않았습니다.'}.get(action, '')
    # 이슈 링크(tail)는 자르지 않는다. 남는 길이 안에서 조사 요약만 문장 단위로 줄인다.
    room = DISCORD_LIMIT - 100 - len(head) - len(block) - len(tail)
    lines = [head, block, shorten(detail, max(room, 0)) if detail else '', tail]
    return {'content': '\n'.join(line for line in lines if line), 'allowed_mentions': {'parse': []}}


def now_utc() -> datetime:
    return datetime.now(timezone.utc)
