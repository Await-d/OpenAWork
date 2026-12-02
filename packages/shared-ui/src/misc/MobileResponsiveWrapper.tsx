import { createContext, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';

export const MobileLayoutContext = createContext<{ isMobile: boolean }>({ isMobile: false });

export function useMobileLayout(): { isMobile: boolean } {
  return useContext(MobileLayoutContext);
}

export interface MobileResponsiveWrapperProps {
  children: ReactNode;
  breakpoint?: number;
}

export function MobileResponsiveWrapper({
  children,
  // 768 与 `apps/web/src/styles/breakpoints.ts` 的 `BREAKPOINTS.mobileMax`（767）
  // 是同一条边界：这里用**严格小于**（`< 768` ≡ `≤ 767`）。
  // **shared-ui 不得反向依赖 apps/web**（包依赖方向单向），所以只能写字面量；
  // 改边界时必须两处同步。
  breakpoint = 768,
}: MobileResponsiveWrapperProps) {
  const [isMobile, setIsMobile] = useState(
    typeof window !== 'undefined' ? window.innerWidth < breakpoint : false,
  );

  useEffect(() => {
    function handleResize() {
      setIsMobile(window.innerWidth < breakpoint);
    }
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [breakpoint]);

  return (
    <MobileLayoutContext.Provider value={{ isMobile }}>{children}</MobileLayoutContext.Provider>
  );
}
