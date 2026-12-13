import { LuX } from "react-icons/lu";

import { FloatingBar } from "@/shared/ui/floating-bar";
import { DismissButton, Message, RetryButton } from "./UnfinishedUploadNotice.styles";
import { Dock } from "./UploadProgressBar.styles";

export interface UnfinishedUploadNoticeProps {
  /** 끝내지 못한 장수 */
  count: number;
  /** 기기에 맡겨 둔 원본으로 사진을 다시 고르지 않고 이어 올릴 수 있는지 */
  resumable: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}

/**
 * 장수와 이유를 한 줄에 담는다. "못 올렸어요" 는 파일이 깨진 것처럼 읽히지만, 이 안내가 뜨는
 * 경우는 하나뿐이다 — 올리는 도중에 화면을 나갔거나 탭·앱이 닫혀 전송이 끊겼다. "멈췄어요" 가
 * 그 이유를 대신 말한다. 파일이 깨졌거나 서버가 거절한 것은 그 자리에서 실패 모달이 알린다.
 */
export const unfinishedUploadMessageOf = (count: number): string => `${count}장 업로드가 멈췄어요`;

/**
 * 끝내지 못한 업로드를 알리는 바 (#947). 진행 바가 있던 자리에 뜬다.
 *
 * 이어 올리기 시간 안이면 기기에 맡겨 둔 원본으로 남은 사진만 이어 올린다 ("이어 올리기").
 * 시간이 지났거나 원본을 맡기지 못했으면 사진을 직접 다시 골라야 한다 ("다시 고르기") — 같은
 * 이름을 쓰면 누르기 전에는 사진을 다시 골라야 하는지 알 수 없다.
 */
export const UnfinishedUploadNotice = ({
  count,
  resumable,
  onRetry,
  onDismiss,
}: UnfinishedUploadNoticeProps) => (
  <Dock role="status">
    <FloatingBar>
      <Message>{unfinishedUploadMessageOf(count)}</Message>
      <RetryButton type="button" onClick={onRetry}>
        {resumable ? "이어 올리기" : "다시 고르기"}
      </RetryButton>
      <DismissButton type="button" aria-label="안내 닫기" onClick={onDismiss}>
        <LuX aria-hidden="true" focusable="false" strokeWidth={1.8} />
      </DismissButton>
    </FloatingBar>
  </Dock>
);
