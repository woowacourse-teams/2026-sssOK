import { useEffect, useState } from "react";
import { Navigate, useLocation, useParams } from "react-router-dom";

import { useRoomQuery } from "@/entities/room";
import { useRoomSession, useStartDestination } from "@/entities/member-session";
import { removeRoomSession } from "@/entities/session";
import { NameEntryBottomSheet } from "@/features/join-room";
import { isApiError } from "@/shared/api";
import { ROUTES } from "@/shared/config";
import { type AnalyticsEntrySource, track } from "@/shared/lib";
import { ErrorState, ErrorStateButton, ErrorStateLink } from "@/shared/ui/error-state";
import { PageSpinner } from "@/shared/ui/spinner";
import { useJoinRoomMutation } from "../api";
import { Preview } from "./RoomEntryPreview.styles";

// 시트 뒤 미리보기는 갤러리 헤더·폴더 줄·정렬 줄을 그대로 그려서 그 코드를 모두 끌고 온다.
// 이 페이지는 첫 진입 번들(main.js)에 실리므로 미리보기만 따로 나눈다.
type RoomEntryPreviewModule = typeof import("./RoomEntryPreview");

let loadedPreview: RoomEntryPreviewModule | null = null;

const loadRoomEntryPreview = (): Promise<RoomEntryPreviewModule> =>
  import("./RoomEntryPreview").then((module) => {
    loadedPreview = module;
    return module;
  });

/**
 * 미리보기 코드를 미리 받기 시작한다. 이 페이지는 로그인 확인(refresh)이 끝나야 그려져서,
 * 페이지가 그려질 때 받기 시작하면 그만큼 늦다. 바깥 레이아웃이 처음 그려질 때 부른다.
 */
export const preloadRoomEntryPreview = (): void => {
  loadRoomEntryPreview().catch(() => {});
};

/**
 * 받은 미리보기 모듈. 받기 전에는 null 이다.
 *
 * React.lazy + Suspense 를 쓰지 않는 이유 — 코드가 이미 와 있어도 첫 렌더에서 한 번 대체 화면을 띄우고,
 * React 19 는 대체 화면을 실제 내용으로 바꾸는 시점을 최대 300ms 묶는다. 시트 뒤 배경이 그만큼 늦게 찬다.
 * 꾸밈용 화면이라 받지 못하면 빈 배경으로 둔다.
 */
