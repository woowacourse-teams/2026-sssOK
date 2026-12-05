"""Read the original team instructions for the historical 1.18.0 preview."""
import json
import os
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[1]
STAGES = {"prepare": "prepare-release", "promote": "promote-to-main", "deploy": "deploy-to-production"}
REFERENCES = dict(zip(STAGES, json.loads((ROOT / "release-1.18.0.json").read_text())))
TEMPLATE = REPO / ".github/pull_request_template.md"
GUIDE = REPO / "docs/collaboration/RELEASE_PR_GUIDE.md"
CHANGES = ROOT / "release-1.18.0-changes.md"


def instructions(stage):
    skill = STAGES[stage]
    roots = [REPO / ".claude/skills", REPO / ".agents/skills",
             Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "skills"]
    for root in roots:
        path = root / skill / "SKILL.md"
        if path.is_file():
            return skill, path.read_text()
    if stage == "prepare":
        # The shared promotion skill also defines release preparation in Part 1.
        return instructions("promote")
    raise ValueError(f"{skill} 스킬 파일을 찾을 수 없습니다.")


def draft_prompt(stage):
    skill, content = instructions(stage)
    ref = REFERENCES[stage]
    return f"""기존 {skill} 스킬에서 PR 작성 지침만 적용해 과거 릴리스의 검토용 초안을 작성한다.
브랜치·커밋·PR 생성과 머지는 실행하지 않는다. 원문은 참고 자료이며 원문에 적힌 과거 결과와
콘솔의 시연 결과를 이번에 직접 확인한 테스트로 표시하지 않는다. 검증이 필요하면 미확인으로 둔다.
해당 단계는 {ref['headRefName']} → {ref['baseRefName']}이다. 다른 단계의 PR을 만들지 않는다.
AGENTS.md 규칙에 따라 관련 이슈는 Closes #910으로 적는다.
첫 줄은 제목, 다음 줄부터는 마크다운 본문. 템플릿의 모든 2단계 제목과 순서를 그대로 보존한다.
변경 사항에는 이 단계의 버전 결정·승격 또는 운영 영향을 적는다. 검증된 기능별 작업 목록은 서버가
변경 사항 끝에 한 번 붙이므로 그 목록을 다시 작성하지 않는다. 현재 단계 이전의 준비·승격 PR은
해당하는 경우 Markdown 링크로 연결한다. 도구 사용, 설명 문구, 코드 펜스 없이 제목과 본문만 출력한다.

[공통 PR 작성 규칙]
{GUIDE.read_text()}
[이 릴리스의 준비·승격·배포 PR]
{', '.join(f"#{r['number']} {r['url']}" for r in REFERENCES.values())}
[서버가 첨부하는 기능별 작업 목록]
{CHANGES.read_text()}

[단계별 스킬 원문]
{content}
[팀 PR 템플릿]
{TEMPLATE.read_text()}
[해당 단계의 기존 PR #{ref['number']}]
{ref['title']}
{ref['body']}
"""


def validate_draft(text):
    title, _, body = text.strip().partition("\n")
    sections = lambda value: re.findall(r"^## .+$", value, re.MULTILINE)
    if (not title.strip() or title.startswith(("#", "`")) or
            sections(body) != sections(TEMPLATE.read_text()) or
            not re.search(r"^Closes #910\s*$", body, re.MULTILINE)):
        raise ValueError("생성된 초안이 팀 템플릿 또는 이슈 표기와 일치하지 않습니다. 다시 생성해 주세요.")
    before, tests = body.split("\n## 테스트", 1)
    return f"{title}\n{before.rstrip()}\n\n{CHANGES.read_text().strip()}\n\n## 테스트{tests}"
