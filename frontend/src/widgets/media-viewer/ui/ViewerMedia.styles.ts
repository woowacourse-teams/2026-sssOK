import { keyframes } from "@emotion/react";
import styled from "@emotion/styled";

import { colors, radius, spacing, typography } from "@/shared/styles/tokens";

export const ViewerPhoto = styled.img<{ $visible: boolean }>`
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  object-position: center;
  visibility: ${({ $visible }) => ($visible ? "visible" : "hidden")};
  user-select: none;
`;

export const ViewerVideoPlayer = styled.video`
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  object-position: center;
`;

const spin = keyframes`
  to {
    transform: rotate(360deg);
  }
`;

export const ViewerPreparing = styled.div`
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: ${spacing[12]};
  color: ${colors.textInverse};

  ${typography.label3}
`;

export const ViewerPreparingSpinner = styled.span`
  width: 32px;
  height: 32px;
  border: 3px solid ${colors.primarySubtle};
  border-top-color: ${colors.primary};
  border-radius: ${radius.full};
  animation: ${spin} 0.8s linear infinite;
`;
