import type { CaptureResult } from "posthog-js";
import type { BeforeSendFn, PostHog } from "posthog-js";

import { APP_VERSION, INTERNAL_MEMBER_IDS, POSTHOG_HOST, POSTHOG_KEY } from "@/shared/config";
import type { AnalyticsEventName, AnalyticsEvents, AnalyticsRoomContext } from "./analyticsEvents";
import { isAppWebView } from "./isAppWebView";

const INTERNAL_PARAM = "internal";
const INTERNAL_PROPERTY = "is_internal";
const APP_VERSION_PROPERTY = "app_version";
const PLATFORM_PROPERTY = "platform";

/** SDK 를 받는 동안 쌓아둘 이벤트 상한. 초기화가 끝내 실패해도 메모리가 새지 않게 한다. */
const MAX_PENDING_EVENTS = 100;

type Properties = Record<string, unknown>;

let client: PostHog | null = null;
let pendingEvents: [AnalyticsEventName, Properties][] = [];
let roomContext: AnalyticsRoomContext | null = null;
/** SDK 를 받기 전에 팀원 계정 로그인을 확인했다. 초기화가 끝나면 표시를 켠다. */
let isInternalMemberPending = false;

/**
 * 지금 보고 있는 방. 방 안에서 보내는 이벤트마다 `room_code`·`role` 을 붙인다.
 *
 * PostHog `register` 로 두지 않는 이유 — 그건 기기에 저장돼 탭끼리 공유된다.
 * 두 탭에서 서로 다른 방을 열면 한쪽 이벤트에 다른 방 코드가 붙는다.
 */
export const setAnalyticsRoom = (context: AnalyticsRoomContext | null): void => {
  roomContext = context;
};

/** 지금 방. 끝나는 데 오래 걸리는 작업은 시작할 때 이 값을 잡아 뒀다가 `track` 에 넘긴다. */
export const getAnalyticsRoom = (): AnalyticsRoomContext | null => roomContext;

const send = (event: AnalyticsEventName, merged: Properties, beacon: boolean): boolean => {
  if (client) {
    // 페이지가 닫히는 중이면 평소 요청은 끊긴다. 비콘은 페이지가 사라진 뒤에도 브라우저가 보낸다.
    if (beacon) client.capture(event, merged, { transport: "sendBeacon", send_instantly: true });
    else client.capture(event, merged);
    return true;
  }
  if (pendingEvents.length < MAX_PENDING_EVENTS) {
    pendingEvents.push([event, merged]);
  }
  return false;
};

/**
 * 이벤트를 보낸다. 배포 빌드가 아니면 아무 일도 하지 않는다.
 * SDK 는 늦게 받으므로, 그 전에 난 이벤트는 모아 뒀다가 초기화가 끝나면 보낸다.
 *
 * `room` 을 넘기면 지금 방 대신 그 방으로 남긴다. 업로드처럼 시작한 뒤 갤러리를 떠나도
 * 끝까지 도는 작업이 쓴다 — 끝나는 시점에는 방 정보가 이미 지워져 있을 수 있다.
 */
export const track = <E extends AnalyticsEventName>(
  event: E,
  properties: AnalyticsEvents[E],
  room: AnalyticsRoomContext | null = roomContext,
): void => {
  if (process.env.NODE_ENV !== "production") {
    return;
  }

  send(event, { ...room, ...properties }, false);
};

/**
 * `track` 과 같지만 SDK 에 넘겼는지를 돌려준다 (#947). 아직 SDK 를 받기 전이라 쌓아 두기만
 * 했다면 거짓이다 — 페이지가 닫히면 그 이벤트는 함께 사라지므로, 부르는 쪽이 나중에 다시
 * 남길 수 있게 알려 준다.
 *
 * `beacon` 은 페이지가 닫히는 순간(`pagehide`)에 남길 때 쓴다.
 */
export const trackConfirmed = <E extends AnalyticsEventName>(
  event: E,
  properties: AnalyticsEvents[E],
  room: AnalyticsRoomContext | null,
  { beacon = false }: { beacon?: boolean } = {},
): boolean => {
  if (process.env.NODE_ENV !== "production") {
    return false;
  }

  return send(event, { ...room, ...properties }, beacon);
};

/**
 * `?internal=1` 이면 팀원 기기로 표시하고, `?internal=0` 이면 표시를 푼다.
 * 그 밖에는 기존 표시를 건드리지 않는다는 뜻으로 null 을 돌려준다.
 */
export const parseInternalParam = (search: string): boolean | null => {
  const value = new URLSearchParams(search).get(INTERNAL_PARAM);

  if (value === "1") return true;
  if (value === "0") return false;
  return null;
};

