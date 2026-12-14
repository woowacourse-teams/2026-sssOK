import styled from "@emotion/styled";

import { colors, radius, spacing } from "@/shared/styles/tokens";

/*
 * AI 정리 결과 알림(`OrganizeStatusBar` 의 "확인하기")과 같은 모양이다. 같은 자리에 번갈아 뜨는
 * 바라, 버튼과 글자 크기가 다르면 바 높이까지 달라 보인다. 버튼을 진행 바의 알약과 같은 40px 로
 * 둬서 바 높이가 진행 바와 같게 유지된다.
 *
 * 다른 슬라이스를 가져다 쓸 수 없어 값을 옮겨 왔다. 한쪽을 고치면 다른 쪽도 같이 고친다.
 */

const NARROW = "@media (max-width: 389px)";
const NARROWER = "@media (max-width: 374px)";
const SMALLEST = "@media (max-width: 359px)";

/**
 * 한 줄 문구라 결과 알림(14px)보다 한 단계 키운다. 모바일에서 13·12px 로 줄이면 너무 작게 읽힌다.
 * 360px 아래 폰(320px)에서는 15px 가 두 자리 장수부터 넘친다. 그때만 13px 로 줄이고 닫기 칸도 좁힌다.
 */
export const Message = styled.p`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: ${colors.textStrong};
  font-size: 15px;
  font-weight: 700;
  line-height: 20px;
  letter-spacing: -0.15px;
  text-overflow: ellipsis;
  white-space: nowrap;

  ${SMALLEST} {
    font-size: 13px;
    letter-spacing: -0.13px;
  }
`;

export const RetryButton = styled.button`
  flex-shrink: 0;
  height: 40px;
  padding: 0 ${spacing[16]};
  border-radius: ${radius.full};
  background: ${colors.primary};
  color: ${colors.textInverse};
  font-size: 14px;
  font-weight: 700;
  line-height: 16px;
  white-space: nowrap;

  &:active {
    background: ${colors.primaryPressed};
  }

  ${NARROW} {
    padding: 0 ${spacing[12]};
  }

  ${NARROWER} {
    padding: 0 10px;
  }

  ${SMALLEST} {
    padding: 0 ${spacing[8]};
  }
`;

export const DismissButton = styled.button`
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 32px;
  min-height: 40px;
  color: ${colors.textSecondary};

  ${SMALLEST} {
    width: 24px;
  }

  svg {
    display: block;
    width: 18px;
    height: 18px;
  }
`;
