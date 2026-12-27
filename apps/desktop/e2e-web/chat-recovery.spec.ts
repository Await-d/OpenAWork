import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { test, type ChatApp } from './chat-fixture.js';
import { MARKER_CONTENT, TOOL_CALL_ID } from './scripted-model.js';

interface Recovery {
  recovery: {
    session: { state_status: string };
    pendingPermissions: { requestId: string; toolName: string }[];
  };
}

async function openChat(page: Page, app: ChatApp) {
  const { sessionId } = await app.api<{ sessionId: string }>('/sessions', 'POST', {
    workingDirectory: app.workspace,
    metadata: { permissionMode: 'ask' },
  });
  const path = '/sessions/' + sessionId;
  const url = app.webUrl + '/chat/' + sessionId;
  let disconnectStream: (() => Promise<void>) | undefined;
  await page.routeWebSocket(
    (request) =>
      request.origin.replace(/^ws/, 'http') === app.gatewayUrl &&
      request.pathname === path + '/stream',
    (browser) => {
      const gateway = browser.connectToServer();
      disconnectStream = async () => {
        await Promise.all([browser.close({ code: 4000 }), gateway.close({ code: 4000 })]);
      };
    },
  );
  await page.goto(url, { waitUntil: 'commit' });
  const composer = page.getByRole('textbox', { name: '消息输入框', exact: true });
  await expect(composer).toBeVisible({ timeout: 60_000 });

  return {
    path,
    sessionId,
    async send(prompt: string) {
      await composer.fill(prompt);
      await page.getByRole('button', { name: '发送', exact: true }).click();
    },
    async goOffline() {
      if (!disconnectStream) throw new Error('Chat must be streaming over a real WebSocket first');
      await page.context().setOffline(true);
      await disconnectStream();
    },
    recovery: async () => (await app.api<Recovery>(path + '/recovery')).recovery,
  };
}

test('断线期间产生审批，重连批准后工具只执行一次', async ({ chatPage: page, chatApp }) => {
  const chat = await openChat(page, chatApp);
  const markerPath = join(chatApp.workspace, 'approval-marker.txt');
  const scenario = {
    prompt: 'E2E approval stream request',
    first: '正在准备审批验证。',
    last: '审批后写入已经完成。',
    markerPath,
  };
  const release = chatApp.model.stage(scenario);
  const writes = async () => {
    const { logs } = await chatApp.api<{
      logs: {
        source: string;
        sessionId: string;
        toolName: string;
        requestId: string;
        input?: { path?: string };
        output?: { path?: string };
      }[];
    }>('/settings/dev-logs');
    return logs.filter(
      (log) =>
        log.source === 'tool' &&
        log.sessionId === chat.sessionId &&
        log.toolName === 'write' &&
        log.requestId === TOOL_CALL_ID &&
        log.output?.path === markerPath,
    ).length;
  };
  try {
    await chat.send(scenario.prompt);
    await expect(page.getByText(scenario.first, { exact: true })).toBeVisible({ timeout: 30_000 });
    await chat.goOffline();
    release();
    await expect
      .poll(async () => {
        const snapshot = await chat.recovery();
        return [
          snapshot.session.state_status,
          snapshot.pendingPermissions.map((item) => item.toolName),
        ];
      })
      .toEqual(['paused', ['write']]);
    const pending = (await chat.recovery()).pendingPermissions[0];
    if (!pending) throw new Error('Missing persisted permission request');
    expect(existsSync(markerPath)).toBe(false);
    expect(await writes()).toBe(0);

    await page.context().setOffline(false);
    const bars = page.getByTestId('inline-permission-quick-bar');
    await expect(bars).toHaveCount(1, { timeout: 35_000 });
    const dialog = page.getByRole('dialog', { name: '权限请求', exact: true });
    await expect(dialog).toHaveCount(1);
    const [reply] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url() === chatApp.gatewayUrl + chat.path + '/permissions/reply' &&
          response.request().method() === 'POST',
        { timeout: 15_000 },
      ),
      dialog.getByRole('button', { name: '允许一次', exact: true }).click({ timeout: 10_000 }),
    ]);
    expect(reply.ok()).toBe(true);
    expect(reply.request().postDataJSON()).toMatchObject({
      requestId: pending.requestId,
      decision: 'once',
    });
    await expect(page.getByText(scenario.last, { exact: true })).toBeVisible({ timeout: 35_000 });
    await expect.poll(writes).toBe(1);
    expect(await readFile(markerPath, 'utf8')).toBe(MARKER_CONTENT);
    await expect.poll(async () => (await chat.recovery()).session.state_status).toBe('idle');
    await page.reload({ waitUntil: 'commit' });
    await expect(page.getByText(scenario.last)).toHaveCount(1);
    await expect(bars).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect((await chat.recovery()).pendingPermissions).toHaveLength(0);
    expect(await writes()).toBe(1);
  } finally {
    release();
  }
});

for (const reconnect of [false, true]) {
  test(
    reconnect ? '流式断线重连后回复完整且不重复' : '流式增量与刷新后的历史一致',
    async ({ chatPage: page, chatApp }) => {
      const chat = await openChat(page, chatApp);
      const scenario = {
        prompt: reconnect ? 'E2E reconnect stream request' : 'E2E normal stream request',
        first: '这是已到达的首段。',
        last: '这是完整回复的末段。',
      };
      const release = chatApp.model.stage(scenario);
      const complete = page.getByText(scenario.first + scenario.last, { exact: true });
      try {
        await chat.send(scenario.prompt);
        await expect(page.getByText(scenario.first, { exact: true })).toBeVisible({
          timeout: 30_000,
        });
        await expect(complete).toHaveCount(0);
        if (reconnect) await chat.goOffline();
        release();
        await expect.poll(async () => (await chat.recovery()).session.state_status).toBe('idle');
        if (reconnect) await page.context().setOffline(false);
        await expect(complete).toBeVisible({ timeout: 35_000 });
        await page.reload({ waitUntil: 'commit' });
        await expect(complete).toHaveCount(1);
      } finally {
        release();
      }
    },
  );
}
