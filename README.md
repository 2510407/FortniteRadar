# Fortnite Radar v0.1.0

포트나이트 공식 서버 상태 자동 감시 + 자체 원본 메타데이터 비교 엔진의 첫 버전입니다.

## 현재 구현

- 공식 Epic Games Status API 직접 조회 (Fortnite 구성요소만)
- Cloudflare Worker 1분 주기 감시, 공식 Statuspage 웹훅으로 즉시 재확인 가능
- 공식 로그인·게임 서비스·매치메이킹 점검/장애/정상화 감지
- 점검 예정 및 변경 공지 감지 (시간은 Discord 사용자 시간대에서 표시)
- Discord Embed 알림, 멘션 차단, 동일 상태 중복 억제
- D1에 상태 및 발송 여부 저장, 실패한 발송은 다음 회차 재시도
- 독립적 SHA-256 기반 파일 메타데이터 Diff (추가/수정/삭제)
- 파일명 기반 후보 분류, GitHub Actions 자동화 템플릿

**중요:** 공식 상태 페이지에서 반영된 상태만 감지합니다. 실제 서버가 먼저 열리는 경우까지 보장할 수 없고 무료 서비스 스케줄 역시 지연될 수 있습니다. 원본 포트나이트 패치 파일 다운로드/포맷 파서, 미출시 콘텐츠 판정 및 디스코드 슬래시 명령은 아직 구현되지 않았습니다. 승인된 원본 소스를 연결해야 자동 Diff가 작동합니다. 외부 유출 API를 사용하지 않습니다.

## 1. Discord 채널 연결

Discord 서버 관리자 권한으로 채널 설정 → 연동(Integrations) → 웹후크(Webhooks) → 새 웹후크 생성. 서버 상태 채널을 선택한 뒤 URL을 복사합니다.
이 주소는 비밀번호처럼 관리하세요. 공개 저장소나 채팅에 붙여 넣지 않습니다.

일단 Discord Webhook으로 알림을 보냅니다. 상시 연결되는 별도 봇 계정이나 토큰은 v0.1.0에서 필요하지 않습니다.

## 2. Cloudflare 무료 배포

Cloudflare 계정과 Node.js LTS가 필요합니다. 이 구성은 무료 플랜 범위를 목표로 하지만, 적용되는 계정별 한도 및 가입 요건은 확인하세요.

저장소를 복제하거나 ZIP을 압축 해제한 후, 프로젝트 루트 터미널에서 다음을 실행합니다.

```bash
cd worker
npm install
npx wrangler login
npx wrangler d1 create fortnite-radar
```

출력된 데이터베이스 ID를 `wrangler.toml`의 `database_id`에 붙여 넣습니다.
이후:

```bash
npx wrangler d1 execute fortnite-radar --remote --file schema.sql
npx wrangler secret put DISCORD_WEBHOOK
npx wrangler secret put STATUS_HOOK_TOKEN
npx wrangler deploy
```

- DISCORD_WEBHOOK: 1단계에서 만든 Discord 주소 (터미널 입력 프롬프트에서 설정).
- STATUS_HOOK_TOKEN: 최소 32자 무작위 문자열. 비밀번호 관리자 등을 사용해 생성. 오직 비밀 설정과 공식 구독 URL 입력 시에만 사용합니다.
- 배포된 Worker URL의 `/health`를 방문하면 서비스 응답을 확인할 수 있습니다.
- `/status`는 최근 공식 상태 스냅샷을 보여줍니다(공개 데이터만). 최초 실행까지 503일 수 있습니다.
- Cron 실행 후 초기 연결 확인 알림 1회가 Discord에 도착합니다. 일정이 적용되기까지 시간이 걸릴 수 있습니다.

### 변경 즉시 수신 (공식 구독)

1. https://status.epicgames.com 에서 Subscribe to Updates를 누릅니다.
2. Webhook 옵션이 나타나면 URL에 자신의 Worker 주소 + `/hook/` + 설정한 STATUS_HOOK_TOKEN을 입력합니다.
3. 이메일 및 CAPTCHA 등 해당 사이트의 수동 등록 절차를 완료합니다.
4. 공식 웹훅 도착 시 Worker는 외부 요청에 포함된 데이터를 신뢰하지 않고 공식 API를 다시 읽습니다.
5. 웹훅 등록이 불가능해도 1분 Cron이 보조 수단으로 계속 작동합니다.

