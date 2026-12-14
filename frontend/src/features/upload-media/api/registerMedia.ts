import { RegisterMediaResponseSchema } from "./types";
import { apiClient } from "@/shared/api";
import type { RegisterMediaRequest, RegisterMediaResponse } from "./types";

/**
 * 완료 등록. PUT 이 끝난 미디어를 방 목록에 노출시킨다.
 *
 * 미디어 단위 실패는 응답의 `failed` 로 갈라져 온다. 이미 등록된 미디어를 다시 보내면 서버는
 * 새로 만들지 않고 `registered` 에 담아 돌려준다. `failed` 의 `UPLOAD_ALREADY_COMPLETED` 는
 * 예전 서버의 답이라 지금은 오지 않지만, 오면 부르는 쪽이 성공으로 합친다.
 *
 * `keepalive` 를 켜면 페이지가 닫혀도 요청이 끝까지 나간다 (#946).
 */
export const registerMedia = (
  roomId: number,
  request: RegisterMediaRequest,
  token: string,
  { keepalive = false }: { keepalive?: boolean } = {},
): Promise<RegisterMediaResponse> => {
  return apiClient<RegisterMediaResponse>(`/rooms/${roomId}/media`, {
    schema: RegisterMediaResponseSchema,
    method: "POST",
    token,
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
    keepalive,
    errorTracking: {
      level: "error",
      operation: "upload.register_media",
      route: "/rooms/:roomId/media",
    },
  });
};
