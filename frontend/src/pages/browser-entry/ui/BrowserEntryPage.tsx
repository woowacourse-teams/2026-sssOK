import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";

import { ROUTES } from "@/shared/config";
import { isAppWebView } from "@/shared/lib/isAppWebView";
import {
  buildInviteAppUrl,
  inviteUrlOf,
  isMobileBrowser,
  isRoomCode,
  openInviteApp,
  rememberWebChoice,
} from "../lib/browserEntry";
import { BrowserEntryView } from "./BrowserEntryView";
import { useOpenAppOnce } from "./useOpenAppOnce";

export const BrowserEntryPage = () => {
  const { code = "" } = useParams<{ code: string }>();
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  const entry = ROUTES.roomEntry(encodeURIComponent(code)) + search + hash;
  const mobile = isMobileBrowser(navigator.userAgent, navigator.maxTouchPoints);
  const tryApp = mobile && !isAppWebView() && isRoomCode(code);
  const appUrl = buildInviteAppUrl(inviteUrlOf(code, search, hash), navigator.userAgent);
  useOpenAppOnce(appUrl, tryApp);

  if (!tryApp) return <Navigate to={entry} replace />;

  return (
    <BrowserEntryView
      onOpenApp={() => openInviteApp(appUrl)}
      onContinueWeb={() => {
        rememberWebChoice(code);
        navigate(entry, { replace: true });
      }}
    />
  );
};