웹훅 비밀 URL은 외부에 공개하지 마세요. 오류 진단: `npx wrangler tail`. 발송 성공 후 D1 갱신 실패처럼 극단적인 경우에는 중복 알림이 발생할 수 있습니다. `under_maintenance` 또는 장애 전환은 접속 중단 가능성을 나타내며, 실제 플레이 가능 상태를 직접 측정하지 않습니다.

## 3. 자체 데이터 변경 분석

현재 분석기는 **직접 접근/분석이 허용된 파일의 목록 또는 메타데이터(JSON)** 를 입력으로 받아 비교합니다. 실제 게임 전용 수집기는 아직 연결되지 않았습니다. 보호된 콘텐츠 접근, 암호화 우회 등을 시도하지 않습니다.

입력 계약:

```json
{
  "build": "example-1",
  "files": [
    {
      "path": "Example/Outfit.json",
      "size": 123,
      "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "metadata": {"optional": "value"}
    }
  ]
}
```

해시는 예시일 뿐 실제 게임 데이터가 아닙니다.
정상적인 원본 폴더에서 직접 목록을 만들려면:

```bash
python analyzer/radar.py snapshot ./authorized-data --build my-version --out ./manifest.json
python analyzer/radar.py scan --manifest ./manifest.json
```

첫 분석은 기준 상태만 저장합니다. 다음 빌드부터 새 파일, 수정 파일, 사라진 파일과 메타데이터 변경을 보고합니다. 파일명 기반 분류 결과는 미출시 사실을 확인한 것이 아닙니다.

### GitHub Actions 자동 분석

현재 이 저장소는 공개입니다. 분석 작업을 활성화하면 .radar/ 상태와 경로 목록이 공개 커밋될 수 있으므로, 비공개 데이터에는 이 공개 저장소의 분석 워크플로를 활성화하지 말고 별도 비공개 저장소에서 실행하세요. 저장되는 정보의 배포 권한을 확인하세요.

주의: 무료 GitHub Actions 사용량은 저장소 및 계정의 플랜에 따라 제한됩니다. 15분 주기 실행은 사용량을 소비하고 지연될 수 있습니다. 필요한 경우 Cron 간격을 늘리거나 수동 실행만 사용하세요. 무료 한도 초과 방지를 위한 결제 설정도 확인합니다.

1. Settings → Secrets and variables → Actions → Secrets에 AUTHORIZED_MANIFEST_URL(허가된 원본 데이터의 JSON HTTPS 주소), DISCORD_ANALYSIS_WEBHOOK(선택)을 추가합니다.
2. Variables에서 ENABLE_MANIFEST_MONITOR를 `true`로 설정합니다. 소스가 준비되기 전에는 활성화하지 마세요.
3. Actions → Authorized metadata monitor → Run workflow를 실행합니다. 이후 설정된 스케줄에서 자동 작동합니다.
4. 분석 결과는 `.radar/state.json` 및 `.radar/latest-diff.json`으로 저장됩니다.

현재 소스에는 게임 전용 자동 다운로드 로직이 없으므로 URL을 설정하지 않으면 분석을 시작하지 않습니다. 저장소 기본 브랜치에 커밋할 권한이 필요하며 보호 규칙에 따라 푸시가 막힐 수 있습니다.

## 4. 검증

```bash
cd worker
node --test
cd ../analyzer
python -m unittest -v
```

Worker는 모의 공식 API 응답과 로컬 SQLite D1 어댑터로 확인합니다. 실제 Cloudflare 배포와 Discord 서버 전송은 사용자 계정 및 연결 정보가 있어야 검증할 수 있습니다.

## 공식 문서

- Epic Games Status API: https://status.epicgames.com/api
- Cloudflare Cron: https://developers.cloudflare.com/workers/configuration/cron-triggers/
- Cloudflare limits: https://developers.cloudflare.com/workers/platform/limits/
- Discord webhooks: https://discord.com/developers/docs/resources/webhook
- GitHub Actions schedules: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax

Fortnite 및 Epic Games의 공식 제품이 아닌 독립 프로젝트입니다.
