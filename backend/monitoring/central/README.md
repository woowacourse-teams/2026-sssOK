## 운영 일간·주간 보고 (#603)

중앙 서버에서 매일 09:00 KST에 운영(`environment="prod"`) 지표를 조회·집계해 SQLite에 저장하고,
Discord `#지표-매일-요약` 채널로 정해진 형식의 보고서를 보낸다. 기존 알림(`#서버-알림`)과 웹훅을 공유하지 않는다. 숫자와 규칙으로 확인한 사실만 쓰며
원인 추론·LLM 분석·디스코드 봇은 이번 범위가 아니다.

### 구성

| 파일 (`ops_report/`) | 역할 |
| --- | --- |
| `periods.py` | KST 일간·주간 경계. 월요일 실행은 전날 일간 + 지난주(월 00:00 ~ 이번 주 월 00:00) 주간 |
| `queries.py` | 지표·조회식. 모든 조회식은 `environment="prod"` 고정, 상태 검사·Actuator·SSE 제외 |
| `prometheus.py` · `collect.py` | loopback Prometheus GET 조회 → 원시 관측값. 지표별 실패를 분리 |
| `aggregate.py` | 파생 지표(오류율·p95·수집률), 일간 → 주간 재집계, 이전 기간 비교 |
| `store.py` | SQLite 스키마·저장·실행/발송 기록 |
| `message.py` · `discord.py` | 보고서 작성, 웹훅 발송(메시지 ID 수신) |
| `service.py` · `cli.py` | 실행 흐름, 중복 방지, 명령 |
| `sssok-ops-report.service` · `.timer` | systemd 예약 실행 |

```text
timer 09:00 KST → 대상 날짜 결정 → 누락 일간 집계 복구(발송 없음) → 전날·대상일 조회·저장
              → (월요일) 7일 일간 값 재집계·전주 비교 → 메시지 작성 → 발송 기록 확인 → Discord → 결과 저장
```

### 지표와 해석

| 영역 | 보고 값 | 계산 |
| --- | --- | --- |
| 이용량 | 요청 수, 전 기간 대비 증감, 상위 3개 API | `increase()` 합계. 관측 기반 추정치 |
| 오류 | 5xx 건수·비율(요청 수와 함께), 5xx 발생 API | 주간은 두 지표가 함께 조회된 날의 5xx 합계 / 요청 합계 |
| 응답 시간 | 기간 전체 p95, 느린 API(요청 20건 이상), 5분 구간 p95 최대(5분 요청 20건 이상) | 버킷 증가량을 합산해 `histogram_quantile`과 같은 보간 |
| 미디어 | 업로드 거절, 썸네일 제출 거절·실패·재시도·영구 실패, 다운로드 실패·성공 | 거절·재시도는 확인 대상이며 장애 판정이 아니다 |
| 서버 자원 | CPU 피크(전체 코어 **5분 평균**의 최댓값), 메모리·루트 디스크 최소 여유 | 1분 간격 subquery |
| 관측 신뢰도 | 대상별 수집 성공률(`up=1` 기준), `up=0` 기록 수, Alloy 로그 폐기·전송 실패 | 수집 실패를 서비스 중단으로 단정하지 않는다 |
| 기준 초과 구간 | 기존 알림 규칙의 firing 구간(`ALERTS`), 횟수·관측 시간, 주간 2일 이상 반복 | 1분 간격 관측값. 발송 여부와 무관 |

- 일별 오류율·p95를 평균하지 않는다. 주간 p95는 7일 버킷 증가량을 합친 뒤 계산하고, 버킷 경계가
  다른 날이 섞이면 해당 p95를 **비교 불가**로 표시한다.
- 상태는 `ok`(전체 기간) · `partial`(일부 일자) · `no_data`(시계열·수집 기록 없음) · `no_requests`(요청 0) ·
  `error`(조회 실패) · `incomparable`로 구분한다. 5xx·실패 결과처럼 처음 발생할 때 생기는 카운터만,
  같은 기간에 해당 수집 대상의 **수집 성공** 기록이 있을 때 "시계열 없음 = 0"으로 본다. 하루 종일
  `up=0`이면 0이 아니라 데이터 없음이다.
- 주간 오류율은 5xx와 요청 수가 모두 정상 조회된 날만 묶어 계산한다. 공통 날짜가 7일보다 적으면
  일부 기간(공통 관측일 n/7일)으로 표시한다.
- 이전 값이 0이면 증감률 대신 "신규 발생", 둘 다 0이면 생략, 이전 기간이 없거나 일부 기간이면
  "비교 데이터 부족"·"비교 생략"으로 표시한다.
- 수집 성공률이 99% 미만이면 누락·실패 구간을 정상으로 계산하지 않았다고 표시한다. 기준 초과 구간도 관측된 구간만이다.
- 기간 경계는 `[기간]` 범위의 instant query이므로 마지막 수집 간격만큼의 경계 오차가 있다.
- Prometheus 보존은 15일·2GB다. 15일보다 오래된 날은 조회하지 않고 추정해 채우지 않으며,
  용량 제한으로 더 일찍 지워진 구간은 수집 성공률로 드러난다.

### 저장 데이터

DB: `/var/lib/sssok-ops-report/report.sqlite3` (systemd `StateDirectory`, 700). 코드 배포 폴더
`/home/ec2-user/monitoring`과 분리되어 중앙 CD의 백업·복구·파일 교체 대상이 아니다.

| 테이블 | 내용 |
| --- | --- |
| `reports` | 보고서 ID, 스키마 버전, 종류, 환경, 기간, 상태(complete/partial/failed). (환경, 종류, 시작)이 유일 |
| `observations` | 지표, 차원(API·job 등), 값, 단위, 계산 방식, 상태, 상세, 파생 여부 |
| `comparisons` · `links` | 이전 기간 값·증감·비교 상태·이전 보고서 ID, 기간이 반영된 Grafana 링크 |
| `distributions` | 응답 시간 버킷 경계별 증가량(전체·API별). 주간 재집계에 사용 |
| `threshold_intervals` | 알림 규칙별 기준 초과 구간 |
| `runs` · `deliveries` · `delivery_attempts` | 실행 상태, 발송 대상·payload·메시지 ID·상태(sending/sent/failed/unknown)·시도 이력 |

웹훅 주소는 DB·로그·저장소에 남기지 않는다. 완료된 일간 집계는 재실행 시 재사용하고, 부분·실패
집계는 보존 기간 안에서 다시 조회해 같은 행을 갱신한다. 발송된 payload는 그대로 보관된다.
자동 정리는 하지 않으며 하루 수천 행(대부분 API별 버킷) 수준이다. 디스크 여유는 호스트 알림으로 함께 본다.

백업은 실행 중에도 일관된 사본을 만드는 명령을 쓴다. 서버 디스크 손실 대비는 사본을 서버 밖에 보관한다.

```bash
cd /home/ec2-user/monitoring
python3 -B -m ops_report --db /var/lib/sssok-ops-report/report.sqlite3 backup \
  --to "/home/ec2-user/monitoring/backups/ops-report-$(date +%Y%m%d).sqlite3"
```

복원은 timer를 멈춘 뒤 사본을 같은 경로에 `ubuntu` 소유·600으로 복사하고 timer를 다시 켠다.

### 설치 (중앙 서버, 최초 1회)

1. 이 변경을 develop에 병합하고 해당 커밋으로 **중앙 CD**를 실행한다. CD는 `ops_report/`의 코드와
   유닛 파일을 `/home/ec2-user/monitoring/ops_report/`에 배치·백업·복구하지만 systemd에는 설치하지 않는다.
   컨테이너 서비스·Compose는 바뀌지 않는다.
2. 미리보기로 실데이터 조회를 확인한다. 이 단계는 집계만 저장하고 발송하지 않는다.
   ```bash
   cd /home/ec2-user/monitoring
   sudo install -d -o ubuntu -g ubuntu -m 700 /var/lib/sssok-ops-report
   python3 -B -m ops_report run --preview
   ```
   출력의 요청 수·p95·자원 값을 같은 기간의 Grafana 화면과 비교한다. `데이터 없음`·`조회 실패`가 있으면
   실제 시계열·라벨(특히 미디어 카운터, `ALERTS`)을 Prometheus에서 확인한 뒤 진행한다.
3. 유닛을 설치하고 timer를 켠다.
   ```bash
   sudo install -m 644 ops_report/sssok-ops-report.service ops_report/sssok-ops-report.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now sssok-ops-report.timer
   systemctl list-timers sssok-ops-report.timer
   python3 -B -m ops_report doctor
   ```
4. 발송을 켠다. 보고 발송 설정은 알림 선택(`discord-selection.json`)과 별도인 서버 파일이다.
   Discord `#지표-매일-요약` 채널 설정 → 연동 → 웹후크에서 보고용 웹후크 URL을 복사해 서버 `.env`에
   `OPS_REPORT_DISCORD_WEBHOOK_URL=...` 한 줄을 추가한다. 기존 `CENTRAL_DISCORD_WEBHOOK_URL`(알림용)은 그대로 둔다.
   보고 작업은 이 한 줄만 읽으며 `.env` 전체를 환경변수로 올리지 않는다. 중앙 CD는 `.env`를 덮어쓰지 않는다.
   ```bash
   printf '{"send": true}\n' > ops-report.json && chmod 600 ops-report.json
   ```
   파일이 없거나 `false`면 예약 실행은 집계·미리보기만 하고 보내지 않는다. 끌 때는 `false`로 바꾼다.

유닛 파일이 바뀐 배포 후에는 3단계를 다시 수행한다. `doctor`가 설치본과 배포본의 차이, timer 상태,
Prometheus·DB·웹훅 설정을 점검한다. 자동 CD 성공 판정에는 연결하지 않는다.

### 운영

| 상황 | 명령·처리 |
| --- | --- |
| 실행 결과·로그 | `systemctl status sssok-ops-report.service`, `journalctl -u sssok-ops-report.service --since today` |
| 실행·발송 기록 | `python3 -B -m ops_report status` |
| 특정 날짜 미리보기 | `python3 -B -m ops_report run --date 2026-10-26 --preview` |
| 특정 날짜 발송(수동 재시도) | `python3 -B -m ops_report run --date 2026-10-26 --send` — 발송 완료 기록이 있으면 건너뜀 |
| 집계 다시 조회 | `run ... --refresh` 또는 `backfill --days 7 --refresh` (보존 기간 안만) |
| 누락 집계 복구 | `python3 -B -m ops_report backfill --days 15` — **발송하지 않는다** |
| 결과 불확실 재발송 | 채널에서 메시지가 없음을 확인한 뒤에만 `run --date ... --send --force` |
| 서버 밖에서 미리보기 | `--prometheus https://monitor.ssssok.com/api/datasources/proxy/uid/prometheus --prometheus-token-file <Viewer 토큰 파일> --db <임시 경로> run --date ... --preview` — 확인 후 토큰 삭제 |

수동 명령은 `cd /home/ec2-user/monitoring`에서 `ubuntu` 사용자로 실행한다(DB 기본 경로가 timer와 같다).

- **실패 처리**: 일부 지표 조회 실패 → 나머지를 보고하고 데이터 상태에 실패 지표를 적는다. 전체 조회 실패 →
  정상 보고서 대신 "보고서 생성 실패" 메시지를 보내고 실행은 실패로 끝난다.
- **중복 방지**: 실행 잠금으로 동시 실행을 거절한다. 발송 키 `prod:<대상일>:report`(실패 안내는 `:failure`)가
  `sent`면 다시 보내지 않는다. 요청 전 `sending`을 먼저 기록하므로 중간 종료도 `unknown`으로 남는다.
- **발송 실패**: 연결 실패·429는 최대 3회 재시도, 4xx는 즉시 `failed`. 응답 시간 초과·연결 끊김·5xx는
  메시지 생성 여부를 알 수 없어 `unknown`으로 두고 자동 재전송하지 않는다. 발송 실패·불확실·생성 실패는
  종료 코드 1이므로 Discord를 쓸 수 없어도 `systemctl`·`journalctl`로 확인할 수 있다.
