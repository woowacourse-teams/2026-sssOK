import { LuX } from "react-icons/lu";

import { FloatingBar } from "@/shared/ui/floating-bar";
import { DismissButton, Message, RetryButton } from "./UnfinishedUploadNotice.styles";
import { Dock } from "./UploadProgressBar.styles";

export interface UnfinishedUploadNoticeProps {
  /** 끝내지 못한 장수 */
  count: number;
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
 * 화면을 벗어나면 골랐던 파일을 다시 손에 쥘 수 없다. 그래서 다시 올리기는 사진 선택기를
 * 다시 여는 것이다 — 이미 올라간 사진을 또 고르더라도 갤러리에 두 장이 생길 뿐 잃는 건 없다.
 */
export const UnfinishedUploadNotice = ({
  count,
  onRetry,
  onDismiss,
}: UnfinishedUploadNoticeProps) => (
  <Dock role="status">
    <FloatingBar>
      <Message>{unfinishedUploadMessageOf(count)}</Message>
      <RetryButton type="button" onClick={onRetry}>
        다시 올리기
      </RetryButton>
      <DismissButton type="button" aria-label="안내 닫기" onClick={onDismiss}>
        <LuX aria-hidden="true" focusable="false" strokeWidth={1.8} />
      </DismissButton>
    </FloatingBar>
  </Dock>
);
