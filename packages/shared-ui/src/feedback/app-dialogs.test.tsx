// @vitest-environment jsdom

/**
 * 应用内模态对话框（confirm / prompt）的行为契约。
 *
 * 重点锁住几件事（都是「换成原生对话框」时最容易退化的地方）：
 * 1. 只有确认按钮 resolve(true)，其余出口（取消 / Esc / 遮罩 / 右上角 X）一律 false；
 * 2. 初始焦点在**取消**上——危险操作不该让回车直接落到不可逆动作；
 * 3. 并发请求排队而不是互相覆盖（覆盖会让先到的那次永远 pending）；
 * 4. 宿主卸载时未决请求收成「取消」（否则调用方会静默卡在 await 上）；
 * 5. prompt：初始值全选、Enter 提交（IME 组合态除外）、校验失败不关闭、
 *    取消 resolve(null)。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppDialogHost, confirmAction, promptAction } from './app-dialogs.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AppDialogHost + confirmAction', () => {
  it('确认按钮 resolve true，并关闭弹窗', async () => {
    render(<AppDialogHost />);

    const pending = confirmAction({
      title: '删除文件',
      description: '该文件将被永久删除，此操作不可撤销。',
      detail: 'src/a.ts',
      confirmLabel: '删除',
      tone: 'danger',
    });

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('删除文件');
    expect(dialog.textContent).toContain('该文件将被永久删除');
    expect(dialog.textContent).toContain('src/a.ts');

    fireEvent.click(screen.getByTestId('app-confirm-dialog-accept'));

    await expect(pending).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByTestId('app-confirm-dialog')).toBeNull());
  });

  it('初始焦点在「取消」，不是危险动作按钮', async () => {
    render(<AppDialogHost />);

    const pending = confirmAction({ title: '删除', description: '不可撤销。', tone: 'danger' });

    await screen.findByRole('dialog');
    expect(document.activeElement).toBe(screen.getByTestId('app-confirm-dialog-cancel'));

    fireEvent.click(screen.getByTestId('app-confirm-dialog-cancel'));
    await expect(pending).resolves.toBe(false);
  });

  it('Esc / 右上角 X / 点击遮罩都等于取消', async () => {
    render(<AppDialogHost />);

    const byEscape = confirmAction({ title: 'Esc 取消', description: '说明' });
    await screen.findByText('Esc 取消');
    fireEvent.keyDown(window, { key: 'Escape' });
    await expect(byEscape).resolves.toBe(false);

    const byClose = confirmAction({ title: 'X 取消', description: '说明' });
    await screen.findByText('X 取消');
    fireEvent.click(screen.getByTestId('app-confirm-dialog-close'));
    await expect(byClose).resolves.toBe(false);

    const byOverlay = confirmAction({ title: '遮罩取消', description: '说明' });
    await screen.findByText('遮罩取消');
    fireEvent.click(screen.getByTestId('app-confirm-dialog'));
    await expect(byOverlay).resolves.toBe(false);

    await waitFor(() => expect(screen.queryByTestId('app-confirm-dialog')).toBeNull());
  });

  it('并发请求按 FIFO 排队：先到的先显示，后到的等它结算', async () => {
    render(<AppDialogHost />);

    const first = confirmAction({ title: '第一个确认', description: '先到' });
    const second = confirmAction({ title: '第二个确认', description: '后到' });

    await screen.findByText('第一个确认');
    expect(screen.queryByText('第二个确认')).toBeNull();

    fireEvent.click(screen.getByTestId('app-confirm-dialog-accept'));
    await expect(first).resolves.toBe(true);

    await screen.findByText('第二个确认');
    fireEvent.click(screen.getByTestId('app-confirm-dialog-cancel'));
    await expect(second).resolves.toBe(false);
  });

  it('宿主卸载时未决请求收成「取消」，不会让调用方永远等待', async () => {
    const { unmount } = render(<AppDialogHost />);

    const pending = confirmAction({ title: '删除文件夹', description: '不可撤销。' });
    await screen.findByText('删除文件夹');

    unmount();

    await expect(pending).resolves.toBe(false);
  });

  it('宿主未挂载时降级为原生确认（并留下 warn），而不是静默拒绝', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await confirmAction({ title: '标题', description: '说明', detail: '目标' });

    expect(result).toBe(true);
    expect(nativeConfirm).toHaveBeenCalledTimes(1);
    expect(String(nativeConfirm.mock.calls[0]?.[0])).toContain('标题');
    expect(String(nativeConfirm.mock.calls[0]?.[0])).toContain('目标');
    expect(warn).toHaveBeenCalled();
  });
});

describe('AppDialogHost + promptAction', () => {
  it('输入后点确定 resolve trim 后的值，并关闭弹窗', async () => {
    render(<AppDialogHost />);

    const pending = promptAction({ title: '重命名', label: '新名称', defaultValue: 'old.ts' });
    const input = await screen.findByLabelText('新名称');
    expect((input as HTMLInputElement).value).toBe('old.ts');

    fireEvent.change(input, { target: { value: '  new.ts  ' } });
    fireEvent.click(screen.getByTestId('app-prompt-dialog-accept'));

    await expect(pending).resolves.toBe('new.ts');
    await waitFor(() => expect(screen.queryByTestId('app-prompt-dialog')).toBeNull());
  });

  it('打开时聚焦并全选初始值（直接打字即覆盖，与原生 prompt 一致）', async () => {
    render(<AppDialogHost />);

    const pending = promptAction({ title: '重命名', label: '名称', defaultValue: 'old.ts' });
    const input = (await screen.findByLabelText('名称')) as HTMLInputElement;

    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('old.ts'.length);

    fireEvent.click(screen.getByTestId('app-prompt-dialog-cancel'));
    await expect(pending).resolves.toBeNull();
  });

  it('Enter 提交，Esc 取消', async () => {
    render(<AppDialogHost />);

    const byEnter = promptAction({ title: '新建文件', label: '名称', defaultValue: 'a.ts' });
    await screen.findByLabelText('名称');
    fireEvent.keyDown(window, { key: 'Enter' });
    await expect(byEnter).resolves.toBe('a.ts');

    const byEscape = promptAction({ title: '新建文件', label: '名称' });
    await screen.findByLabelText('名称');
    fireEvent.keyDown(window, { key: 'Escape' });
    await expect(byEscape).resolves.toBeNull();
  });

  it('IME 组合态的 Enter 不提交（中文输入法选词不能当确认）', async () => {
    render(<AppDialogHost />);

    const pending = promptAction({ title: '重命名', label: '名称', defaultValue: '旧名' });
    await screen.findByLabelText('名称');

    fireEvent.keyDown(window, { key: 'Enter', isComposing: true });
    expect(screen.getByTestId('app-prompt-dialog')).toBeTruthy();

    fireEvent.click(screen.getByTestId('app-prompt-dialog-cancel'));
    await expect(pending).resolves.toBeNull();
  });

  it('校验失败内联报错且不关闭弹窗，修正后可提交', async () => {
    render(<AppDialogHost />);

    const pending = promptAction({
      title: '重命名',
      label: '名称',
      defaultValue: 'bad/name',
      validate: (value) => (value.includes('/') ? '名称不能包含 /' : null),
    });
    const input = await screen.findByLabelText('名称');

    fireEvent.click(screen.getByTestId('app-prompt-dialog-accept'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('名称不能包含 /');
    expect(screen.getByTestId('app-prompt-dialog')).toBeTruthy();

    // 边输边清错：保留红框会让用户以为新值也不合法。
    fireEvent.change(input, { target: { value: 'good-name' } });
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByTestId('app-prompt-dialog-accept'));
    await expect(pending).resolves.toBe('good-name');
  });

  it('空值默认不允许提交（allowEmpty 才能放开）', async () => {
    render(<AppDialogHost />);

    const pending = promptAction({ title: '新建文件夹', label: '名称', defaultValue: '   ' });
    await screen.findByLabelText('名称');

    fireEvent.click(screen.getByTestId('app-prompt-dialog-accept'));
    expect((await screen.findByRole('alert')).textContent).toContain('不能为空');

    fireEvent.click(screen.getByTestId('app-prompt-dialog-cancel'));
    await expect(pending).resolves.toBeNull();
  });

  it('confirm 与 prompt 共用一条队列，不会叠加出现', async () => {
    render(<AppDialogHost />);

    const confirmPending = confirmAction({ title: '先确认', description: '说明' });
    const promptPending = promptAction({ title: '再输入', label: '名称', defaultValue: 'x' });

    await screen.findByText('先确认');
    expect(screen.queryByTestId('app-prompt-dialog')).toBeNull();

    fireEvent.click(screen.getByTestId('app-confirm-dialog-accept'));
    await expect(confirmPending).resolves.toBe(true);

    await screen.findByText('再输入');
    fireEvent.click(screen.getByTestId('app-prompt-dialog-accept'));
    await expect(promptPending).resolves.toBe('x');
  });

  it('宿主卸载时未决 prompt 收成 null，不会让调用方永远等待', async () => {
    const { unmount } = render(<AppDialogHost />);

    const pending = promptAction({ title: '新建文件', label: '名称' });
    await screen.findByText('新建文件');

    unmount();

    await expect(pending).resolves.toBeNull();
  });

  it('宿主未挂载时降级为原生输入框（并留下 warn）', async () => {
    const nativePrompt = vi.spyOn(window, 'prompt').mockReturnValue('  typed.ts  ');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(promptAction({ title: '标题', label: '名称' })).resolves.toBe('typed.ts');

    expect(nativePrompt).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });
});