/** 표시용 쿼리가 공유 링크에 딸려가지 않도록 주소창에서 지운다. */
const removeInternalParam = (): void => {
  const url = new URL(window.location.href);
  url.searchParams.delete(INTERNAL_PARAM);
  window.history.replaceState(window.history.state, "", url);
};

/**
 * 팀원 기기 표시. register 한 속성은 PostHog 가 기기에 저장해 두고 이후 모든 이벤트에 붙인다.
 * PostHog 의 내부 인원 필터에서 `is_internal` 이 true 인 이벤트를 빼면 지표에서 제외된다.
 */
const applyInternalFlag = (posthog: PostHog): void => {
  const internal = parseInternalParam(window.location.search);
  if (internal === null) return;

  if (internal) {
    posthog.register({ [INTERNAL_PROPERTY]: true });
  } else {
    posthog.unregister(INTERNAL_PROPERTY);
  }
  removeInternalParam();
};

/**
 * 팀원 계정으로 로그인하면 이 기기를 팀원 기기로 표시한다. 앱 웹뷰처럼 `?internal=1` 을 쓸 수 없는
 * 곳을 위한 길이다. 팀원이 아니면 아무것도 바꾸지 않는다 — 주소로 켜 둔 표시를 지우지 않기 위해서다.
 * SDK 를 받기 전에 불리면 기억해 뒀다가 초기화할 때 켠다.
 */
export const markInternalMember = (
  userId: number,
  internalMemberIds: readonly number[] = INTERNAL_MEMBER_IDS,
): void => {
  if (!internalMemberIds.includes(userId)) return;
  if (client) {
    client.register({ [INTERNAL_PROPERTY]: true });
    return;
  }
  isInternalMemberPending = true;
};

/**
 * 자동 수집 이벤트($pageview 등)까지 모든 이벤트에 이 번들의 버전과 실행 환경을 붙인다.
 *
 * - `app_version`: `register` 로 두지 않는 이유 — 기기에 저장돼 탭끼리 공유된다. 배포 전에 열어 둔
 *   탭은 옛 번들을 돌리는데, 새로 연 탭이 버전을 덮어쓰면 옛 번들의 이벤트에 새 버전이 붙는다.
 * - `platform`: 쏙 앱 웹뷰면 `app`, 그 밖(브라우저·홈 화면에 추가한 웹)은 `web`. 브라우저 정보로는
 *   홈 화면 웹과 앱이 구분되지 않아서, 앱이 심는 브릿지로 가른다.
 */
export const attachCommonProperties: BeforeSendFn = (event): CaptureResult | null => {
  if (event) {
    event.properties[APP_VERSION_PROPERTY] = APP_VERSION;
    event.properties[PLATFORM_PROPERTY] = isAppWebView() ? "app" : "web";
  }
  return event;
};

export const initAnalytics = async (): Promise<void> => {
  // 배포 빌드에서만 수집한다. 이 비교는 빌드 시점에 상수로 접혀서
  // 아래 동적 import 가 죽은 코드가 되고, 개발 번들에는 SDK 가 딸려가지 않는다.
  if (process.env.NODE_ENV !== "production") {
    return;
  }
  // SDK 가 300KB 가까이 돼서 첫 번들에 넣으면 우리가 재려는 LCP 부터 늦어진다. 따로 받는다.
  const { default: posthog } = await import("posthog-js");

  posthog.init(POSTHOG_KEY, {
    api_host: POSTHOG_HOST,
    // SPA 라우팅의 페이지 이동(history 변경)도 $pageview 로 잡는 기본값 묶음
    defaults: "2026-08-30",
    capture_exceptions: {
      capture_unhandled_errors: true,
      capture_unhandled_rejections: true,
      capture_console_errors: false,
    },
    session_recording: {
      // 게스트가 올린 사진·영상이 녹화에 남지 않도록 자리만 남기고 가린다
      blockSelector: "img, video",
    },
    before_send: attachCommonProperties,
  });
  applyInternalFlag(posthog);
  if (isInternalMemberPending) {
    posthog.register({ [INTERNAL_PROPERTY]: true });
    isInternalMemberPending = false;
  }

  client = posthog;
  pendingEvents.forEach(([event, properties]) => posthog.capture(event, properties));
  pendingEvents = [];
};

type ExceptionLevel = "info" | "fatal" | "error" | "warning";

interface CaptureExceptionOptions {
  level: ExceptionLevel;
  operation: string;
  method?: string;
  route?: string;
  status?: number;
  code?: string;
}

export const captureException = (
  error: unknown,
  { level, operation, method, route, status, code }: CaptureExceptionOptions,
): void => {
  if (!client) return;

  client.captureException(error, {
    $exception_level: level,
    operation,
    api_method: method,
    api_route: route,
    api_status: status,
    api_error_code: code,
    environment: process.env.NODE_ENV,
  });
};
