import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useTeamChatDock, type TeamChatDockOptions } from './use-team-chat-dock.js';

const OPTIONS: TeamChatDockOptions = {
  storagePrefix: 'teamV2.testDock',
  dockMinWidth: 1000,
  defaultWidth: 400,
  minWidth: 340,
  maxWidth: 560,
  minMainWidth: 600,
  overlayGap: 12,
};

let probeWidth = 0;

const originalClientWidthDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'clientWidth',
);

function stubProbeWidth(width: number): void {
  probeWidth = width;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains('chat-dock-probe') ? probeWidth : 0;
    },
  });
}

function DockProbe() {
  const dock = useTeamChatDock<HTMLDivElement>(OPTIONS);
  return (
    <div>
      <div data-testid="dock-container" className="chat-dock-probe" ref={dock.containerRef} />
      <div
        data-testid="dock-state"
        data-docked={String(dock.docked)}
        data-visible={String(dock.visible)}
        data-width={String(dock.effectiveWidth)}
        data-limit={String(dock.widthLimit)}
      />
      <button type="button" onClick={dock.toggle}>
        toggle
      </button>
      {dock.visible ? (
        <div
          role="separator"
          aria-label="resize"
          aria-valuenow={dock.effectiveWidth}
          onPointerDown={dock.handleResizerPointerDown}
          onDoubleClick={dock.handleResizerDoubleClick}
          onKeyDown={dock.handleResizerKeyDown}
        />
      ) : null}
    </div>
  );
}

function state(): { docked: boolean; visible: boolean; width: number; limit: number } {
  const node = screen.getByTestId('dock-state');
  return {
    docked: node.getAttribute('data-docked') === 'true',
    visible: node.getAttribute('data-visible') === 'true',
    width: Number(node.getAttribute('data-width')),
    limit: Number(node.getAttribute('data-limit')),
  };
}

beforeEach(() => {
  probeWidth = 0;
  window.localStorage.removeItem('teamV2.testDock.chatWidth');
  window.localStorage.removeItem('teamV2.testDock.chatOpen');
  stubProbeWidth(0);
});

afterEach(() => {
  cleanup();
  if (originalClientWidthDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidthDescriptor);
  } else {
    delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
});

describe('useTeamChatDock', () => {
  it('宽度足够时默认停靠展开，收起状态持久化', () => {
    stubProbeWidth(1200);
    const first = render(<DockProbe />);
    expect(state()).toMatchObject({ docked: true, visible: true, width: 400 });

    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(state().visible).toBe(false);
    expect(window.localStorage.getItem('teamV2.testDock.chatOpen')).toBe('0');
    first.unmount();

    render(<DockProbe />);
    expect(state().visible).toBe(false);
  });

  it('宽度不足时转为浮层且默认收起，手动展开后持久化', () => {
    stubProbeWidth(900);
    render(<DockProbe />);
    expect(state()).toMatchObject({ docked: false, visible: false, width: 400 });

    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(state().visible).toBe(true);
    expect(window.localStorage.getItem('teamV2.testDock.chatOpen')).toBe('1');
    expect(screen.getByRole('separator', { name: 'resize' })).toBeTruthy();
  });

  it('拖拽 / 键盘调宽受主视图最小宽度约束，并持久化宽度', () => {
    // 1020 - 600（主视图最小宽度）= 420 上限
    stubProbeWidth(1020);
    render(<DockProbe />);
    expect(state()).toMatchObject({ docked: true, visible: true, limit: 420 });

    const resizer = screen.getByRole('separator', { name: 'resize' });
    fireEvent.keyDown(resizer, { key: 'ArrowLeft' });
    expect(state().width).toBe(420);
    expect(window.localStorage.getItem('teamV2.testDock.chatWidth')).toBe('420');

    fireEvent.pointerDown(resizer, { button: 0, clientX: 500 });
    fireEvent.pointerMove(window, { clientX: 600 });
    fireEvent.pointerUp(window, { clientX: 600 });
    expect(state().width).toBe(340);

    fireEvent.doubleClick(resizer);
    expect(state().width).toBe(400);
  });
});
