import { createRoot } from "react-dom/client";

import { captureLoginCallback } from "@/pages/login-callback";
import { App } from "@/app/App";
import { MOCK_MODE } from "@/shared/config";
import { initAnalytics } from "@/shared/lib";
import { GlobalStyles } from "@/shared/styles/GlobalStyles";

async function enableMocking(): Promise<void> {
  // 배포 빌드에는 목이 아예 없다. 이 비교는 빌드 시점에 상수로 접혀서
  // 아래 동적 import 가 죽은 코드가 되고, 목 번들이 딸려가지 않는다.
  if (process.env.NODE_ENV !== "development" || MOCK_MODE === "off") {
    return;
  }
  const { startWorker } = await import("@/mocks/browser");

  try {
    await startWorker();
  } catch (error) {
    // 목은 개발 편의일 뿐이라 실패해도 화면은 떠야 한다.
    // 여기서 던지면 아래 render 가 실행되지 않아 앱이 통째로 백지가 된다.
    console.error("[MSW] 목을 띄우지 못했습니다. 실서버 응답으로 계속합니다.", error);
  }
}

/**
 * 첫 화면에 필요한 코드를 다 받은 뒤(load) 브라우저가 한가할 때 실행한다.
 * 늦어도 load 뒤 2초 안에는 실행한다.
 */
const runWhenPageIdle = (task: () => void): void => {
  const schedule = (): void => {
    if ("requestIdleCallback" in window) {
      window.requestIdleCallback(task, { timeout: 2000 });
    } else {
      setTimeout(task, 0);
    }
  };

  if (document.readyState === "complete") {
    schedule();
  } else {
    window.addEventListener("load", schedule, { once: true });
  }
};

async function bootstrap(): Promise<void> {
  captureLoginCallback();
  // 수집 준비를 기다리느라 첫 화면이 늦으면 안 된다. 실패해도 앱은 떠야 한다.
  // SDK(gzip 약 98kB)를 바로 받으면 느린 회선에서 화면 코드(방 입장 미리보기 등)와 대역폭을 나눠 써서
  // 화면이 늦게 그려진다. 그 전에 난 이벤트는 track 이 쌓아 뒀다가 초기화 때 보낸다 (#926).
  runWhenPageIdle(() => {
    initAnalytics().catch((error) => console.error("[PostHog] 초기화에 실패했습니다.", error));
  });
  await enableMocking();

  createRoot(document.getElementById("root")!).render(
    <>
      <GlobalStyles />
      <App />
    </>,
  );
}

bootstrap();
