import { useEffect, useRef } from "react";

import { openInviteApp } from "../lib/browserEntry";

const ATTEMPT_KEY = "sssok:last-invite-app-attempt";

/** 같은 앱 주소는 탭 하나에서 한 번만 자동으로 연다. 돌아온 뒤 새로고침해도 다시 튕기지 않게 한다. */
export const useOpenAppOnce = (appUrl: string, enabled: boolean): void => {
  const attempted = useRef("");
  useEffect(() => {
    if (!enabled || attempted.current === appUrl) return;
    attempted.current = appUrl;
    try {
      if (sessionStorage.getItem(ATTEMPT_KEY) === appUrl) return;
      sessionStorage.setItem(ATTEMPT_KEY, appUrl);
    } catch {
      return;
    }
    openInviteApp(appUrl);
  }, [appUrl, enabled]);
};
