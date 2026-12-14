import { useEffect, useRef, useState } from "react";
import { useBlocker } from "react-router-dom";

/**
 * 업로드 중에 화면을 벗어나려 하면 붙잡는다 (#947).
 *
 * 갤러리를 벗어나면 진행 중인 전송이 끊긴다. 앱 안의 이동(내 방 목록, 방 설정 등)은 라우터에서
 * 막아 확인 모달을 띄우고, 탭 닫기·새로고침은 브라우저 기본 경고에 맡긴다 — 그 경고의 문구는
 * 브라우저가 정해서 바꿀 수 없다.
 *
 * 같은 화면 안에서 주소만 바뀌는 이동(뷰어 열고 닫기, 폴더 고르기)은 막지 않는다. 갤러리가
 * 그대로라 업로드도 끊기지 않는다.
 */
export interface UploadLeaveGuard {
  /** 확인 모달을 띄울지 */
  isAsking: boolean;
  /** 머문다. 이동을 무른다. */
  stay: () => void;
  /** 그래도 나간다. 붙잡았던 이동을 마저 한다. */
  leave: () => void;
  /**
   * 라우터를 거치지 않는 이동(랜딩처럼 SPA 밖으로 나가는 길)을 붙잡는다. 업로드 중이면 묻고,
   * 아니면 곧바로 `go` 를 부른다.
   */
  confirmLeave: (go: () => void) => void;
  /** 방이 사라져 내보내는 이동처럼, 묻지 않고 보내야 할 때 먼저 부른다. */
  allowLeave: () => void;
}

export const useUploadLeaveGuard = (active: boolean): UploadLeaveGuard => {
  const allowedRef = useRef(false);
  /** 라우터 밖으로 나가려다 붙잡힌 이동 */
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);

  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      active && !allowedRef.current && currentLocation.pathname !== nextLocation.pathname,
  );

  useEffect(() => {
    if (!active) return;

    const warn = (event: BeforeUnloadEvent): void => {
      // 확인 모달에서 이미 나가기를 골랐다. 브라우저가 한 번 더 묻지 않게 한다.
      if (allowedRef.current) return;
      event.preventDefault();
      // 옛 브라우저는 값이 있어야 경고를 띄운다.
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);

  /*
   * 묻는 사이에 업로드가 끝났다. 그대로 내보내면 실패 모달이 뜨자마자 사라져, 못 올린 사진이
   * 아무 안내 없이 묻힌다. 머물게 해서 결과를 보게 한다.
   */
  useEffect(() => {
    if (!active && blocker.state === "blocked") blocker.reset();
  }, [active, blocker]);

  // 라우터 밖 이동도 같다. 업로드가 끝나면 붙잡았던 이동을 버린다 — 다음 판에 되살아나면 안 된다.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (!active) setPendingLeave(null);
  }

  return {
    isAsking: blocker.state === "blocked" || pendingLeave !== null,
    stay: () => {
      setPendingLeave(null);
      if (blocker.state === "blocked") blocker.reset();
    },
    leave: () => {
      allowedRef.current = true;
      if (blocker.state === "blocked") blocker.proceed();
      if (pendingLeave !== null) {
        setPendingLeave(null);
        pendingLeave();
      }
    },
    confirmLeave: (go) => {
      if (!active) {
        go();
        return;
      }
      // 상태에 함수를 그대로 넘기면 갱신 함수로 읽힌다. 한 번 감싸 값으로 둔다.
      setPendingLeave(() => go);
    },
    allowLeave: () => {
      allowedRef.current = true;
    },
  };
};
