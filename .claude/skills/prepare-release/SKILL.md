---
name: prepare-release
description: develop에 누적된 변경의 릴리스 버전을 확정하고 포함 이슈·원본 PR을 정리해 develop 대상 릴리스 준비 PR을 만든다.
---

# 릴리스 준비 PR 생성

저장소의 `AGENTS.md` 배포 규칙을 따른다. 이 단계는 준비 PR까지이며 병합 후 승격은 `promote-to-main`에서 이어간다.

## 작업 절차

`develop → main` PR을 만들기 전에 최신 `develop`에서 아래를 확인한다.

1. `main..develop` 변경을 이슈·서비스 단위로 정리한다.
2. 루트 `VERSION`, `backend/gradle.properties`, `frontend/package.json` 의 현재 값을 읽는다.
3. `.github/backend-version-intents/*.txt` 가 있으면 이슈 번호와 `major`·`minor`·`patch` 분포를 보여준다.
4. 아직 소비하지 않은 백엔드 의도가 있거나 통합·프론트엔드 버전을 올려야 하면 곧바로 승격 PR을
   만들지 않는다. 릴리즈 준비 이슈를 만들고 최신 `develop`에서 준비 브랜치를 만든다.
5. 준비 브랜치에서 다음 명령으로 백엔드 의도를 집계한다.

```bash
bash .github/scripts/prepare-backend-version.sh
```

이 명령은 누적 의도 중 가장 높은 단계(`major > minor > patch`)를 백엔드 버전에 한 번 적용하고
소비한 의도 파일을 모두 삭제한다. 의도가 없으면 백엔드 버전을 유지한다.

6. 이번 릴리즈 전체 변경을 기준으로 루트 `VERSION` 증가 단계를 제안해 사용자에게 확인받는다.
7. 프론트엔드 변경이 있으면 `frontend/package.json` 증가 단계도 제안해 확인받는다.
8. 변경 전후 세 버전과 소비한 의도를 적는다. [릴리스 PR 본문과 담당자·라벨](../../../docs/collaboration/RELEASE_PR_GUIDE.md)에 따라 이번 릴리스에 들어갈 기능과 원본 작업 링크를 버전 조정 내역과 구분하고, 직접 실행한 검증 결과를 적는다.
9. 커밋과 PR 내용을 각각 확인받아 준비 브랜치 → `develop` PR을 만든다. 생성 요청에 릴리스 담당자와 라벨을 포함하고 반환된 PR에서 확인한다.
10. 릴리즈 준비 PR은 사람이 병합한다. 병합되기 전에는 2단계 승격 PR을 만들지 않는다.

릴리즈 준비 PR에는 버전과 의도 소비 외의 기능 변경을 섞지 않는다. 백엔드 의도가 여러 개여도 가장
높은 단계를 릴리즈당 한 번만 적용하며, 의도 파일을 일부만 소비하지 않는다.
