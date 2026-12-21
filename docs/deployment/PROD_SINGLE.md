# 운영 단일 앱 배포

기존 Backend Prod Deploy는 deploy 브랜치로 승격하면 기존 서버에 배포한다. 이 경로를 실행하지 않으려면 검증 목적으로 deploy 브랜치를 갱신하지 않는다. 새 워크플로는 수동 실행 전용이다.

1. 운영 배포 도구와 IAM을 준비한다. Actions secrets에 PROD_ECR_PUBLISH_ROLE_ARN, PROD_SSM_VERIFY_ROLE_ARN, PROD_SSM_VERIFY_INSTANCE_ID를 등록한다. PROD_SINGLE_ROLLOUT은 비워 둔다.
2. 워크플로가 기본 브랜치와 deploy 양쪽에 포함된 정식 릴리스에서 Backend Prod ECR Single App을 선택한다. deploy 브랜치와 검토한 40자리 SHA를 지정하고 verify를 실행한다.
3. Actions 요약의 명령 ID로 SSM에서 Success를 확인한다. 초록색 Actions는 요청 접수까지만 의미한다. verify는 이미지를 내려받고 설정을 확인하며 앱을 시작하지 않는다.
4. 실제 전환은 별도 작업이다. 기존 배포 경로를 보관하고 자동 실행을 해제한 후에만 신규 경로를 운영에 사용한다. 원본 쓰기 중지, 최종 DB 동기화와 수동 최초 기동이 필요하다.
5. 이후 교체는 서버 승인 파일과 PROD_SINGLE_ROLLOUT=true가 모두 필요하다. 최신 deploy SHA로 rollout을 실행하고 SSM 결과와 /version 응답을 대조한다. 스키마 변경은 별도 검토한다. 실패 시 이전 앱의 상태를 확인하고 추가 실행을 멈춘다.

이 워크플로 자체는 릴리스 태그를 만들지 않는다. 전환 전에 기존 태그 생성 단계를 신규 배포 성공 확인 뒤로 옮긴다.
