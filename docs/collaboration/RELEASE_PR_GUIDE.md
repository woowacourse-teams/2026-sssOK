# 릴리스 PR 본문과 담당자·라벨

준비·승격·운영 배포 PR은 [저장소의 PR 템플릿](../../.github/pull_request_template.md)을 사용한다. `변경 사항`에는 기능이나 사용자 영향별로 짧은 소제목을 붙이고 **무엇이 달라지는지**를 한 줄씩 적는다. 같은 기능의 후속 작업은 한 항목에 묶고 원본 PR을 각각 연결한다.

- 준비·승격은 최신 `main..develop`, 운영 배포는 `deploy..main` 범위에서 포함된 작업을 확인한다. 승격·준비를 위한 병합 커밋을 기능으로 중복 집계하지 않는다. 앞 단계 PR이 있으면 그 PR도 연결한다.
- 원본 PR의 URL과 연결 이슈는 `gh pr view <번호> --json url,body,headRefName,closingIssuesReferences`로 확인한다. 연결 목록이 비어 있으면 본문·원본 브랜치에서 후보를 찾고 실제 이슈 제목과 URL을 확인한다. 관계가 확인되지 않으면 원본 PR만 연결한다. 과거 릴리스 본문의 맨숫자에는 이슈와 PR이 섞여 있다.
- 예시 — **사진 업로드**: 휴대폰에서 HEIC 사진을 선택하고 서버에 업로드할 수 있다. [프론트엔드 이슈 #893](https://github.com/woowacourse-teams/2026-sssOK/issues/893) · [PR #894](https://github.com/woowacourse-teams/2026-sssOK/pull/894) · [백엔드 이슈 #881](https://github.com/woowacourse-teams/2026-sssOK/issues/881) · [PR #883](https://github.com/woowacourse-teams/2026-sssOK/pull/883).
- `관련 이슈`의 `Closes #번호`는 해당 PR이 마치는 추적 이슈에 쓴다. 포함된 개별 작업은 설명 끝에 일반 Markdown 링크로 남긴다. 준비 PR에는 세 버전과 소비한 의도, 승격에는 후보 커밋 검증, 배포에는 마이그레이션·설정 등 실제 운영 영향을 적는다. 확인한 테스트만 체크한다. [이전 승격 PR #912](https://github.com/woowacourse-teams/2026-sssOK/pull/912) · [이전 운영 배포 PR #913](https://github.com/woowacourse-teams/2026-sssOK/pull/913)

**PR 메타데이터.** 일반 작업은 연결 이슈, 릴리스는 해당 릴리스 이슈의 담당자와 성격·영역 라벨을 `gh issue view <번호> --json assignees,labels`로 확인한다. 명시한 담당자와 실제 변경 범위를 우선하며, 담당자가 비어 있고 작업자가 본인이라면 로그인 계정을 사용한다. 준비·승격·배포의 작업 성격은 통상 `chore`다. 현재 저장소에 있는 라벨명을 사용한다.

본문과 메타데이터를 함께 검토한 뒤 `gh pr create` 한 번에 `--base`, `--head`, `--title`, `--body-file`, 담당자별 `--assignee`, 라벨별 `--label`을 전달한다. 결과는 `gh pr view <번호> --json url,baseRefName,headRefName,assignees,labels`로 확인한다. 같은 head/base에 PR이 이미 생겼으면 기존 PR에 누락된 값만 보완한다. 리뷰어 지정은 CODEOWNERS에 맡긴다.
