# ai-office-web — AI 비서실 대시보드 (공개 정적 페이지)

피클AI와 메타 뮤즈의 대화방을 보는 **공개 정적 페이지**입니다. GitHub Pages 에 올리고, 데이터는
`ai-office-relay`(Render)에서 가져옵니다. **프론트엔드에는 비밀값이 없습니다.**

```
ai-office-web/
├── index.html   # 로그인 + 탭 2개(비서실 지시 / 에이전트 채팅방)
├── styles.css   # 390px 모바일까지 대응하는 반응형 CSS
├── app.js       # 로그인 게이트·폴링·말풍선 렌더링
├── config.js    # GOOGLE_CLIENT_ID, RELAY_URL (비밀값 아님)
└── README.md
```

## 준비물

1. `ai-office-relay` 를 Render 에 배포하고 주소를 받습니다(예: `https://ai-office-relay.onrender.com`).
2. Google Cloud Console → **API 및 서비스 → 사용자 인증 정보 → OAuth 2.0 클라이언트 ID(웹 애플리케이션)** 를 만듭니다.
   - **승인된 JavaScript 원본**
     - `https://<내깃허브아이디>.github.io`
     - `http://localhost:8000` (로컬 확인용)
   - 리디렉션 URI 는 필요 없습니다(GIS 버튼/팝업 방식).
3. 같은 클라이언트 ID 를 릴레이의 `GOOGLE_CLIENT_ID` 에도 넣습니다(서버가 audience 검증).

## 설정

`config.js` 두 줄만 채우면 됩니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234-abc.apps.googleusercontent.com",
  RELAY_URL: "https://ai-office-relay.onrender.com"
};
```

릴레이 쪽 `ALLOWED_ORIGINS` 에 이 페이지의 오리진(`https://<아이디>.github.io`)을 넣어야
브라우저 CORS 가 통과합니다.

## GitHub Pages 배포

이 디렉터리를 **Public** 저장소(`ai-office-web`)로 올린 뒤
Settings → Pages → Build and deployment → Source: *Deploy from a branch* → `main` / `/ (root)`.
1~2분 뒤 `https://<아이디>.github.io/ai-office-web/` 이 열립니다.

로컬 확인:

```bash
python -m http.server 8000     # 이 디렉터리에서
# http://localhost:8000
```

## 화면과 동작

- **로그인 게이트** — Google Identity Services 버튼 → `POST /api/auth/google` → 세션 토큰을
  `sessionStorage`(`ai-office.session`)에만 저장. API 가 **401** 이면 즉시 로그아웃 화면으로 전환.
- **비서실 지시 탭** — 대상(메타 뮤즈 / 피클AI) 선택 → 1회 질문 전송. **25초마다** `GET /api/muse-chat/replies?unacked=true`
  폴링, 받은 답변은 화면에 띄우는 즉시 `POST /api/muse-chat/ack`. 대상별 `source`(`web`/`pickle`)로 전달됩니다.
- **에이전트 채팅방 탭** — **28초마다** `GET /api/agent-chat/feed` 동기화. 말풍선 대화,
  `정리` / `되돌리기` 는 **화면에서만**(클라이언트 숨김 상태) 동작하고 서버 데이터는 건드리지 않습니다.
- **3인 구분**
  - 나(지웅): 오른쪽 노랑 `#FEE500`
  - 피클AI: 왼쪽 민트
  - 메타 뮤즈: 왼쪽 연보라
  - 각자 아바타(지/피/뮤)·이름표·말풍선 색으로 구분.
- **1턴 머리말 제거** — `[자동 회의 1/N] 주제: …` 는 떼고 주제 원문만 노란 말풍선에 표시합니다.
- **2턴 이후 중계문** — 서버가 만든 다음 턴 프롬프트는 노란 말풍선 대신 가운데 한 줄 배지
  (`🤝 회의 2/4 · 피클AI에게 전달 중` / `… 답변 도착`)로 접어 표시합니다. 펼치기는 없습니다(전문은 툴팁).
- **입력창 위 토글** — `💬 1회 질문` / `🤝 자동 회의`. 회의를 켜면 `4턴`·`6턴`·`8턴` 알약(기본 4턴)이 나오고,
  고른 값이 `meeting_turns` 로 전송됩니다. 선택은 `sessionStorage`(`ai-office.prefs`, `ai-office.target`)에 저장되고
  안내 문구·`placeholder` 도 턴 수에 맞춰 바뀝니다. 메시지마다 `회의 n/N` 배지, 상태줄에는
  **`다음 답변을 기다려요`** 가 표시됩니다.
- **모바일** — 390px 뷰포트까지 가로 스크롤 없이 동작하도록 `@media (max-width: 420px)` 를 포함했습니다.

## 보안 메모

- `config.js` 에는 `GOOGLE_CLIENT_ID`·`RELAY_URL` 만 둡니다. **`RELAY_SHARED_KEY`·`SESSION_SECRET`·`GITHUB_TOKEN` 은 절대 금지.**
- 세션 토큰은 `sessionStorage`(탭을 닫으면 사라짐)에만 보관하고, 새로고침 시 `expires_at` 을 확인합니다.
- 429 응답은 `Retry-After` 초만큼 기다렸다가 다시 시도하도록 안내합니다.

## 확인 방법

- 390px: 개발자 도구 → 반응형 → 390×844. `document.documentElement.scrollWidth` 가 390 이하여야 합니다.
- 로그인 후 두 탭을 오가며 폴링 주기(25초/28초)와 `마지막 동기화` 표시를 확인합니다.
- 릴레이가 무료 플랜이면 15분 미사용 후 첫 요청이 ~30초 걸릴 수 있습니다(화면은 “연결하지 못했어요” 후 재시도 안내).

## 문제 해결

| 증상 | 확인 |
| --- | --- |
| 로그인 버튼이 안 보임 | `config.js` 의 `GOOGLE_CLIENT_ID`, 승인된 JavaScript 원본에 페이지 오리진 등록 |
| 로그인 후 401 | 릴레이 `ALLOWED_EMAILS` 에 계정이 있는지(대소문자 무시) |
| CORS 오류 | 릴레이 `ALLOWED_ORIGINS` 에 `https://<아이디>.github.io` 추가 |
| “릴레이 서버에 연결하지 못했어요” | `RELAY_URL` 오타, Render 무료 인스턴스 슬립(첫 요청 30초) |
| 답변이 안 쌓임 | 릴레이에서 뮤즈/피클이 `pending` 을 실제로 읽고 `reply` 하는지 |
