/**
 * AI 비서실 대시보드 설정
 *
 * ⚠️ 이 파일은 공개 저장소·GitHub Pages 에 그대로 올라갑니다.
 *    여기에는 절대 비밀값을 넣지 마세요.
 *    넣어도 되는 값: GOOGLE_CLIENT_ID(공개 OAuth 클라이언트 ID), RELAY_URL(릴레이 주소)
 *    넣으면 안 되는 값: RELAY_SHARED_KEY, SESSION_SECRET, GITHUB_TOKEN
 */
window.AI_OFFICE_CONFIG = {
  // Google Cloud Console → API 및 서비스 → 사용자 인증 정보 → OAuth 2.0 클라이언트 ID(웹 애플리케이션)
  GOOGLE_CLIENT_ID: "303810145180-r8ngo6og03o8hg3s8ifmvlqincue8crt.apps.googleusercontent.com",

  // Render 에 배포한 릴레이 주소(끝에 / 없이). 예: "https://ai-office-relay.onrender.com"
  RELAY_URL: "https://ai-office-relay-x36w.onrender.com"
};