- **누락 복구**: 서버가 꺼져 09:00 실행을 놓치면 `Persistent=true`로 부팅 후 한 번 실행한다. 각 실행은
  최근 8일 중 없는 일간 집계를 채우지만 보고는 그날 대상만 보낸다. 오래된 메시지를 한꺼번에 보내지 않는다.

### 팀 관찰 기록

1. 보고서 메시지에서 스레드를 만든다(제목 예: `10-26 확인`).
2. **관찰**: 확인할 항목·수치 중 볼 것을 고른다. **확인**: 근거 링크로 Grafana·로그를 보고 사실을 적는다.
3. **조치**: 이슈 번호·PR·설정 변경을 적는다. 조치가 없으면 "조치 없음 · 사유"를 적는다.
4. **결과**: 다음 보고서에서 같은 지표가 어떻게 됐는지 적고 스레드를 닫는다.

스레드 내용은 보고 작업이 읽지 않는다(봇·스레드 읽기는 후속 범위). DB의 `deliveries.message_id`로
보고서와 메시지를 연결해 찾는다.

### 검증

- `test-ops-report.py`: KST 경계·월요일 통합, 주간 오류율·p95 합산, 버킷 경계 변경, 0 vs 데이터 없음 vs
  조회 실패, 이전 값 0, 보존 기간 밖, 재실행 재사용, 전체 실패, 발송 중복·불확실·재시도·4xx, 실제 HTTP 수신기
  응답 처리와 웹훅 비노출, 잠금, 미리보기·날짜 지정·복구 무발송, 백업, 유닛 파일.
- `test-ops-report-prometheus.py`: 배포 이미지의 Prometheus에 운영·개발(100배) 합성 시계열을 적재하고
  보고 작업을 실행한다. 개발 값 미혼입, 헬스체크 제외, p95가 Prometheus `histogram_quantile`과 일치,
  CPU·메모리·디스크·수집률·알림 구간 값을 검사한다.
- 둘 다 `validate.py`에서 실행된다. 유닛 파일은 Ubuntu 24.04의 systemd 255로 `systemd-analyze verify`와
  예약 시각(09:00 KST = 00:00 UTC)을 로컬 확인했다.
- 실제 운영 Prometheus 조회, 실제 Discord 수신, 서버 설치는 아직 하지 않았다. 위 설치 2·3단계에서 확인한다.

## 운영 이상 판정 (#932)

운영 이상 징후 1차 조사 에이전트의 첫 단계다. 관찰 구간의 쏙 서비스 지표를 **지난주 같은 시각**과 1분 간격으로
비교하고, 조건이 몇 분 **연속으로** 이어졌는지로 판정한다. 판정은 규칙만으로 하고 LLM은 쓰지 않는다.
이 명령 자체는 발송·이슈 등록을 하지 않는다(아래 조사 에이전트가 한다).

| 상황 | 명령 |
| --- | --- |
| 지금부터 30분 전까지 판정(배포 후 감시) | `python3 -B -m ops_report anomaly --trigger deploy` |
| 특정 구간 판정 | `anomaly --trigger alert --end 2026-12-04T10:00:00+09:00 --minutes 60` |
| 에이전트 입력용 | `anomaly ... --json` — 이상·롤백 권고면 종료 코드 1 |
| 기준선 측정 | `python3 -B -m ops_report anomaly-baseline --days 7 [--rule upload_rejected_ratio]` |

- **규칙**: `ops_report/anomaly_rules.json`. 사용자 관점 완료 단계(업로드 접수, 썸네일, SSE 반영, 다운로드,
  정리 배치)별로 지표·변화 폭(`threshold`)·상한(`ceiling`)·지속(`minutes`)·최소 표본(`min_volume`)을 둔다.
  비율 지표의 변화 폭은 비율 차이다(0.01 = 1%p).
- **판정**: 지속 시간을 채우면 `충족`(배포 계기면 롤백 권고), 절반 이상이면 `관찰 연장`, 조회 실패도 `관찰 연장`으로
  올린다. 실패를 `유지`로 보고하지 않기 위해서다.
- **기준값(2026-12-04 운영 측정)**: 운영 Prometheus의 최근 14일(보존 기간 전체)을 Grafana 데이터소스 프록시로
  조회해 정했다. 아래 "근거" 절 참고. 트래픽이 아직 적어 지난주 같은 시각에 활동이 거의 없으므로 지난주 대비
  변화 폭(`threshold`)은 쓰지 않고, 관측 최댓값에 여유를 둔 **상한(`ceiling`)**만 쓴다. 트래픽이 늘어
  `anomaly-baseline`의 지난주 대비 차이 표본이 쌓이면 변화 폭을 더한다.
#### 기준값 근거 (운영 2026-11-20 ~ 2026-12-04, 14일)

운영 트래픽: 14일간 업로드 발급 1,531건·등록 1,011건, 썸네일 996건, 다운로드 26건. 업로드가 5분에 20건 이상인
구간은 7일 중 9분뿐이다(몰아서 올리는 묶음 업로드 위주). HTTP 5xx 비율 최댓값 0.

