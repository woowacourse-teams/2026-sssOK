import { useState } from "react";
import { Outlet, useLocation, useParams } from "react-router-dom";

import { isAppWebView } from "@/shared/lib/isAppWebView";
import {
  buildInviteAppUrl,
  hasChosenWeb,
  inviteUrlOf,
  isMobileBrowser,
  isRoomCode,
  openInviteApp,
  rememberWebChoice,
} from "../lib/browserEntry";
import { BrowserEntryView } from "./BrowserEntryView";
import { useOpenAppOnce } from "./useOpenAppOnce";

/**
 * 주소창에서 복사한 `/rooms/...` 링크로 모바일 브라우저에 처음 들어왔을 때만 앱 열기를 안내한다.
 * 사이트 안에서 옮겨 다니거나(`key` 가 "default" 가 아님) 이 방을 웹으로 보겠다고 고른 뒤에는 그대로 보여 준다.
 */
export const RoomLinkEntryGate = () => {
  const { code = "" } = useParams<{ code: string }>();
  const { key, search, hash } = useLocation();
  const [guiding, setGuiding] = useState(
    () =>
      key === "default" &&
      isMobileBrowser(navigator.userAgent, navigator.maxTouchPoints) &&
      !isAppWebView() &&
      isRoomCode(code) &&
      !hasChosenWeb(code),
  );
  const appUrl = buildInviteAppUrl(inviteUrlOf(code, search, hash), navigator.userAgent);
  useOpenAppOnce(appUrl, guiding);

  if (!guiding) return <Outlet />;

  return (
    <BrowserEntryView
      onOpenApp={() => openInviteApp(appUrl)}
      onContinueWeb={() => {
        rememberWebChoice(code);
        setGuiding(false);
      }}
    />
  );
};
