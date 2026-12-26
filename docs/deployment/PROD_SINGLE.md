# 운영 단일 앱 배포

## 정기 배포

main → deploy PR을 병합하면 Backend Prod ECR Single App이 자동으로 실행된다. 보호된 deploy 브랜치의 push가 트리거다. 별도 Actions 실행이나 SHA 입력은 필요 없다. 프론트엔드 CodePipeline도 같은 브랜치를 사용한다.

1. 현재 deploy 커밋과 서비스 중인 커밋을 확인한다.
2. ARM64 이미지를 ECR에 게시하고 지문을 대조한다.
3. 최신 deploy 커밋인지 다시 확인한 뒤 SSM에 rollout을 요청한다.
4. 공개 헬스와 버전을 확인한 뒤 태그를 생성한다.

## 서버 준비와 예외 처리

최초 전환을 마친 서버에는 인프라 저장소의 운영 절차에 따라 /etc/sssok/rollout.enabled를 한 번 설정한다. 서버 교체가 차단된 상태에서는 배포가 완료되지 않는다.

수동 실행은 deploy 브랜치와 최신 40자리 SHA를 지정한다. verify는 이미지 검증만 요청한다. finalize는 PROD_CONFIRMED_SHA와 일치하는 실행 중인 버전의 태그만 복구한다. 두 모드 모두 앱을 교체하지 않는다.

Actions secrets는 PROD_ECR_PUBLISH_ROLE_ARN, PROD_SSM_VERIFY_ROLE_ARN, PROD_SSM_VERIFY_INSTANCE_ID를 쓴다. 다른 SSM 명령의 출력을 읽는 권한은 없으므로 요청 접수와 실제 서버 결과를 구분한다.

## 이후 교체와 실패 대응

rollout은 이미 서비스 중인 SHA를 거부한다. 마이그레이션이 달라지면 서버에서 교체를 중단한다. 단일 앱이 재기동되는 동안 잠깐 요청이 실패할 수 있다. 교체 실패 시 이전 이미지 복귀를 시도하므로 SSM과 공개 버전을 확인한다. DB 변경은 자동 복구되지 않는다.

공개 상태와 전체 SHA가 연속 세 번 일치해야 한다. 태그를 쓰기 직전 최신 deploy 커밋과 응답을 다시 확인한다. 기존 태그가 다른 커밋을 가리키면 중단한다. 누락된 태그는 한 번의 원자적 push로 생성한다. 새 이미지가 이미 서비스 중이면 재배포 대신 승인된 finalize로 태그와 릴리스를 복구한다.

기존 [블루 그린 워크플로](archive/prod-blue-green/deploy-prod.yml.txt)는 참고용이다. 문장 부호만 다듬었다. 복원할 때는 두 배포가 동시에 실행되지 않도록 별도 리뷰를 거친다.
