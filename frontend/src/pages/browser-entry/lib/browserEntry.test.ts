import { buildInviteAppUrl } from "./browserEntry";

const invite = new URL("https://www.ssssok.com/join/ABCDEF23?linkCode=483920");

it("Android는 쏙 패키지를 지정하고 실패 시 같은 초대로 돌아온다", () => {
  const url = buildInviteAppUrl(invite, "Android");
  expect(url).toContain(
    "intent://www.ssssok.com/join/ABCDEF23?linkCode=483920#Intent;scheme=https;package=com.ssssok.app;",
  );
  expect(url).toContain(encodeURIComponent(invite.href));
});

it("Android는 따로 받은 폴백 주소로 돌아오고 앱에는 초대 주소를 넘긴다", () => {
  const fallback = new URL("https://www.ssssok.com/rooms/ABCDEF23/media/42");
  const url = buildInviteAppUrl(invite, "Android", fallback);
  expect(url).toContain("intent://www.ssssok.com/join/ABCDEF23?linkCode=483920#Intent;");
  expect(url).toContain(`S.browser_fallback_url=${encodeURIComponent(fallback.href)};`);
});

it("iOS 앱에 초대 도메인과 입장 정보를 전달한다", () => {
  expect(buildInviteAppUrl(invite, "iPhone")).toBe(
    "sssok://www.ssssok.com/join/ABCDEF23?linkCode=483920",
  );
});