const useRoomEntryPreview = (): RoomEntryPreviewModule | null => {
  const [preview, setPreview] = useState<RoomEntryPreviewModule | null>(() => loadedPreview);

  useEffect(() => {
    if (preview) return;
    let active = true;
    loadRoomEntryPreview()
      .then((module) => {
        if (active) setPreview(module);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [preview]);

  return preview;
};

const ERROR_MESSAGE: Record<string, string> = {
  INVALID_ROOM_CODE: "방 코드 형식이 올바르지 않아요.",
  ROOM_NOT_FOUND: "존재하지 않는 방이에요.",
};

const HomeLink = ({ primary = false }: { primary?: boolean }) => {
  const start = useStartDestination();
  return (
    <ErrorStateLink $primary={primary} to={start.to} reloadDocument={start.kind === "landing"}>
      {start.kind === "rooms" ? "내 방 목록으로 돌아가기" : "홈으로 돌아가기"}
    </ErrorStateLink>
  );
};

/**
 * 방에 들어온 경로. 코드를 직접 입력하는 화면은 이 페이지로 보낼 때
 * `navigate(ROUTES.roomEntry(code), { state: { entrySrc: "code" } })` 로 알려준다.
 * 그 밖에는 모두 공유 링크(또는 QR)로 온 것으로 본다.
 */
const entrySourceOf = (state: unknown): AnalyticsEntrySource =>
  (state as { entrySrc?: unknown } | null)?.entrySrc === "code" ? "code" : "link";

export const RoomEntryPage = () => {
  const { code = "" } = useParams<{ code: string }>();
  const entrySrc = entrySourceOf(useLocation().state);
  const preview = useRoomEntryPreview();
  const {
    session,
    isPending: isSessionPending,
    isError: isSessionError,
    isFetching: isSessionFetching,
    refetch: refetchSession,
  } = useRoomSession(code);
  const {
    data: room,
    isPending,
    error,
    isFetching: isRoomFetching,
    refetch: refetchRoom,
  } = useRoomQuery({
    code,
    token: session?.accessToken,
    userId: session?.userId,
    enabled: !isSessionPending && !isSessionError,
  });

  // 방금 인증을 마친 방. 코드가 바뀌면 그 방 기준으로 다시 판단해야 해서 방 코드로 들고 있는다.
  const [authedCode, setAuthedCode] = useState<string | null>(null);
  const auth = useJoinRoomMutation(code, () => {
    setAuthedCode(code);
    track("Room Joined", { room_code: code, entry_src: entrySrc });
  });

  // 회원 토큰만 있어서는 참여한 것이 아니다. 서버의 참여 여부도 확인한다.
  const hasSession =
    authedCode === code ||
    (session !== null && ("memberStatus" in session ? room?.joined === true : true));

  const roomUnavailable = room !== undefined && room.status !== "ACTIVE";

  // 들어갈 수 없는 방이면 들고 있던 세션도 쓸 데가 없다
  useEffect(() => {
    if (roomUnavailable) {
      removeRoomSession(code);
    }
  }, [roomUnavailable, code]);

  // 이름 화면이 떴다는 건 이 방에 처음 들어오는 사람이라는 뜻이다. 입장 퍼널의 첫 단계로 센다.
  const isAskingName = room?.status === "ACTIVE" && !auth.isError && !hasSession;

  useEffect(() => {
    if (isAskingName) {
      track("Room Join Started", { room_code: code, entry_src: entrySrc });
    }
  }, [isAskingName, code, entrySrc]);

  const joinFailureReason = error
    ? isApiError(error)
      ? error.code
      : "UNKNOWN"
    : roomUnavailable
      ? room.status
      : auth.isError
        ? "JOIN_FAILED"
        : null;

  useEffect(() => {
    if (joinFailureReason !== null) {
      track("Room Join Failed", { room_code: code, reason: joinFailureReason });
    }
  }, [joinFailureReason, code]);

  if (isSessionPending) return <PageSpinner label="로그인 정보를 불러오는 중이에요." />;
  if (isSessionError)
    return (
      <ErrorState
        title="로그인 정보를 확인하지 못했어요."
        description="잠시 후 다시 시도해 주세요."
      >
        <ErrorStateButton
          onClick={() => void refetchSession()}
          disabled={isSessionFetching}
          aria-busy={isSessionFetching}
        >
          다시 시도
        </ErrorStateButton>
        <HomeLink />
      </ErrorState>
    );

  if (isPending) {
    return <PageSpinner label="방 정보를 불러오는 중이에요." />;
  }

  if (error) {
    const message = isApiError(error)
      ? (ERROR_MESSAGE[error.code] ?? error.message)
      : "방 정보를 불러오지 못했어요.";

    const invalidLink =
      isApiError(error) && ["INVALID_ROOM_CODE", "ROOM_NOT_FOUND"].includes(error.code);
    const title =
      isApiError(error) && error.code === "ROOM_NOT_FOUND"
        ? "방을 찾을 수 없어요"
        : invalidLink
          ? "초대 링크를 확인해 주세요"
          : "방 정보를 불러오지 못했어요";

    return (
      <ErrorState title={title} description={message}>
        {!invalidLink && (
          <ErrorStateButton
            onClick={() => void refetchRoom()}
            disabled={isRoomFetching}
            aria-busy={isRoomFetching}
          >
            다시 시도
          </ErrorStateButton>
        )}
        <HomeLink primary={invalidLink} />
      </ErrorState>
    );
  }

  if (room.status !== "ACTIVE") {
    return <Navigate to={ROUTES.closedRoom} replace />;
  }

  if (auth.isError) {
    return (
      <ErrorState
        title="방에 입장하지 못했어요"
        description={"잠시 후 다시 시도하거나\n초대 링크를 다시 열어 주세요."}
      >
        <ErrorStateButton onClick={() => auth.reset()}>다시 시도</ErrorStateButton>
        <HomeLink />
      </ErrorState>
    );
  }

  // 이 방 세션이 이미 있으면 이름을 다시 묻지 않는다
  if (hasSession) {
    return <Navigate to={ROUTES.gallery(code)} replace />;
  }

  // 시트 뒤에 들어갈 갤러리를 깔아, 이름만 정하면 이 화면으로 들어간다는 걸 보여 준다.
  return (
    <>
      {/* 코드를 받는 동안에는 같은 자리에 빈 배경만 깔아 시트 위치가 흔들리지 않게 한다 */}
      {preview ? <preview.RoomEntryPreview room={room} /> : <Preview inert aria-hidden />}
      <NameEntryBottomSheet
        onSubmit={(nickname) => auth.mutate({ nickname, roomId: room.roomId })}
        isPending={auth.isPending}
      />
    </>
  );
};