| 규칙 | 14일 관측 | 상한 · 지속 · 최소 표본 | 정한 이유 |
| --- | --- | --- | --- |
| 업로드 거절 비율 | 거절 0건 | 5% · 5분 · 5분에 20건 | 기존 5xx 알림 기준(5%)과 맞춤. 묶음 업로드가 5~10분이라 지속은 5분 |
| 업로드 등록 평균 | 최대 0.087s | 1s · 5분 · 20건 | 관측 최대의 약 11배. 기존 응답 지연 알림 기준(1s)과 맞춤 |
| 썸네일 준비 p95 | 최대 291s(300건 묶음 업로드 때), 996건 모두 300s 이내 | 600s · 10분 · 5건 | 묶음 업로드에서 정상적으로 수 분이 걸리므로 관측 최대의 2배. 600s는 지표 구간 경계 |
| 가장 오래 기다린 썸네일 작업 | 최대 200s | 600s · 10분 | 관측 최대의 3배. 대기열이 멈춘 상태를 잡는다 |
| 썸네일 실패 수(5분) | 14일 15건, 5분 최대 3건 | 5건 · 5분 | 평소 일시 실패(재시도 60회)보다 많은 연속 실패 |
| 다운로드 거절 수(5분) | 0건 | 2건 · 5분 | 한 번도 없던 동시 처리 제한 거절이 3건 이상 |
| 다운로드 대기 p95 | 최대 0.955s, 26건 모두 1s 이내 | 10s · 5분 · 1건 | 관측 최대의 약 10배. 건수가 적어 한 건도 본다 |
| 다운로드 실패 비율 | 26건 중 1건 | 50% · 5분 · 4건 | 표본이 적어 한 건 실패로는 울리지 않게 2건 이상 실패를 요구 |
| 정리 배치 경과 시간 | 최대 20s | 120s · 5분 | 배치가 6배 넘게 멈춘 상태 |
| SSE 전송 실패 비율·전달 평균 | **운영에 지표 없음** | 미확정 | SSE 지표(#833)가 아직 운영에 배포되지 않아 근거가 없다. 배포 뒤 측정해 정한다 |

- **백테스트**: 위 기준을 같은 14일에 1분 간격으로 다시 적용했을 때 **울린 규칙 0건**(오탐 없음). 다만 이 기간에
  실제 장애가 없어서, 장애를 잡아내는지(재현율)는 아직 확인하지 못했다. 과거 장애 구간이 보존 기간 밖이라
  장애가 생기면 그 구간으로 다시 확인한다.

- **기준선 기간**: 중앙 Prometheus 보존 기간이 15일이라 비교 대상은 지난주 같은 시각 하나이고, 측정 기간은
  최대 7일이다. 이슈에 적은 "최근 4주" 기준선은 보존 기간을 늘리거나 일간 집계 DB를 쓰는 방식으로 따로 정한다.
- **검증**: `python3 -B test-ops-report-anomaly.py`. 규칙 조회식 문법은 promtool로 확인했고, 실제 운영 지표 이름과
  일치하는지는 서버에서 `anomaly-baseline`을 처음 돌릴 때 확인한다(값이 없으면 `samples: 0`).

### 1차 조사 에이전트

이상(배포 계기면 롤백 권고)으로 판정되면 중앙 서버에서 Claude Code를 비대화 모드(`claude -p`, 모델 `claude-opus-5-5`)로
실행해 읽기 전용 도구로 지표·로그·배포 이력을 조사하고, 결과를 GitHub 이슈와 디스코드(#지표-매일-요약)로 알린다.
판정이 정상이면 Claude를 부르지 않는다.

| 상황 | 명령 |
| --- | --- |
| 배포 후 30분 감시(5분마다, timer) | `python3 -B -m ops_report watch-deploys` |
| 전날 하루 판정·조사(09:10, timer) | `python3 -B -m ops_report investigate --trigger daily` |
| 수동 조사(쓰기 없이 출력만) | `python3 -B -m ops_report investigate --trigger alert --end <시각> --minutes 60 --dry-run` |
| 실행 기록 | `sqlite3 /var/lib/sssok-ops-report/agent.sqlite3 'select * from agent_runs order by id desc limit 10'` |

- **비용**: API 키가 아니라 Claude 구독의 장기 토큰(`claude setup-token`)으로 인증한다. 구독 사용량 안에서 돌고 API
  사용료는 없다. 실수로 API 과금으로 바뀌지 않도록 `claude`에는 `ANTHROPIC_API_KEY`를 넘기지 않는다.
- **권한**: Claude Code 기본 도구(Bash·파일·웹)는 모두 끄고(`--tools ""`), MCP 서버(`agent_mcp.py`)의
  `prometheus_query_range`, `loki_query_range`, `deploy_history` 세 개만 허용한다(`--strict-mcp-config`,
  `--permission-mode dontAsk`). 모두 GET 조회다. 이슈 등록·댓글·디스코드 발송은 조사가 끝난 뒤 코드(`agent_report.py`)가
  한다. 모델 출력과 상관없이 배포·재시작·DB 쓰기는 일어날 수 없다. GitHub 토큰도 이 저장소의 Contents 읽기 + Issues 쓰기만 준다.
- **격리**: 빈 임시 작업 폴더에서 실행하고, 사용자 설정·CLAUDE.md·세션 기록을 읽거나 남기지 않는다
  (`--setting-sources ""`, `--no-session-persistence`, 설정 폴더는 `/var/lib/sssok-ops-report/claude-home`).
- **이슈 규칙**: bug 템플릿, `[BE]` 접두사, `bug`·`backend`·`agent-report` 라벨. 같은 규칙 묶음의 열린
  `agent-report` 이슈가 있으면 댓글로 덧붙인다. 하루(KST) 3건을 넘으면 디스코드로만 알린다. 담당자·우선순위·닫기는
  사람이 한다.
- **상한**: 1회 조사 도구 호출 20회(넘으면 MCP 서버가 마무리하라는 오류를 돌려준다), 600초(넘으면 중단). 중단되면
  그때까지의 판정과 사유로 이슈를 남긴다. 도구 결과는 시계열 10개·점 240개·로그 100줄·12,000자로 자른다.
- **배포 감지**: `process_start_time_seconds`가 바뀌면 배포로 본다. 장애로 인한 재시작도 같이 감시된다. 2시간보다
  오래된 시작 시각(설치 직후 등)은 판정하지 않는다. Alertmanager 알림 계기는 아직 연결하지 않았다.
- **실행 환경**: 표준 라이브러리만 쓰므로 서버 기본 Python 3.9로 돈다. `claude` 경로는 기본
  `/home/ec2-user/.local/bin/claude`이고 `--claude` 또는 `SSSOK_CLAUDE`로 바꾼다.

설치(중앙 서버, 최초 1회):

```bash
# 1) 로컬(구독 계정으로 로그인된 PC)에서 장기 토큰 발급: 출력된 sk-ant-oat01-... 값을 복사
claude setup-token
# 2) 중앙 서버에 Claude Code 설치(ec2-user)
curl -fsSL https://claude.ai/install.sh | bash
# 3) .env에 CLAUDE_CODE_OAUTH_TOKEN, OPS_AGENT_GITHUB_TOKEN 추가(편집기로. 값은 저장소·로그·셸 기록에 남기지 않는다)
nano /home/ec2-user/monitoring/.env
# 4) 쓰기 없이 확인 후 타이머 켜기
cd /home/ec2-user/monitoring
python3 -B -m ops_report investigate --trigger alert --minutes 60 --dry-run
sudo cp ops_report/sssok-ops-agent-*.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sssok-ops-agent-deploy.timer sssok-ops-agent-daily.timer
```

`agent-report` 라벨은 저장소에 만들어 두었다(2026-12-05).

검증: `python3 -B test-ops-agent.py`(실행 옵션·API 키 미전달·상한·MCP 서버·도구 제한·중복 방지).
로컬 E2E(2026-12-05): 실제 Claude Code 2.1.226 `claude -p`를 가짜 Prometheus(업로드 거절 비율 0.4%→18%)에 연결해
돌렸다. 모델은 MCP 도구 3개만 호출했고(약 20회, 상한 도달 후 마무리), `structured_output`으로 가설·근거·확인 항목이
돌아왔으며 임시 작업 폴더는 지워졌다. 로컬 로그인으로 돌려 확인했으므로 서버의 `CLAUDE_CODE_OAUTH_TOKEN` 인증과
실제 운영 Prometheus·Loki·GitHub 호출은 설치 때 dry-run으로 확인한다.

서버 시험(2026-12-05, 중앙 서버 ec2-user, CD 폴더와 분리한 브랜치 clone, Claude Code 2.1.337):

| 시험 | 결과 |
| --- | --- |
| 어제 하루 실제 판정(`--trigger daily --dry-run`) | 유지. 업로드 0건이라 업로드 규칙 3개는 값 없음, SSE 2개 미확정. Claude 미호출 |
| 강제 이상(`media_sweep_staleness` 상한 0초) 조사 | 구독 토큰 인증 성공, 도구 9회·회차 11·토큰 약 8만(캐시 읽기 5.3만). 경과 시간이 11~20초로 정상임을 실데이터로 확인해 규칙 설정 오탐으로 결론(확신도 high). 이슈·디스코드 미리보기 생성 |
| 메모리(3초 간격) | 사용 가능 375MB → 최저 178MB, 스왑 사용 0 |

GitHub 토큰(조직 승인 대기)이 없어 배포 이력 조회와 실제 이슈 등록은 아직 확인하지 않았다. 미리보기는 토큰 없이도 돈다.

## 모니터링 기본 주소 전환 (#468)

중앙 Grafana의 기본 주소는 `https://monitor.ssssok.com/`이다.
아래 `/central/` 초기 구성 기록은 이전 단계 기록이며 현재 접속 주소로 사용하지 않는다.
기존 `/central`과 `/central/...` 경로는 더 이상 지원하지 않으며 404를 반환한다.
이전 북마크·Discord 링크는 새 주소로 교체하고, 기존 화면은 새 기본 주소에서 다시 연다.
Grafana Live는 새 `/api/live/ws` 경로에서만 제공한다.

전환 순서:
1. 중앙 CI를 통과한 이 변경 커밋으로 중앙 CD를 실행한다. `/health`는 유지하고 내부 Grafana 조회는 `/api/health`로 바뀐다.
2. 대상 그룹 `sssok-monitoring-central`의 `10.0.20.204:80`이 Healthy인지 확인한다.
3. ALB HTTPS:443 우선순위 5 규칙에서 호스트 `monitor.ssssok.com`과 전달 대상은 유지하고 `/central`, `/central/*` 경로 조건만 제거한다.
4. 로그인, prod 지표·로그, 대시보드 간 링크, Discord 링크와 Grafana Live 연결을 확인한다.
5. `/central`, `/central/`, `/central/api/live/ws`가 리다이렉트 없이 404를 반환하는지 확인한다.

중앙 배포 완료부터 ALB 변경 전까지 기존 `/central/` 화면은 404를 반환하고 기본 주소는 기존 운영 Grafana로 연결된다.
짧은 모니터링 화면 전환 구간을 확보하고 두 작업을 연속 진행한다. API 도메인 규칙은 변경하지 않는다.
Nginx 재생성은 중앙 Loki 수신 포트도 잠시 중단할 수 있으므로 배포 후 Alloy 전송 재개·폐기 지표·최신 로그를 확인한다.
실패하면 이전 중앙 설정으로 복원하고 ALB 5번의 경로 조건도 복원한다. ALB 변경은 중앙 CD의 자동 복구 범위에 포함되지 않는다.
기존 운영 Grafana 제거와 서버 사양 조정은 이 주소 전환 검증 이후 진행한다.

## 운영 수집기 전환 및 기존 서비스 중지 (#468)

운영 Compose에는 앱·Nginx·Alloy·node-exporter·소켓 프록시만 남긴다.
Alloy는 `write.central.alloy`로 중앙에만 전송하며 기존 `alloy-data`와 수집 위치를 유지한다.
운영 Nginx는 API와 사설 수집 경로만 담당한다. 중앙 도메인 ALB 전환을 먼저 완료해야 한다.

1. 운영 배포 전에 기존 `docker-compose.prod.yml`, `nginx.conf`, `monitoring/`을 권한 제한된 백업에 보관한다.
   기존 실행 컨테이너의 Compose 프로젝트명·데이터 볼륨 이름과 재시작 정책도 기록한다.
   `.env`와 웹훅 파일은 기존 위치에 보존하고 출력·Git 커밋하지 않는다.
2. 중앙 기본 주소와 prod 지표·앱/Nginx 로그·app/host/logs 발생·복구 수신을 확인한다.
3. 이 PR의 중앙 변경만 먼저 중앙 CD로 배포하고 ALB를 전환한다. 운영 구성은 별도의
   `develop → main → deploy` 승격 후 운영 CD로 적용한다. 함께 배포되는 앱·DB 변경도 점검한다.
4. 운영 CD는 앱 헬스체크, Nginx 검사·리로드, Alloy 검사·리로드 및 로컬 지표·접근 제한을 검사한다.
   중앙 Loki 시험 로그는 별도 `continue-on-error` 단계다. 실패 시 경고를 남기되 정상 앱·태그 발행을 막지 않는다.
   이 검사는 호스트에서 중앙 수신 가능 여부만 확인하며 실제 Alloy 전송·중앙 조회를 대신하지 않는다.
5. 중앙에서 prod 수집 대상 3개와 최신 앱/Nginx 로그, 전송 실패·폐기 지표를 다시 확인한다.
   기존 Loki 사본이 사라지므로 로그 유실 허용 범위·중앙 장애 대응을 확정하기 전에는 전환 완료로 보지 않는다.
6. 위 검증을 통과한 뒤 운영 서버에서 아래 네 컨테이너만 중지한다. 최초 전환 때 담당자가 실행한다.

```bash
docker update --restart=no sssok-prometheus sssok-alertmanager sssok-grafana sssok-loki
docker stop sssok-prometheus sssok-alertmanager sssok-grafana sssok-loki
docker inspect --format '{{.Name}} running={{.State.Running}} restart={{.HostConfig.RestartPolicy.Name}}' \
  sssok-prometheus sssok-alertmanager sssok-grafana sssok-loki
```

Compose 정의 제거는 기존 컨테이너 중지·데이터 삭제를 뜻하지 않는다. 배포는 기존 컨테이너를 자동 삭제하지 않으며
전환 중에는 기존 Alertmanager와 중앙 알림이 중복될 수 있다. `down -v`, `--remove-orphans`, 볼륨 prune은 사용하지 않는다.
중지 후 기존 컨테이너·볼륨은 복구용으로 보존하고 재배포·재시작 이후에도 중지 상태인지 확인한다.
새 배포는 Grafana 비밀번호·모니터링 웹훅을 요구하지 않는다. 앱 의견 알림용 웹훅은 별개로 유지한다.

앱 헬스체크 실패 시 기존 자동 롤백은 이미지와 버전 정보만 복구하며 모니터링 구성은 복원하지 않는다.
모니터링 전환을 되돌리려면 백업 설정을 원래 경로에 복원하고 같은 Compose 프로젝트명으로 실행한다.
먼저 중앙 해당 prod 알림 묶음의 발송을 해제·확인한 뒤 기존 발송을 켜서 중복을 피한다.
중지했던 네 컨테이너의 재시작 정책도 기록한 값으로 복원하고, 이중 로그 전송·수집·알림을 재검증한다.
앱 이미지 롤백과 모니터링 설정 복구는 구분하며, 이전 워크플로를 무작정 재실행하지 않는다.

중앙 자체 장애의 외부 감시, 장애 후 로그 전송 재개, 대표 부하의 CPU·메모리·Swap을 확인한다.
사양 변경은 이 코드 배포와 동시에 진행하지 않으며 측정·목표 사양·원복 기준을 정한 후 서버별로 순차 적용한다.

# 중앙 모니터링 기동 검증 (#468, 1단계)

## 최신 서버 적용 상태 (2026-10-13)

[중앙 CD 첫 실행](https://github.com/woowacourse-teams/2026-sssOK/actions/runs/38416851150)이 성공했다.
적용 커밋은 `c9756cc61980af43ea84ba350f1d6636d27a5fb9`이며, 설정·Grafana 데이터 백업,
중앙 자체 수집 5개 대상, 호스트 지표, Loki 시험 로그 저장·조회, 대시보드 5개 자동 등록을 확인했다.
백업 경로는 `/home/ec2-user/monitoring/backups/20261013T145150.855227Z-c9756cc61980`이다.
기동 직후 준비 상태 조회의 503은 재시도 후 정상화됐다. 실패 복구는 이번 실배포에서 실행되지 않았다.

아래 추가 알림 규칙 15개는 후속 작업이며 이 첫 배포에 포함되지 않았다. 중앙 서버는 기존
기본 알림 규칙과 외부 발송 없는 receiver를 사용한다. 배포 후 개발·운영의 node/backend/alloy
6개 대상 수집, 실제 로그 전송과 모든 패널 값은 별도로 확인해야 한다.
과거 절의 수동 Import·서버 적용 전 설명보다 이 상태 기록을 우선한다.

## 중앙 알림 이전 준비 (#468, 발송 전)

중앙 규칙은 앱·로그·호스트 알림과 중앙 자체 상태를 포함한 15개다. 기존 개발·운영
규칙·발송 설정은 변경하지 않는다. 중앙 receiver `bootstrap`에는 전송 설정이 없으므로
서버의 Discord 선택 파일이 없으면 이번 구성을 배포해도 외부 알림은 보내지 않는다. 실제 Discord 연결과 기존 발송 중지는 후속 작업이다.

| 규칙 | 계산 단위·판정 |
| --- | --- |
| BackendDown | dev/prod 수집 대상별 up=0, 2분 (복구 후 5분 유지) |
| BackendHigh5xxErrorRate | 환경·서버별 최근 5분 요청 20건 이상, 5xx 비율 5% 초과 (복구 후 5분 유지) |
| HostDiskSpaceLow / Critical | dev/prod/monitoring 루트 파일시스템별 여유 15% 미만 10분 / 5% 미만 5분 |
| HostDiskWillFillIn24h | 같은 파일시스템의 6시간 추세로 24시간 내 고갈 예상, 여유 40% 미만 30분 |
| LogPipelineDown | dev/prod Alloy 수집 실패 5분 (복구 후 5분 유지) |
| LogShippingFailing | 환경·서버·목적지별 5분 실패 요청의 초당 발생량(rate)이 양수인 상태 10분 |
| LogEntriesDropped | 환경·서버·목적지·사유별 10분 폐기 증가량 > 0 |
| LokiRejectingLogs | 중앙 Loki·사유별 10분 거절 증가량 > 0 |
| NodeMetricsDown | dev/prod 호스트 지표 수집 실패 2분, 해소 후 5분 유지 |
| MetricsEndpointDown | 같은 환경·서버·instance의 node/backend/alloy 모두 수집 실패 2분, 해소 후 5분 유지 |
| CentralComponentDown | 중앙 구성 요소 수집 실패 2분 |
| HostHighCPU | dev/prod/monitoring 서버별 전체 코어 5분 평균 사용률 85% 초과가 10분 지속 |
| HostMemoryLow | dev/prod/monitoring 서버별 MemAvailable / MemTotal 10% 미만 5분 |
| BackendHighLatency | dev/prod 환경·서버별 5분 P95 > 1초, 같은 구간 요청 100건 이상이 5분 지속 |

오류율의 분자·분모·최소 요청 수 모두 같은 환경·서버로 묶는다. 기존 Actuator 제외 조건과
임계값을 유지한다. Alloy `host`는 발신 서버가 아니라 목적지다. 중앙 Loki의 거절 지표는
발신 환경을 제공하지 않으므로 monitoring으로 알리며 dev/prod로 추측하지 않는다.
전송 목적지 하나의 폐기가 다른 목적지에서도 유실됐음을 뜻하지 않는다.
`up=0`은 실제 서비스 중단 확정이 아닌 수집 실패다. 수집 대상 설정 자체가 빠진 경우의
누락 검사는 별도 과제이며, 시계열이 없다는 이유로 정상 0을 만들어내지 않는다.

중복 처리는 다음과 같다.

- 중앙 디스크 전용 규칙은 공통 호스트 규칙으로 대체한다.
- 중앙 Loki 중단은 CentralComponentDown이 담당하며 LogPipelineDown은 Alloy만 검사한다.
- 디스크 critical은 같은 대상의 low를, low/critical은 같은 대상의 예측 알림을 억제한다.
- 대상 비교에는 environment·server·instance·device·mountpoint를 사용한다. 필수 대상
  라벨이 비어 있는 알림을 억제 근거로 사용하지 않는다.
- 전송 실패와 실제 폐기는 둘 다 유지한다. 같은 환경·서버·instance의 호스트·앱·Alloy 수집이 모두 실패할 때만 대표 알림이 세 개별 수집 실패 알림을 억제한다. 원인은 단정하지 않는다.
- 알림 그룹은 environment·server·alertname·severity·host, 대기/변경/반복은 30초/5분/4시간이다.
  실제 복구 알림 발송(send_resolved)은 추후 Discord receiver를 연결할 때 설정한다.

기존 서버와 중앙 사이의 중복 발송은 inhibit 규칙으로 해결되지 않는다. 먼저 중앙에서 발송 없이
판정 결과를 비교하고, 검증된 개발 알림 묶음부터 기존 발송 중지 → 중앙 발송 활성화 순으로
담당을 이전한다. 전환 시각과 짧은 공백을 기록한다. 복귀 시 중앙 발송을 끄고 기존 발송을
다시 켠다. 운영은 개발 검증 후 진행한다. 중앙이 관측하지 못하는 기존 Loki 자체 알림은 유지한다.

기존 `validate.py`에서 promtool 가상 지표 시험과 실제 격리 Alertmanager 시험을 수행한다.
`test-alertmanager.py`는 외부 통신 없는 임시 컨테이너에 21개 가상 알림을 넣어 같은 대상의
억제·다른 환경/서버/디스크의 비억제·critical 복구 후 warning 재활성화를 확인한다.
규칙 시험은 개발 오류와 운영 트래픽 분리, 서버별 최소 요청 수, 발생 대기·복구,
전송 목적지·폐기 사유 유지, 중앙 귀속, 디스크 임계값·예측을 확인한다.
이 검증은 실제 장애 발생이나 Discord 메시지 수신 검증을 대신하지 않는다.

공식 기준: [Prometheus 규칙 시험](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/),
[Alertmanager 그룹·억제 설정](https://prometheus.io/docs/alerting/latest/configuration/).

## 발송 없는 적용 후 점검

알림 규칙 PR을 develop에 병합한 뒤 해당 커밋으로 중앙 CD를 실행한다. 첫 배포 커밋
`c9756cc6`에는 새 규칙과 이 점검 도구가 없으므로 후속 배포 전에는 실행할 수 없다.
중앙 호스트에서 평가 주기(15초)가 지난 뒤 실행한다.

```bash
cd /home/ec2-user/monitoring || exit 1
python3 check-alerts.py
```

이 도구는 loopback Prometheus API를 GET으로 조회한다. 설정 변경·재시작·시험 알림 발송을
하지 않는다. 15개 규칙의 이름·중복·평가 상태와 dev/prod 6개 수집 대상의 up=1을 검사한다.
실제 장애로 pending/firing인 규칙은 대상 라벨과 함께 표시하며, 그 사실만으로 점검을 실패시키지
않는다. 적용 누락·평가 오류·수집 실패는 종료 코드 1로 보고한다. 자동 CD 성공 판정에는
연결하지 않아 앱 수집 장애를 이유로 중앙 설정을 자동 롤백하지 않는다.

추가로 확인할 사항:

1. 출력의 firing/pending 대상을 기존 Prometheus 판정과 비교한다. 임계값·집계 단위·평가 시간을
   함께 확인하며, 알림이 없다는 사실만으로 정상 동작을 확정하지 않는다.
2. 기존 Alertmanager의 발송은 유지하고 중앙 receiver는 bootstrap으로 비워 둔다.
   이 도구는 Alertmanager의 실제 receiver·억제 상태나 Discord 수신 여부를 검사하지 않는다.
3. 실제 로그 전송과 대시보드 값은 별도 확인한다. 새 규칙이 안정적으로 평가되는 것을 확인한
   후 개발 알림 묶음부터 발송 담당을 전환한다. 서버 장애를 일부러 유발하는 시험은 별도 진행한다.

## 중앙 전용 CI (2026-10-13)

`.github/workflows/monitoring-central-ci.yml`은 중앙 폴더·해당 워크플로 변경 PR,
develop 병합 또는 수동 실행 때 GitHub-hosted `ubuntu-latest`에서 검사한다.
실제 서버 접속·비밀값·자체 호스팅 러너는 사용하지 않으며 중앙 micro에서 검사를 돌리지 않는다.

- `validate.py`: 두 Compose 병합, Prometheus 설정·알림 규칙과 기존 규칙 시험,
  Alertmanager·Loki·Nginx 설정, 대시보드 JSON·UID·데이터소스 참조·PromQL 문법을 검사한다.
  Grafana 변수는 대표값으로 치환해 문법만 검사한다. LogQL 실행과 실데이터 의미 검증은 포함하지 않는다.
- `test-dashboards.py`: 같은 Grafana 이미지로 수동 등록 화면의 동일 UID 갱신, sssOK 폴더의
  5개 자동 등록, 같은 데이터 볼륨으로 재생성 후 UID·DB ID 보존 및 이전 DB 복원을 검사한다. 시험은 외부
  통신 없는 컨테이너와 고유한 임시 볼륨을 사용하며 해당 시험 자원만 정리한다.
- 로컬 재현: 저장소 루트에서 `python3 backend/monitoring/central/validate.py`,
  `python3 backend/monitoring/central/test-dashboards.py`,
  `python3 backend/monitoring/central/test-deploy.py`. Python 3·Docker·Compose가 필요하다.
  설정 검사 컨테이너에는 설정 파일만 읽기 전용으로 연결하며 실제 `.env`나 저장 볼륨은 연결하지 않는다.
- 경로 필터가 있는 별도 워크플로이므로 무관한 PR에는 실행되지 않는다. 저장소 필수 체크
  설정은 이번에 변경하지 않았다. 설정 검증 성공은 중앙 서버 배포 성공을 뜻하지 않는다.

## 중앙 수동 CD (첫 실행 완료)

사용자 확인: 중앙 `sssok-monitoring` 러너(ubuntu, Linux ARM64, `monitoring` 라벨)는
서비스로 실행 중이며 GitHub Idle, Docker 접근, 배포 폴더 쓰기, 기존 `.env` 읽기를 확인했다.
GitHub Environment `monitoring`과 해당 환경 변수 `DEPLOY_PATH=/home/ec2-user/monitoring`도 준비했다.

`monitoring-central-deploy.yml`은 수동 실행만 지원한다. 다음 절차는 저장소 반영 후 사용한다.

1. 워크플로가 기본 브랜치에 있어야 GitHub에서 수동 실행할 수 있다.
   [GitHub 수동 실행 문서](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).
   실행 브랜치는 develop 또는 main이며, 입력 `commit`은 develop에 포함된 전체 40자리 SHA다.
2. GitHub-hosted 러너가 해당 SHA를 checkout하고 **동일 SHA의 develop push 중앙 CI 성공 기록**을 확인한다.
   PR의 가상 병합 SHA나 다른 커밋의 성공 기록은 사용하지 않는다. 성공 기록이 없거나 API 조회가 실패하면 배포를 중단한다.
   해당 push CI를 완료하거나 재실행한 뒤 CD를 다시 실행한다. 설정·대시보드·복구 시험은 CI에서 실행하고 CD에서 반복하지 않는다.
   허용 목록의 파일만 같은 실행의 artifact로 전달한다. `.env`는 포함하지 않는다.
3. 중앙 전용 러너가 `/home/ec2-user/monitoring`의 기존 6개 서비스·이미지 ID·메모리 한도·
   데이터 볼륨을 대조한다. 이미지 업그레이드나 볼륨 변경은 이 배포에서 거절한다.
   기존 Grafana 관리자 인증과 백업 공간도 확인한다.
4. `backups/<UTC 시각>-<SHA 앞 12자리>/`에 이전 설정을 저장하고 Grafana를 정지한 상태에서
   데이터 전체를 tar로 보관한다. Grafana DB에는 자격증명 관련 정보가 있으므로 백업 폴더는
   700, 데이터 tar는 600 권한이다. 기존 `.env`는 복사하거나 덮어쓰지 않는다.
5. 설정을 배치하고 Loki·Prometheus·Alertmanager·Grafana·Nginx를 순차 적용한다.
   Loki·Nginx는 파일 내용 또는 서비스 정의 변경 시 재생성하고 나머지는 강제 재생성한다.
   node_exporter는 Compose 변경이 있을 때만 재생성한다. 이미지 pull이나 볼륨 삭제는 하지 않는다.
6. 서비스 준비 상태·중앙 자체 수집 5개·호스트 지표·Loki 시험 로그 저장/조회·Nginx 경로·
   대시보드 자동 등록 5개를 확인한 뒤 `deployed-commit.txt`에 SHA를 기록한다.
   오류 시 이전 설정과 Grafana 데이터를 복원하고 이전 `check.sh`를 실행하며, 배포 결과는 실패다.

복원 전에 tar 전체를 읽어 DB 존재·경로·파일 종류를 검사하고, 백업 당시와 같은 쓰기 가능한
Grafana 데이터 볼륨인지 확인한다. 링크·특수 파일·하위 마운트가 있으면 자동 복원을 거절한다.
백업을 별도 임시 폴더에 먼저 추출한 뒤 볼륨 내용을 교체하므로 새 플러그인·숨김 파일·SQLite
보조 파일도 제거된다. 추출 공간으로 백업 원본 크기와 256MiB의 여유가 추가로 필요하다.
복사 도중 디스크 오류·전원 장애까지 원자적으로 복구하는 방식은 아니며 원본 tar는 보존한다.

검증: `test-deploy.py`는 성공 기록, 배포/헬스체크 실패 복구, 백업 실패, 이미지 변경 거절과
신규 파일 제거·권한 복원·잘못된 백업/볼륨 거절·추출 실패 시 데이터 보존을 확인한다. `test-dashboards.py`는 실제 격리 Grafana에서 같은 백업/복원
메서드를 사용해 수동 대시보드 → 자동 등록 → 재생성 → 이전 DB 복원을 확인한다.
로컬 복구 검증과 중앙 CD 첫 실행은 통과했다. 실제 서버에서 장애를 유발하는 복구 시험은 아직 하지 않았다.

배포 중 중앙 수집·조회와 Grafana 화면이 잠시 중단될 수 있다. Alloy의 제한된 재시도로 인해
중앙 로그 일부가 누락될 수 있어 배포 후 개발·운영 전송 지표도 확인한다. 기존 환경의 Loki와
운영 데이터는 유지한다. 중앙 micro와 서비스 메모리 한도는 바꾸지 않는다.

백업은 같은 서버 디스크에 있으며 자동 정리하지 않는다. 서버 전체 손실 대비 백업은 별도 과제다.
Prometheus·Loki 데이터 볼륨의 시점 복원은 이 스크립트 범위가 아니다. 작업 강제 취소·러너 종료·
전원 장애 또는 자동 복구 실패는 백업 경로를 확인한 후 수동 복구가 필요하다.
배포 성공 검사에는 ALB/TLS 외부 경로와 모든 실데이터 패널의 의미 검증은 포함하지 않는다.

## 대시보드 자동 등록 (2026-10-13)

로컬 저장소의 `compose.yml`에 provider와 아래 다섯 JSON의 읽기 전용 마운트를 연결했다.
첫 중앙 CD에서 5개 자동 등록을 확인했다. Grafana는 `sssOK` 폴더에 같은 UID의
대시보드를 등록·갱신한다. 기존 데이터소스 UID `prometheus`·`loki`와 `grafana-data` 볼륨은 유지한다.

| 파일 | UID |
| --- | --- |
| `host-overview.json` | `sssok-host-overview` |
| `backend-overview.json` | `sssok-central-backend` |
| `logs.json` | `sssok-central-logs` |
| `media-transfer.json` | `sssok-central-media` |
| `log-transfer.json` | `sssok-log-transfer` |

- 같은 UID의 기존 화면은 파일 내용으로 갱신된다. 최초 서버 적용 전에 기존 화면 JSON을
  내보내 수동 편집 내용을 보관·비교한다. UID를 수동으로 바꾼 화면은 별개이므로 먼저 확인한다.
- `allowUiUpdates: false`: 변경은 저장소 JSON에서 관리한다. 화면 편집 내용을 저장하려면
  JSON으로 내보내 저장소에 반영한다. 기존 DB를 덮어쓰는 것이므로 단순 재시작으로 이전 편집이 복원되지는 않는다.
- `disableDeletion: true`: 배치 파일이 빠졌다는 이유만으로 DB의 기존 대시보드를 자동 삭제하지 않는다.
  실제 제거가 필요하면 별도 정리한다. 잘못된 파일 내용의 덮어쓰기까지 막는 옵션은 아니다.
- 30초 간격으로 파일 변경을 확인한다. JSON 마운트는 `create_host_path: false`로 두어 파일
  누락 시 빈 디렉터리를 만드는 대신 기동을 실패시킨다.
- 중앙에는 `compose.yml`, `compose.web.yml`, `dashboards.yml`과 다섯 JSON을 함께 배치한다.
  대시보드만 수동 적용한다면 두 Compose를 함께 지정하고 `up -d --no-deps grafana`로
  Grafana만 재생성할 수 있다. 위 중앙 CD는 전체 설정을 배포하며 Loki·Nginx는 변경이 있을 때 재생성한다.
- 재생성 후 다섯 UID·폴더·데이터소스 연결과 실제 패널 값을 확인한다. 자동 등록 성공과
  로그·지표 쿼리의 실데이터 성공은 별개다. 중앙 micro와 서비스별 메모리 한도는 변경하지 않는다.

## 미디어 화면 중앙 연결 (2026-10-13)

`media-transfer.json`을 중앙 Grafana에 Import하면 `sssOK Central Upload & Download`
(UID `sssok-central-media`)가 추가된다. 기존 환경별 화면은 변경하지 않는다.

- 기존 미디어 화면의 52개 조회식 모두에 environment 필터를 추가했다.
- 개발·운영 선택과 집계 구간(5m/15m/1h)을 제공하고, 앱·로그 링크는 `/central/` 경로를 사용한다.
- 업로드, 미디어 처리, 회수 배치, 다운로드, 실행기 포화의 5개 행·21개 지표 패널이다.
  기본은 업로드 행만 펼치고 갱신은 60초로 둔다. 필요한 행을 펼쳐 본다.
- 업로드 항목은 고유 파일 수나 실제 R2 전송 성공률이 아니다. ZIP 준비 성공은 기기 저장 완료가 아니다.
- 최근 관측이 없는 지연·성공률 패널이나 아직 배포되지 않은 계측은 비어 있을 수 있다.
  정상 0으로 대체하지 않고 실제 수집 지표와 작업 발생 여부를 확인한다.
- 52개 PromQL 문법 검사는 통과했으며, 실제 환경별 값과 링크·행 펼치기는 Import 후 검증한다.

## 앱 화면 보강 (2026-10-13)

`backend-overview.json`은 기존 UID `sssok-central-backend`를 유지한 12개 패널 구성이다.
초기에는 수동 Import로 갱신했고, 자동 등록 적용 후에는 JSON 파일로 갱신한다. 서버 수집 설정이나 앱은 변경하지 않는다.

- API별 p95 상위 항목, 상태 코드별 4xx/5xx 응답량, Heap/Non-Heap 용량을 추가했다.
- GC 평균 정지 시간, JVM 스레드 상태, DB 연결 획득 평균 시간을 추가했다.
- HikariCP는 인스턴스·풀별 active/idle/pending/max를 구분한다.
- 일반 HTTP 패널에서 상태 검사·Actuator·장기 SSE를 제외한다. p95 상위 5개는
  시점별 순위라 전체 기간 범례는 5개보다 많을 수 있다.
- GC/DB 연결 기록이 없거나 시계열이 노출되지 않으면 빈 패널이 생길 수 있다.
  빈 값을 정상 0으로 대체하지 않고 실제 노출 지표와 발생 여부를 확인한다.
- 15개 PromQL 문법 검사를 통과했다. 새 JVM/Hikari 시계열의 실제 존재와 화면은
  개발·운영 각각 Import 후 확인해야 한다. 기본 갱신은 30초다.

## 호스트 화면 보강 (2026-10-13)

`host-overview.json`은 기존 UID `sssok-host-overview`를 유지한 10개 패널 구성이다.
같은 UID의 기존 화면을 갱신한다. 사용자 편집이 있다면 먼저 기존 화면 JSON을 내보내
보관한다. 자동 등록 구성과 적용 조건은 위 절을 따른다.

- 환경 선택으로 monitoring/dev/prod 또는 전체를 조회한다. 서버는 instance별로 구분한다.
- 가용 메모리 비율·용량, Swap 사용량·전체 용량·읽기·쓰기를 분리한다.
- CPU 비유휴 비율에는 iowait·steal이 포함된다. 별도 대기 비율과 CPU 수 대비 Load를 함께 본다.
- 루트 디스크 가용 공간 제외 비율과 실제 남은 용량을 함께 표시한다.
- 기존 cpu/meminfo/vmstat/loadavg/filesystem 수집기를 사용한다. 컨테이너 한도·OOM·CPU 크레딧은 포함하지 않는다.
- 13개 PromQL의 문법 검사를 통과했다. 실제 서버의 시계열 존재와 Grafana 렌더링은 Import 후 확인한다.

## 중앙 로그 대시보드 추가 (2026-10-13)

`logs.json`은 수동 Import용 `sssOK Central Logs` 대시보드다. 중앙 Grafana
(`/central/`)의 Dashboards → Import에서 업로드한다. 데이터소스 UID는 현재 중앙
설정의 `loki`를 사용하며, 기존 `sssok-logs`와 다른 UID라 기존 화면을 덮어쓰지 않는다.

- 환경은 dev/prod, 서비스는 sssok-backend/sssok-nginx, 수준은 All 또는 개별 수준을 선택한다.
- 최근 로그는 세 선택을 모두 적용하고, WARN/ERROR 패널은 환경·서비스만 적용한다.
- Request ID 패널은 환경과 응답 헤더 X-Request-ID만 적용해 앱·Nginx를 함께 찾는다.
  빈 ID는 결과가 없고, `/health` 요청은 앱 접근 로그를 생략하므로 Nginx만 나올 수 있다.
- 기본 최근 1시간, 자동 갱신 없음, 패널당 최대 100줄이다. 표시 건수는 전체 로그 건수가 아니다.
- JSON 정렬 표시와 상세 보기를 사용한다. 기존 Loki의 과거 로그는 중앙 조회에 포함되지 않는다.
- JSON 구조는 로컬 검사했으며 실제 중앙 Grafana Import·환경별 조회·Request ID 검색은
  서버 적용 후 확인해야 한다. 자동 등록 적용도 실제 로그 조회 검증을 대신하지 않는다.

> 2026-10-13 현재 상태는 [중앙 모니터링 작업 기록](../../../docs/deployment/CENTRAL_MONITORING_WORK_LOG_2026-10-13.md)을 참고한다.
> 개발·운영 호스트 수집과 ALB `/central/` 접속은 완료됐다. 아래 초기 기동 설명의
> 운영 미연결·ALB 미연결·SSM 조회 부분은 이전 단계 기록이며, 앱 지표·로그 이전과 중앙 전용 CD는 여전히 남아 있다.

중앙 서버에서 다섯 서비스를 기동하고 자체 메트릭·테스트 로그를 검증하는 구성이다.
개발 node_exporter 연결 검증을 추가한다. 운영 연결, 앱 지표·로그 전환, ALB 전환,
Discord 발송, CI/CD 분리와 사양 하향은 이후 단계다.
개발 Compose에는 검증한 호스트 수집 설정을 반영하며, 기존 개발 Prometheus 내부 수집과
운영 구성은 유지한다.

## 확인한 인프라

| 서버 | 사설 IP | 현재 사양 | 서브넷 |
| --- | --- | --- | --- |
| 중앙 | 10.0.20.204 | t4g.small, RAM 2GiB | project-app-a |
| 개발 | 10.0.0.104 | t4g.small | project-public-a |
| 운영 | 10.0.20.161 | t4g.small | project-app-a |

같은 TECHCOURSE-PROJECT VPC, ap-northeast-2a에 위치한다. 중앙은 Amazon Linux 2023 ARM64,
20GiB 루트 디스크, Swap 1GiB, project-app 보안 그룹, Session Manager 접속을 사용한다.
중앙 배포 디렉터리는 `/home/ec2-user/monitoring`이다. 서버에서 확인한 Docker는 25.0.18,
Compose는 5.4.0이다. 개발·운영 메트릭 보존은 15일, Loki 보존 환경변수는 각각 7일·30일이다.

project-app의 self 규칙은 같은 그룹을 가진 모든 서버 사이의 트래픽을 허용한다.
중앙만 접근 가능한 제한으로 오해하지 않는다. 중앙 Compose의 호스트 공개 포트는 모두
기본 구성에서는 127.0.0.1에 묶는다. 운영에서는 compose.web.yml을 함께 적용하여 ALB용 80번과 사설 로그 수신 13100번을 연다.

## 자원 시험값

| 서비스 | 메모리 상한 | Go 메모리 목표 |
| --- | --- | --- |
| Prometheus | 192MiB | 150MiB |
| Loki | 256MiB | 200MiB |
| Grafana | 512MiB | 400MiB |
| Alertmanager | 64MiB | 48MiB |
| node_exporter | 48MiB | 36MiB |

상한 합계 816MiB는 예약량도 예상 사용량도 아니다. OS·Docker 메모리는 별도로 필요하고,
Go 메모리 목표는 프로세스 전체의 하드 한도가 아니다. 모든 컨테이너가 상한에 접근하면
1GiB 호스트가 부족할 수 있다. 기동 성공만으로 운영 사양을 확정하지 않는다.
수집량과 동시 조회를 늘리며 재시작·OOM·지속적인 Swap 입출력·응답 지연을 관찰한다.
Compose의 기본 Swap 동작을 사용하며 실제 할당은 `docker inspect`로 확인한다.
Grafana의 추가 플러그인 자동 설치는 꺼서 초기 다운로드와 저장 공간 사용을 줄인다.

Prometheus는 15일 또는 2GB 보존 제한 중 먼저 도달하는 기준을 적용한다. 크기 제한은
호스트 디스크 전체의 하드 한도가 아니므로 WAL·head 데이터와 여유 공간을 별도로 본다.
Loki는 기동 검증용 24시간 보존이며 **실제 개발·운영 로그를 보내지 않는다**.
환경별 7일·30일 보존과 수집량 제한을 구현한 뒤 전환해야 한다.

## 서버에 파일을 전달한 뒤 실행

이 디렉터리의 파일들을 `/home/ec2-user/monitoring`에 배치한다. 아직 GitHub에 푸시하지 않은
파일은 서버에서 git pull로 받을 수 없다. 전달 전에 파일·커밋 버전을 확인한다.

```bash
cd /home/ec2-user/monitoring
bash init.sh
docker compose config --quiet
docker compose pull
docker compose up -d
bash check.sh
docker compose ps
docker stats --no-stream
free -h
vmstat 1 6
```

`init.sh`는 난수 관리자 비밀번호를 `.env`에 권한 600으로 저장한다. 재실행해도 덮어쓰지
않는다. `.env`나 비밀번호가 포함된 `docker compose config` 출력을 채팅·Git에 공유하지 않는다.
Grafana 관리자 비밀번호는 최초 DB 생성 시 적용되므로 볼륨 생성 후 `.env`를 바꿔도 기존
관리자 비밀번호가 자동 변경되지는 않는다.

`check.sh`는 준비 상태, 다섯 대상의 up=1, CPU·메모리·Swap·루트 디스크 지표 및 Loki 테스트
로그의 저장·조회를 검사한다. Python 3와 curl을 사용한다. Docker Desktop에서 실행하면
node_exporter는 Linux VM을 관측하므로 EC2 호스트 지표는 EC2에서도 다시 검증한다.
`sssOK Host Overview` 대시보드에는 중앙·개발 호스트의 수집 상태, CPU 사용률,
가용 메모리, 루트 디스크 사용률, Swap 입출력을 표시한다. `dashboards.yml`과
`host-overview.json`을 함께 배치한 뒤 Grafana 컨테이너를 재생성하면 파일에서 등록된다.
운영 호스트는 수집 연결 후 별도 검증을 거쳐 추가한다.

Grafana는 127.0.0.1:3000으로만 공개하므로 임시 조회는 로컬 AWS CLI의 Session Manager
포트 포워딩(`AWS-StartPortForwardingSession`, 원격 3000)을 이용한다. 로컬 PC에 AWS CLI,
Session Manager 플러그인, 유효한 AWS 자격 증명이 필요하다. 포트 포워딩 세션 동안만
`http://127.0.0.1:<로컬 포트>/d/sssok-host-overview`로 접속한다. 이 접속은
`monitor.ssssok.com` 전환과 무관하다. 관리자 비밀번호는 중앙 서버의 `.env`에만 저장하고
콘솔이나 채팅에 출력하지 않는다.

## 개발 연결과 재배포

개발 서버에서 임시 `dev-node.override.yml`로 검증한 CPU·메모리·Swap·부하·디스크 수집과
설정을 `backend/docker-compose.dev.yml` 본문으로 옮겼다. AMI 기본 수집기와 충돌하지 않도록 팀 node-exporter의 호스트 9100 포트 공개는 제거하고 Docker 내부로만 접근한다.
개발 CD는 기존처럼 이 Compose 하나로 실행하므로 별도 override가 필요 없다.
해당 변경이 develop에 병합되고 자동 배포되기 전까지는 종전 배포가 임시 설정을 되돌릴 수 있다.
새 Compose로 배포된 것을 확인한 뒤 서버에 남은 임시 override를 정리한다.
기존 개발 Prometheus는 같은 Docker 네트워크에서 계속 node-exporter:9100을 수집한다.
개발 CD는 앱·기존 모니터링 확인 후 `monitoring/check-dev-node.sh`로 호스트 지표와
Nginx의 비허용 IP 차단(403)을 검사한다. 실패 시 배포를 실패로 보고하되 정상 앱을 롤백하지 않는다.
이는 중앙에서의 실제 수집 성공을 보장하지 않으므로 중앙의 up 지표도 확인한다.

개발 호스트 Nginx용 `dev.nginx.conf`는 `/etc/nginx/conf.d/sssok-dev.conf`로 통합한다.
사용자가 확인한 기존 `conf.d/app.conf`와 `sites-available/dev-api.ssssok.com`은
server_name만 다르고 동작은 동일하다. 두 호스트 이름과 기존 SSE 설정을 하나의 80 포트
블록에 보존한다. 이 설정은 DNS나 운영 서버를 변경하지 않는다.
적용 전 `/etc/nginx` 전체를 권한 제한한 별도 경로에 백업한다. 기존 `conf.d/app.conf`와
`sites-enabled/dev-api.ssssok.com` 링크를 include 경로 밖으로 옮기고 새 파일을 설치한다.
별도 `sssok-node-metrics.conf`를 이미 설치했다면 중복되지 않도록 함께 비활성화한다.
공통 로그 형식 파일은 유지한다. `nginx -t`가 실패하면 reload하지 말고 기존 파일과 링크를
복원한다. 검사 성공 후 reload하고 두 Host 헤더의 `/health` 응답이 기존과 같은지 확인한다.
사설 주소 `10.0.0.104:19100`에서는 `/metrics`만 프록시하며 중앙 `10.0.20.204`만 허용한다.
개발 호스트에서 해당 사설 주소로 요청하면 403, 중앙 호스트에서 요청하면 200과 node 지표를
반환하는지 확인한다. 공유 보안 그룹 규칙은 수정하지 않는다. 설정 검사만으로 포트 충돌이나
실제 접근 제한이 검증되지는 않으므로 두 서버의 HTTP 검증이 필요하다.
롤백은 통합 파일을 제거하고 백업한 기존 파일과 링크를 원래 위치에 복원한 뒤,
`nginx -t` 성공 후 reload한다. `sites-enabled/*`는 확장자와 무관하게 읽으므로
그 디렉터리 안에서 `.bak`로 이름만 바꾸는 방식은 사용하지 않는다.
중앙 Prometheus의 node job에는 개발 `10.0.0.104:19100`을 environment=dev, server=dev로
등록한다. 개발 Nginx와 새 Compose 구성이 준비되지 않으면 이 대상은 DOWN이다.
컨테이너의 `promtool check config /etc/prometheus/prometheus.yml` 성공 후 Prometheus에
SIGHUP을 보내 반영한다. 중앙 호스트 curl 성공과 컨테이너에서의 수집 성공은 별도로 확인해야 한다.
`up{job="node",environment="dev",server="dev"}`가 1인지 확인한다.
`check.sh`는 중앙 자체 관측을 검사하므로 개발 수집 검증을 대신하지 않는다.

호스트 Nginx는 서버에서 검증한 설정을 수동 관리하며 개발 CD는 `/etc/nginx`를 덮어쓰지 않는다.
`dev.nginx.conf`는 해당 설정의 저장소 원본이다. 새 서버에서는 먼저 위 설치 절차를 수행해야 한다.
중앙 서버는 현재 수동 배포 상태다. 전용 CI/CD 코드는 위 절차로 준비했으며 실제 실행은 남아 있다.

### 개발 재배포 안정화 완료 기준

- PR CI의 `개발 호스트 관측 설정 검증`은 기본 Compose 하나만으로 호스트 9100 비공개,
  호스트 마운트, CPU·메모리·Swap 수집 옵션을 유지하는지 검사하고 Nginx 문법도 검사한다.
- 개발 CD는 앱 교체 전에 `/etc/nginx/conf.d/sssok-dev.conf`가 레포의
  `dev.nginx.conf`와 같은지 검사한다. 주석·공백 차이도 실패하므로 최초 한 번은 검토한
  레포 파일을 그대로 설치해야 한다. 서버에서 수동 작성한 파일이 동작하더라도 이 절차가 필요하다.
- 검토한 소스가 있는 개발 서버 체크아웃에서 기존 파일을 별도 경로에 백업하고
  `sudo install -m 644 backend/monitoring/central/dev.nginx.conf /etc/nginx/conf.d/sssok-dev.conf`로
  설치한다. `sudo nginx -t` 성공 후에만 `sudo systemctl reload nginx`를 실행한다.
  검사 실패 시 백업 파일을 복원하며 reload하지 않는다. 기존 중복 설정 비활성화 절차는 위와 같다.
- PR을 develop에 병합하고 개발 CD가 성공한 뒤, 중앙 서버에서 최신 `check-dev.sh`를
  배치하고 `bash check-dev.sh`를 실행한다. 이는 중앙 Prometheus의 실제 수집과 필수 지표를 검사한다.
- 후속 개발 배포에서도 같은 검증을 통과하고 Grafana의 dev 지표가 유지되는지 확인한다.
  그때 임시 `dev-node.override.yml`을 제거할 수 있다. 병합·배포 이전 수동 복구는 완료로 보지 않는다.

GitHub CI 성공은 서버 적용 성공을 의미하지 않는다. 중앙 서버에 전용 배포 경로가 마련되기 전까지
중앙 검증은 수동 실행이다. 서버 시크릿·이미지 태그 파일은 Git으로 복사하지 않는다.

## 알림과 중지

중앙 서비스 수집 실패·메모리 여유 10% 미만·디스크 여유 15% 미만을 계산하지만,
Alertmanager 수신기는 외부 발송을 하지 않는다. 중앙 전체 장애를 외부에서 탐지하는
수단과 Discord 연결은 운영 전환 전에 추가해야 한다.

```bash
# 문제가 생기면 중앙 구성만 중지한다. 볼륨은 보존된다.
docker compose down
```

데이터를 유지하려면 `down -v`를 사용하지 않는다. 실제 로그 전환 전에 일관된 볼륨 백업,
복원 시험, 과거 데이터 조회 범위와 ALB·수집 경로 롤백 절차를 마련한다.

## 공식 참고

이번 단계 로컬 검증: Compose 해석, promtool 설정·규칙 테스트, amtool 설정, Loki 설정 검사,
네 서비스 기동·메트릭 수집, Grafana 데이터소스 연결·익명 접근 차단, Loki 테스트 로그
저장·조회, `.env` 권한·재실행 보존을 확인했다. Mac Docker의 root mount propagation 제한으로
node_exporter 기동은 로컬에서 확인하지 못했다. EC2에서 `bash check.sh`로 최종 확인한다.
로컬 시험용 컨테이너와 볼륨은 정리하며 실제 서버 데이터는 사용하지 않는다.

- [컨테이너에서 호스트 수집](https://github.com/prometheus/node_exporter#docker)
- [Prometheus 보존 정책](https://prometheus.io/docs/prometheus/latest/storage/)
- [Grafana Docker 설정](https://grafana.com/docs/grafana/latest/setup-grafana/configure-docker/)

### Discord 연결 준비 — 아직 발송·배포하지 않음

`notifications.py`는 현재 설정의 그룹화·중복 억제 규칙을 유지하면서 **검토용 후보**를 생성한다.
CD는 서버의 `discord-selection.json`을 읽어 후보를 생성한다. 선택 파일이 없거나 모든 환경의 목록이 비어 있으면 무발송이다. 기본 Compose와 저장소의 `alertmanager.yml`은 계속 무발송 상태이며, 코드 병합만으로 발송이 켜지지 않는다.

| 선택 | 포함하는 개발 알림 | 확인할 화면 |
| --- | --- | --- |
| `app` | 앱 중단, 5xx 비율, P95 응답 지연 | 중앙 앱 대시보드 |
| `host` | CPU 과부하, 메모리 부족, 디스크 부족·위험·24시간 내 고갈 예상 | 중앙 호스트 대시보드 |
| `logs` | Alloy 중단, 전송 실패, 로그 유실 | 중앙 로그 전송 대시보드 |

저장소의 `backend/monitoring/central`에서 후보만 확인한다. 서버에서 적용하는 명령이 아니다.

```bash
# 옵션이 없으면 기존 무발송 설정을 그대로 출력한다.
python3 notifications.py
# 앱 알림만 개발 환경에서 이전하는 후보를 출력한다.
python3 notifications.py --enable-dev app
# 여러 묶음은 옵션을 반복한다.
python3 notifications.py --enable-dev app --enable-dev logs
```

- **라우팅**은 누가 받을지를 결정한다. `environment=dev`, `server=dev`, 선택한 알림 이름을 모두 만족해야 `discord-dev`로 간다. 운영도 별도 선택한 묶음에 한해 `environment=prod`, `server=prod`를 모두 만족하면 `discord-prod`로 간다. 선택하지 않은 알림과 중앙 알림은 무발송이다.
- **메시지 템플릿**은 무엇을 보여줄지를 결정한다. 발생/복구 상태, 환경·서버·심각도, 로그 전송 목적지(`host`), 유실 사유와 중앙 Grafana 링크를 넣는다. 최대 3개 알림의 요약·설명을 길이 제한하여 표시한다. 누락한 상세는 대시보드에서 확인한다.
- **복구 알림**은 `send_resolved: true`로 설정한다. 실제 Discord 수신·전송 성공을 확인한 것은 아니며, 이번 검증은 라우팅과 메시지 렌더링까지다.
- **비밀값**은 `/run/secrets/central_discord_webhook` 파일로 읽는다. `compose.discord.yml`의 환경변수 기반 secret이 서버 `.env`의 `CENTRAL_DISCORD_WEBHOOK_URL`을 전달한다. Python은 비밀 파일 생성·chown·버전별 보관을 하지 않는다. 현재 고정한 Alertmanager 이미지의 사용자 65534에 맞춰 Compose에 uid/gid 65534, mode 0400을 선언하고 실제 이미지로 읽기 검증한다. 이미지 사용자 변경 시 선언도 함께 검증해야 한다. URL을 Git·명령 인수·CI 로그에 넣지 않는다.

다음 단계는 **서버에서 개발 앱 알림을 실제 전환**하는 것이다. 배포가 관리하는 `alertmanager.yml`을 수동 덮어쓰지 않는다. 중앙 규칙의 무발송 상태를 먼저 점검한 뒤, 개발 앱 알림의 기존 발송을 끄고 서버 선택 파일에 `{"dev": ["app"]}`을 지정하여 중앙 CD를 실행한다. 별도 Alertmanager 사이에는 중복 억제가 공유되지 않으므로 이전 묶음별 발송 담당을 하나로 유지하고 전환 시각·짧은 공백을 기록한다. 되돌릴 때는 중앙 발송을 먼저 끄고 기존 발송을 켠다.

기존 중앙 검증 안의 `test-notifications.py`가 실제 배포 이미지의 `amtool`로 설정 문법, 묶음별 환경 격리, 발생/복구 메시지를 검사한다. Docker 네트워크를 차단하며 실제 웹훅이나 Discord는 호출하지 않는다. 별도 CI job은 추가하지 않는다.


### CD에서 발송 선택과 웹훅을 다루는 방식

실행 대상은 **중앙 서버 `10.0.20.204`의 전용 CD 러너**다. 앱 서버는 변경하지 않는다.

| 파일 (`/home/ec2-user/monitoring` 기준) | 관리 주체 | 역할 |
| --- | --- | --- |
| `discord-selection.json` | 서버 담당자 | 발송 묶음 선택. 예: `{"dev": ["app"]}`. CD가 덮어쓰지 않음 |
| `.env`의 `CENTRAL_DISCORD_WEBHOOK_URL` | 서버 담당자 | 웹훅 원본. CD가 덮어쓰거나 백업·출력하지 않음 |
| `compose.discord.yml` | 저장소 | 환경변수 기반 secret과 컨테이너 내 권한 선언 |
| `alertmanager.yml`, `compose.notifications.yml` | CD | 선택에 따라 생성한 설정. 실패 시 이전 설정 복원 |

1. 배포 잠금을 획득하고 선택을 검사한다. 선택 파일이 없거나 모든 환경의 목록이 비어 있으면 무발송이다.
2. 후보 설정을 생성한다. 선택한 묶음이 있을 때만 Compose secret 선언을 포함한다.
3. 실제 이미지·네트워크 차단 컨테이너에서 `.env` 값 전달, URL 형식, 파일 읽기, Alertmanager 문법을 검사한다. 누락·오류는 기존 서비스 중단 전에 실패한다. Docker Compose의 dotenv 해석을 사용하고 셸의 동명 변수는 제거한다.
4. 기존 실행 설정이 환경변수 secret을 사용하면 컨테이너에서 이전 값을 읽어 배포 프로세스 메모리에만 보관한다. 읽을 수 없으면 중단한다.
5. 기존 설정·Grafana 데이터를 백업하고 배포한다. 실패 시 이전 설정을 복원하며, Compose에 이전 웹훅 값을 자식 프로세스 환경으로 전달한다. 성공·실패 후 보관한 참조를 해제한다.

**복구 범위:** 같은 배포 실행 안의 자동 복구는 직전 웹훅을 사용한다. 과거 웹훅 파일을 서버에 누적하지 않으므로, 프로세스 강제 종료 후 수동 복원 또는 과거 백업 복원에는 현재 `.env` 값이 사용된다. 이전 발송 대상이 필요하면 담당자가 `.env`를 복원해야 한다. `.env`의 새 값과 서버 선택은 자동 복구 후에도 다음 배포 의도로 남는다. 이미 폐기한 Discord 웹훅은 복구할 수 없다.

알림 연결 후 수동 Compose 조작에는 `compose.yml`, `compose.web.yml`, **`compose.notifications.yml` 세 파일**을 함께 지정한다. 발송 해제는 해당 환경의 목록을 비우고 중앙 CD로 배포한다. 다른 환경의 선택은 유지한다. 배포 중에는 `.env`와 선택을 바꾸지 않는다. 실제 서버 적용·Discord 수신은 별도 확인한다.


### 자원·응답 지연 초기 기준

CPU 85%·10분, 가용 메모리 10%·5분, P95 1초·5분은 초기 경고 기준이다. 부하 시험과 정상 트래픽 관측 후 조정한다. CPU는 idle을 제외한 전체 코어 평균이므로 I/O 대기 등도 포함하며 원인은 호스트 대시보드에서 확인한다. 기존 CentralMemoryLow는 HostMemoryLow로 통합하여 중앙 메모리 알림을 중복 생성하지 않는다.

응답 지연은 환경·서버별 HTTP 히스토그램으로 추정하며 Actuator·health·SSE를 지연과 최소 요청 수 양쪽에서 제외한다. 5분 요청 100건 미만이면 발생하지 않으므로 개발의 저트래픽 지연과 호출량이 적은 특정 API의 지연은 놓칠 수 있다. 시계열 부재를 정상 0으로 치환하지 않는다. 새 규칙은 조건 해소 시 발생 상태를 추가 유지하지 않으며, 기존 발송 그룹 대기·변경 주기는 그대로 적용한다.

CPU·메모리는 Discord host 묶음, 응답 지연은 app 묶음에 포함한다. 이미 해당 묶음을 활성화한 서버라면 다음 배포부터 새 규칙도 발송 대상이다. CPU와 응답 지연은 서로 억제하지 않는다. 실제 서버 적용·발송은 아직 수행하지 않았다.


### 리뷰 반영: 공통 수집 경로 장애와 배포 중 로그 폐기

Nginx 19100 포트를 공유하는 node/backend/alloy가 모두 실패하면 MetricsEndpointDown으로 알린다. node-exporter만 실패한 경우는 NodeMetricsDown으로 구분하며 앱·Alloy 알림을 숨기지 않는다. 대표 알림은 app/host/logs 어느 묶음을 선택해도 발송 대상으로 포함하여, 발송되지 않는 대표 알림이 선택된 개별 알림을 숨기는 상황을 방지한다. 대표 알림은 개별 수집 실패와 같은 5분 복구 유지 시간을 두어 공통 장애 복구 직후 잔류 개별 알림이 튀어나오는 것을 줄인다. 이후 개별 장애가 남아 있으면 다시 개별 알림으로 전달한다. 지표 세 가지 실패로 실제 서버 중단 원인을 확정하지 않으며, 수집 대상 자체가 삭제된 경우의 감지는 별도다.

중앙 CD는 백업 당시와 Loki/Nginx 설정 파일 내용이 같으면 강제 재생성을 생략한다. 서비스 정의 변경은 Compose의 변경 감지에 맡기며, bind 파일 내용이 바뀌면 강제 재생성한다. 실패 복원은 중간에 읽은 설정이 불확실하므로 기존처럼 강제 재생성한다. 이 조치는 변경 없는 배포의 로그 경로 중단을 줄이며 무중단이나 무유실을 보장하지 않는다.

LogEntriesDropped의 10분 증가량 > 0은 유지한다. 실제 폐기는 배포 중이라도 확인해야 하므로 자동 silence나 최소 폐기 건수 상향을 도입하지 않는다. 짧은 for는 단발 폐기 기록도 10분 창 안에 남아 있어 단순 지연에 그칠 수 있다. Loki/Nginx 설정 변경 또는 실패 복원 시에는 계획된 중단 가능성을 배포 전에 공유하고, 배포 후 중앙 목적지의 폐기 증가량·전송 재개·최신 로그를 확인한다. 과거 로컬 Loki 사본이 남아 있는지와 중앙 유실은 별도로 판단한다. 로그 단일 전송 전환 전에 실제 배포에서 폐기 여부를 측정하고 필요하면 버퍼·재시도 및 유지보수 알림 정책을 추가 설계한다.

### 로그 전송 대시보드 목적지 필터 검증

`log-transfer.json`의 목적지 선택은 `` host=~`${destination:regex}` `` 형태의
PromQL raw 문자열(백틱)을 사용한다. Grafana의 `:regex`가 IP의 점을 `\.`으로
이스케이프하므로, 이를 큰따옴표 문자열에 그대로 넣으면 PromQL 파싱 오류가 난다.
raw 문자열은 이스케이프를 정규식에 그대로 전달하여 IP를 정확하게 선택한다.
`All`의 사용자 지정 정규식 `.*`도 그대로 동작한다.

`python3 -B test-log-transfer.py`는 실제 대시보드에서 선택값과 8개 조회식을 읽어
환경 3개 × 목적지 3개의 72개 조회식을 배포 이미지의 promtool로 검사한다.
누적 전송 패널은 합성 지표로 9개 조합을 평가하여 환경·목적지 격리와 IP의 점이
와일드카드로 바뀌지 않는지도 확인한다. `validate.py`에서 함께 실행하므로 새 CI job은 없다.
Grafana 단일 값 regex 보간을 재현하는 검사이며 브라우저 E2E는 아니다.
배포 후에는 개발·운영 각각에서 All, 중앙 IP, 기존 Loki를 선택하여
8개 패널의 파싱 오류가 사라지고 선택한 목적지만 표시되는지 확인한다.


### 서버 .env로 Discord 웹훅 관리

`/home/ec2-user/monitoring/.env`에 `CENTRAL_DISCORD_WEBHOOK_URL`을 등록한다.
기존 Grafana 변수 등은 유지한다. 등록만으로 발송하지 않으며 `discord-selection.json`으로
개발 묶음을 선택한 배포에서만 Compose secret이 전달된다.

`compose.discord.yml`은 JSON으로 표기한 유효한 Compose YAML이다. secret 원본은
환경변수 이름만 선언하며 실제 값은 넣지 않는다. Python이 소유권을 바꾸는 Docker 보조
컨테이너와 `secrets/central_discord_webhook-*` 파일 생성은 제거했다.
Compose 환경변수 secret·권한 동작은 Docker Compose 2.32.4에서 격리 검증했다.
실서버 버전의 지원 여부도 배포 사전 검사에서 확인하므로 수동 파일 생성은 필요 없다.

기존 파일 기반 설정·백업이 남아 있다면 그 파일은 자동 삭제하지 않는다.
현재 실행 설정과 보존 백업이 더 이상 참조하지 않는 것을 확인한 뒤 별도로 정리한다.

알림 설정 생성은 `notifications.py`로 합쳤고, 라우팅·메시지·Compose secret 검사는
`test-notifications.py`에서 함께 실행한다. `prepare-discord.py`, `test-discord.py`는 제거했다.


### 개발·운영 앱 알림 이전

선택 파일은 환경별로 독립적이다. 기존 `{"dev": ["app"]}`도 그대로 지원하며,
운영을 추가할 때만 `{"dev": ["app"], "prod": ["app"]}`로 바꾼다.
키가 없는 환경이나 빈 목록은 무발송이다. 두 환경은 같은 서버 `.env` 웹훅을 사용하고,
수신자·메시지 환경·대시보드 링크는 dev/prod를 구분한다.
후보 확인에는 `--enable-dev app --enable-prod app`을 사용한다.

전환 순서:
1. 운영의 기존 알림 목록·중앙 수집 상태를 확인한다.
2. 기존 운영 앱 알림 2개만 임시 음소거하고 중앙 선택에 prod/app을 추가한다.
3. 운영 선택을 지원하는 커밋으로 중앙 CD를 실행하고 운영 발생·복구 메시지를 확인한다.
4. 개발 app은 중앙 발생·복구 수신을 확인했으므로 병합 후 개발 자동 CD에서 기존 앱 발송을 해제한다.
   **운영은 중앙 발생·복구 수신 확인 전 main → deploy 승격을 하지 않는다.** 운영 CD는 승격 후 기존 앱 발송을 해제한다.
   기존 설정은 `environment=dev|prod`의 `BackendDown`, `BackendHigh5xxErrorRate`만
   무발송 수신자 `migrated-app`으로 보낸다. 디스크·로그 알림은 기존 발송을 유지한다.
5. 임시 음소거 만료 전에 영구 설정 적용을 확인한다. 배포가 늦으면 음소거를 연장한다.

중앙 운영 수신을 확인하기 전에 기존 운영 발송 해제 설정을 적용하지 않는다.
롤백은 중앙 해당 환경의 app 선택을 해제하고 CD 적용을 확인한 뒤 기존 발송을 복원한다.
알림 선택에 운영을 추가하기 전까지 개발만 발송하는 현재 서버 설정은 유지한다.


### 개발 중앙 전환 완료 후 배포

개발의 저장·조회·알림은 중앙 서버에서 운영한다. 개발 Compose에는 앱·Nginx·Alloy·
node-exporter·소켓 프록시만 남기고 Alloy는 `write.central.alloy`로 중앙에만 전송한다.
`monitoring-mode`, `DEV_ALLOY_WRITER`, legacy 프로필과 전환 스크립트는 더 이상 사용하지 않는다.
기존 서버에 모드 파일이 남아 있어도 배포에 영향을 주지 않는다.

개발 CD는 앱 헬스체크, Nginx·지표 접근 제한, Alloy 설정 검증과 reload,
중앙 Loki 시험 로그 수신(HTTP 204)을 확인한다. 기존 Grafana 비밀번호와 모니터링용
Discord 웹훅을 요구하거나 기존 저장 서비스를 시작·중지하지 않는다.
앱 의견 알림용 `DISCORD_FEEDBACK_WEBHOOK_URL`은 별개로 유지한다.

중앙 전환 시 이미 중지하고 재시작 정책을 해제한 기존 4개 컨테이너와 데이터 볼륨은
이번 정리에서 삭제하지 않는다. Compose 정의 삭제는 기존 데이터 삭제 명령이 아니다.
`down -v`, 볼륨 정리, `--remove-orphans`를 배포에 추가하지 않는다.
Alloy의 수집 위치 볼륨은 계속 같은 것을 사용한다.

운영 Compose와 공통 기존 모니터링 설정은 운영에서 아직 사용하므로 유지한다.
개발 legacy 복귀 기능은 제거했으며 앱 이미지의 직전 버전 롤백은 그대로 유지한다.

개발 배포 후 중앙에서 6개 수집 대상, 최신 개발 로그, 알림 평가를 다시 확인한다.
그다음 기존 사양에서 부하 시험 기준치를 측정한다. 부하 시험용 대시보드 보강,
운영 전환과 인스턴스 축소는 별도 단계로 진행한다.

### 부하 시험에서 볼 화면과 순서

개발 서버는 중앙 전환 후 같은 사양으로 먼저 측정한다. 부하 발생기는 개발 서버 밖에서 실행한다.
개발과 운영이 RDS 인스턴스를 공유하므로 운영 알림과 RDS 지표도 함께 관찰한다.

| 확인할 질문 | 화면 / 지표 |
| --- | --- |
| 목표 부하가 실제로 들어갔는가? | k6 실제 요청량·dropped iterations와 백엔드 API별 요청/초 비교 |
| 어느 API부터 느려지는가? | 백엔드 API별 p95·p99, HTTP 4xx/5xx 및 429 응답량 |
| 앱 내부 병목인가? | Heap, GC 정지 시간 비율, Hikari active/max·pending·획득 대기 시간 |
| 인스턴스가 부족한가? | 호스트 CPU·메모리·swap·iowait·steal, 중앙 서버 자원도 함께 확인 |
| 비동기 작업이 밀리는가? | 미디어 전송 화면의 처리 시간·큐·활성 스레드·ZIP 대기 |
| 관측 자체가 정상인가? | 로그 전송 화면의 수집 상태·재시도·폐기, 최신 로그 |
| 공유 DB에 영향이 있는가? | AWS RDS 화면의 CPU·연결 수·지연·메모리와 운영 응답 지연 |

Grafana 응답 시간은 서버 HTTP 처리 기준이다. k6의 네트워크 포함 응답 시간,
업로드 등록부터 SSE 완료까지의 시간, ZIP 완료 대기는 별도로 측정한다.
패널의 p99는 최근 구간 히스토그램 추정치이므로 k6 전체 실행 p99와 동일하지 않다.
429와 데이터 없음은 서로 다르며, 앞단 Nginx의 거절은 앱 지표에 없을 수 있다.

5명 사전 확인 → 30명 예비 시험 → 단계별 증설 순서로 수행한다. 시험 시작·종료 시각,
앱/스크립트 버전, 데이터 규모, 실제 부하를 함께 기록하고 대시보드 시간 범위를 맞춘다.
운영 알림·앱 재시작/OOM 발생 시 중단하며 세부 부하와 중단 기준은 #517 계획을 따른다.
이번 변경은 패널 보강이며 실제 부하 시험이나 인스턴스 사양 변경은 실행하지 않는다.

### 연결 풀 증설 비교와 화면 이동 (#583)

5개 대시보드 상단의 백엔드·호스트·미디어 전송·로그·로그 수집 상태 링크로 이동한다.
링크는 현재 시간 범위와 환경을 전달하며, 서비스·로그 수준 등 화면별 변수는 전달하지 않는다.
호스트·로그 수집 상태 화면은 All 선택을 지원하므로, 단일 환경만 지원하는 백엔드·미디어·로그
화면으로 갈 때는 명시적인 dev/prod 링크를 제공한다. All 값을 단일 환경 화면으로 전달하지 않는다.

백엔드 화면 하단에서 기존 active/idle/pending/max·평균 획득 대기와 함께 다음을 확인한다.

| 패널 | 읽는 방법 |
| --- | --- |
| DB 연결 점유 · 평균 사용 시간 | 반환된 연결의 평균 점유 시간. SQL 시간만이 아니며 장기 점유가 평균에 가려질 수 있다. |
| DB 연결 획득 timeout · 최근 1분 | 겹치는 1분 구간의 증가 추정치. 값을 합산하거나 HTTP 500 건수로 해석하지 않는다. |
| 좋아요 후속 이벤트 오류 · 선택 기간 | 종료 시각 기준 전체 기간을 Instant로 집계. HTTP 200의 후속 실패도 가능하며 모든 오류가 연결 timeout인 것은 아니다. |
| 좋아요 후속 이벤트 오류 · 원문 | 최신 100줄. requestId로 로그 화면에서 최종 응답 상태·처리시간을 확인한다. |

로그 결과 없음은 수집 정상이나 오류 0건을 보장하지 않아 0으로 치환하지 않는다.
RDS CloudWatch 데이터소스는 현재 연결되어 있지 않다. 상단 공유 RDS 링크로 서울 리전의
`sssok-db`를 열고 같은 시간 범위를 직접 설정해 CPU·메모리·swap·I/O·연결 수를 확인한다.
이 링크는 Grafana 시간 범위를 AWS에 자동 전달하지 않는다.

개발 앱 풀은 10→20으로 비교하며 timeout 3초·운영 풀·RDS 한도는 유지한다.
대시보드 반영은 개발 앱 배포와 별개인 중앙 모니터링 배포 절차를 따른다.
PR만으로 실서버 화면이 즉시 변경되지는 않는다. 재측정에서는 동일 코드·데이터·발생기 조건으로
90·120·150명과 후속 이벤트 오류를 비교하고, RDS 부담이나 운영 영향이 나타나면 중단한다.

### 업로드 단계와 전체 트레이스 (#845)

- **sssOK Upload Stages** (`/d/sssok-upload-stages`): 완료 등록·후처리 단계별 평균,
  호출량·예외 발생량, 사진/영상·첫 시도/재시도별 평균 큐 대기, 후처리 결과별 시간/처리량.
- **sssOK Trace Overview** (`/d/sssok-trace-overview`): 전체 HTTP 요청량·5xx 비율·p95와
  API별 p95를 보고, 아래의 전체/느린 구간/오류/업로드 후처리 행을 펼쳐 Tempo를 검색한다.
  trace ID를 클릭하면 Explore에서 세부 span을 확인할 수 있다. 로그의 View trace 링크도 유지한다.
- 상단 링크는 환경(dev/prod)과 시간 범위를 유지한다. 기본 15분, 자동 갱신 없음,
  Tempo 검색당 최대 20건이다. 검색 결과는 전체 건수나 느린 순위가 아니며, 많은 결과를 찾을 때는
  Explore에서 조건을 좁힌다. `duration > 1s`는 개별 span의 시간 조건이다.
- 전체 요청 통계는 샘플링과 무관한 Prometheus 지표다. Tempo에는 수집된 표본만 존재하고 현재
  보관 기간은 24시간이다. 운영에서 트레이싱이 비활성화돼 있으면 메트릭만 보일 수 있다.
- #843 배포 이전에는 후처리 단계·큐 대기 데이터가 없다. 배포 후 실제 작업과 두 번 이상의
  메트릭 수집이 필요하다. 데이터 없음은 0초/오류 0건이 아니며 배포·호출·수집 상태를 확인한다.
- 단계 시간은 히스토그램이 없는 평균값이며 p95로 해석하지 않는다. 부모/자식 단계는 중첩되어
  합산하지 않는다. 큐 대기는 available_at→선점이며 재시도 백오프·선점 이후 실행기 대기를 제외한다.
- 단계 `outcome=error`는 예외 기준이다. 정상 반환한 업무 실패는 후처리 결과 패널과 span의
  `processing.result`를 함께 본다. 브라우저→R2 원본 전송은 백엔드 계측 범위 밖이다.
- metrics-generator, TraceQL metrics, Service Graph, SQL 자동 계측은 추가하지 않는다.
  기존 수집량은 동일하지만 대시보드 조회에 따른 Prometheus/Tempo 부하는 발생한다.

신규 JSON 두 개는 Compose 마운트와 deploy.py의 배포·백업·롤백 목록에 포함된다.
중앙 CI에서 PromQL 문법, Tempo 실제 검색, Grafana 7개 자동 등록·재생성, 배포 롤백을 검증한다.
병합 후 **중앙 모니터링 배포**가 필요하며 앱 dev 배포만으로 화면이 추가되지는 않는다.
