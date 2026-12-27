// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../../../stores/auth/auth.js';
import { useTeamFilePreview } from './use-team-file-preview.js';

const readFileMock = vi.fn();
const readFileBinaryMock = vi.fn();
const getFileStatMock = vi.fn();

vi.mock('@openAwork/web-client', () => {
  class HttpError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = 'HttpError';
      this.status = status;
    }
  }
  return {
    HttpError,
    createWorkspaceClient: () => ({
      readFile: readFileMock,
      readFileBinary: readFileBinaryMock,
      getFileStat: getFileStatMock,
    }),
  };
});

async function flushAsyncWork(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function triggerFocus(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
  });
  await flushAsyncWork();
}

beforeEach(() => {
  readFileMock.mockReset();
  readFileBinaryMock.mockReset();
  getFileStatMock.mockReset();
  readFileMock.mockImplementation(async (_token: string, path: string) => ({
    content: `content:${path}`,
    truncated: false,
    etag: 'etag-1',
  }));
  getFileStatMock.mockImplementation(async (_token: string, path: string) => ({
    path,
    exists: true,
    isFile: true,
    size: 10,
    mtimeMs: 1_700_000_000_000,
    etag: 'etag-1',
  }));
  localStorage.clear();
  useAuthStore.setState({
    accessToken: 'token-test',
    email: 'qa@example.com',
    gatewayUrl: 'https://gw.test',
    refreshToken: null,
    tokenExpiresAt: null,
    webAccessEnabled: false,
    webExposeLan: false,
    webPort: 3000,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useTeamFilePreview', () => {
  it('图片文件预览走二进制读取并在关闭时释放 blob URL', async () => {
    readFileBinaryMock.mockResolvedValue({
      buffer: Uint8Array.from([137, 80, 78, 71]).buffer,
      contentType: 'image/png',
    });
    const createObjectURL = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:openawork-image-preview');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const { result } = renderHook(() => useTeamFilePreview('/workspace/demo'));

    act(() => {
      result.current.preview('/workspace/demo/assets/cover.png');
    });
    await flushAsyncWork();

    expect(readFileBinaryMock).toHaveBeenCalledWith(
      'token-test',
      '/workspace/demo/assets/cover.png',
      {
        workspaceRoot: '/workspace/demo',
        allowOutsideWorkspace: true,
      },
    );
    expect(readFileMock).not.toHaveBeenCalled();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(result.current.content).toBe('blob:openawork-image-preview');
    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);

    act(() => {
      result.current.close();
    });

    expect(revokeObjectURL).toHaveBeenCalledWith('blob:openawork-image-preview');
  });

  it('磁盘指纹变化后自动重读文本预览并递增 refreshToken', async () => {
    const filePath = '/workspace/demo/notes.md';
    readFileMock
      .mockResolvedValueOnce({ content: 'v1', truncated: false, etag: 'etag-1' })
      .mockResolvedValueOnce({ content: 'v2', truncated: false, etag: 'etag-2' });
    getFileStatMock
      .mockResolvedValueOnce({
        path: filePath,
        exists: true,
        isFile: true,
        size: 2,
        mtimeMs: 1,
        etag: 'etag-1',
      })
      .mockResolvedValue({
        path: filePath,
        exists: true,
        isFile: true,
        size: 2,
        mtimeMs: 2,
        etag: 'etag-2',
      });

    const { result } = renderHook(() => useTeamFilePreview('/workspace/demo'));
    act(() => {
      result.current.preview(filePath);
    });
    await waitFor(() => {
      expect(result.current.content).toBe('v1');
    });
    await waitFor(() => {
      expect(getFileStatMock).toHaveBeenCalledTimes(1);
    });
    await flushAsyncWork();
    expect(result.current.refreshToken).toBe(0);

    await triggerFocus();

    await waitFor(() => {
      expect(result.current.content).toBe('v2');
    });
    expect(result.current.error).toBeNull();
    expect(result.current.refreshToken).toBe(1);
    expect(readFileMock).toHaveBeenLastCalledWith('token-test', filePath, {
      workspaceRoot: '/workspace/demo',
      allowOutsideWorkspace: true,
      fresh: true,
    });
  });

  it('文件缺失时清空内容并提示「已删除或重命名」', async () => {
    const filePath = '/workspace/demo/notes.md';
    getFileStatMock
      .mockResolvedValueOnce({
        path: filePath,
        exists: true,
        isFile: true,
        size: 2,
        mtimeMs: 1,
        etag: 'etag-1',
      })
      .mockRejectedValueOnce(Object.assign(new Error('目标文件不存在。'), { status: 404 }));

    const { result } = renderHook(() => useTeamFilePreview('/workspace/demo'));
    act(() => {
      result.current.preview(filePath);
    });
    await waitFor(() => {
      expect(result.current.content).toBe(`content:${filePath}`);
    });
    await waitFor(() => {
      expect(getFileStatMock).toHaveBeenCalledTimes(1);
    });
    await flushAsyncWork();

    await triggerFocus();

    await waitFor(() => {
      expect(result.current.error).toBe('文件已删除或重命名。');
    });
    expect(result.current.content).toBe('');
  });

  it('二进制预览指纹变化后递增 refreshToken 驱动 OfficePreview 重读', async () => {
    const filePath = '/workspace/demo/report.pdf';
    getFileStatMock
      .mockResolvedValueOnce({
        path: filePath,
        exists: true,
        isFile: true,
        size: 100,
        mtimeMs: 1,
        etag: 'etag-1',
      })
      .mockResolvedValue({
        path: filePath,
        exists: true,
        isFile: true,
        size: 120,
        mtimeMs: 2,
        etag: 'etag-2',
      });

    const { result } = renderHook(() => useTeamFilePreview('/workspace/demo'));
    act(() => {
      result.current.preview(filePath);
    });
    await waitFor(() => {
      expect(getFileStatMock).toHaveBeenCalledTimes(1);
    });
    await flushAsyncWork();
    expect(readFileMock).not.toHaveBeenCalled();
    expect(result.current.refreshToken).toBe(0);

    await triggerFocus();

    await waitFor(() => {
      expect(result.current.refreshToken).toBe(1);
    });
    expect(result.current.error).toBeNull();
  });
});
