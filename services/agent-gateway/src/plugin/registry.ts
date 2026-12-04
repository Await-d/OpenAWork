/**
 * Plugin registry — activation, lifecycle and inventory for loaded
 * plugins (v2 runtime).
 *
 * Both plugin styles are accepted:
 *   - Effect plugins (`{ id, effect }`) run inside a long-lived `Scope`;
 *     closing the scope releases `acquireRelease` resources on unload.
 *   - Promise plugins (`{ id, setup }`) may return a cleanup function.
 *
 * Hooks registered through the context are tracked per plugin and
 * disposed on unload. Activation failures are isolated: the failure is
 * recorded (visible via `list()`), registrations are rolled back, and
 * the gateway keeps running.
 */

import { Effect, Exit, Scope } from 'effect';
import { basename } from 'node:path';
import type {
  Cleanup,
  Disposable,
  EffectPlugin,
  PluginInfo,
  PromisePlugin,
} from '@openAwork/plugin-sdk';
import { loadAppVersion } from '../app/app-version.js';
import { buildPluginContext } from './context.js';
import { getPluginHooks, type PluginHooksRegistry } from './hooks.js';
import { readPluginManifest } from './manifest.js';
import { createPluginStorage } from './storage.js';
import { getPluginToolRegistry } from './tool-registry.js';
import { registerUiOverlays, unregisterUiOverlays } from './ui-registry.js';
import { registerV1Hooks, type V1PluginHooks } from './v1-shim.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

/** Unified definition accepted by `activate` (both API styles). */
export type PluginDefinition = EffectPlugin | PromisePlugin;

export interface PluginActivationOptions {
  /** Where the plugin was loaded from (env path / package specifier). */
  readonly source: string;
  readonly options?: Readonly<Record<string, unknown>>;
  /**
   * Local plugin root. When present, `openawork.ui.overlays` in the
   * package manifest is parsed and registered for the Web client.
   */
  readonly installDir?: string;
}

interface ActivePlugin {
  readonly id: string;
  readonly source: string;
  readonly registrations: Disposable[];
  readonly scope?: Scope.Closeable;
  readonly cleanup?: Cleanup;
  readonly eventAbort?: AbortController;
  /** Asset route key; absent for package-specifier sources. */
  readonly installId?: string;
}

function resolveAppInfo(): { name: string; version: string } {
  return { name: 'openAwork', version: loadAppVersion() };
}

export class PluginRegistry {
  private readonly plugins = new Map<string, ActivePlugin>();
  private readonly failures = new Map<string, string>();

  constructor(private readonly hooks: PluginHooksRegistry) {}

  /**
   * Activate a plugin definition. Never throws: activation failures are
   * recorded and reported through `list()`.
   */
  async activate(definition: PluginDefinition, opts: PluginActivationOptions): Promise<void> {
    const id = definition.id;
    if (this.plugins.has(id) || this.failures.has(id)) {
      console.warn(`[plugin] duplicate plugin id "${id}" — skipping "${opts.source}"`);
      return;
    }

    const eventAbort = new AbortController();
    const installId = opts.installDir === undefined ? undefined : basename(opts.installDir);
    const { context, registrations } = buildPluginContext({
      hooks: this.hooks,
      pluginId: id,
      source: opts.source,
      options: opts.options ?? {},
      app: resolveAppInfo(),
      listPlugins: () => this.list(),
      storage: createPluginStorage(id),
      eventSignal: eventAbort.signal,
    });

    try {
      if ('effect' in definition) {
        await this.activateEffect(
          definition,
          id,
          opts.source,
          context,
          registrations,
          eventAbort,
          installId,
        );
      } else {
        await this.activatePromise(
          definition,
          id,
          opts.source,
          context,
          registrations,
          eventAbort,
          installId,
        );
      }
      // UI 描述符注册**必须在激活成功之后**，且自身失败只 warn：
      // manifest 写坏不应该把插件本体一起拖下水。
      await this.tryRegisterUiExtensions(id, installId, opts.installDir);
    } catch (err) {
      eventAbort.abort();
      this.disposeRegistrations(registrations);
      const message = err instanceof Error ? err.message : String(err);
      this.failures.set(id, message);
      logGatewayWarn(`[plugin] failed to activate "${id}" (${opts.source}): ${message}`);
    }
  }

  /**
   * Activate a legacy V1 hook map (the original PR-D-Plugin shape).
   * Kept for `OPENAWORK_PLUGINS` backwards compatibility; the returned
   * registrations live until `deactivate` / `close`.
   *
   * V1 has no plugin-id concept and the original host allowed the same
   * source label to be registered repeatedly (each registration took
   * effect). Ids therefore pick the first free `v1:<source>` slot —
   * which also makes hot reload stable: after `deactivate` the original
   * id is free again and gets reused.
   */
  /**
   * 激活一个 V1 插件（工厂返回 hooks）。
   *
   * `options.installId` / `options.installDir` 用于注册 UI 扩展：
   * **V1 与 V2 必须走同一套注册**。曾经只有 V2 路径调用
   * `tryRegisterUiExtensions`，结果是 V1 插件声明的 `openawork.ui.overlays`
   * 被静默忽略——插件在 `/plugins` 里显示 `active`，而 `/plugins/ui` 永远是空，
   * 排查时会先去怀疑 manifest 或前端。
   *
   * 返回 Promise 是为了让调用方（loader）在 `refreshPluginsFromDisk` 返回前
   * 完成注册，避开「刚装完立刻查挂件是空的」竞态。
   */
  async activateV1(
    source: string,
    hooks: V1PluginHooks,
    options: { installId?: string; installDir?: string } = {},
  ): Promise<void> {
    const registrations = registerV1Hooks(source, hooks, this.hooks);
    let id = `v1:${source}`;
    let suffix = 1;
    while (this.plugins.has(id)) {
      suffix += 1;
      id = `v1:${source}#${suffix}`;
    }
    this.plugins.set(id, {
      id,
      source,
      registrations,
      ...(options.installId === undefined ? {} : { installId: options.installId }),
    });
    await this.tryRegisterUiExtensions(id, options.installId, options.installDir);
  }

  private async activateEffect(
    definition: EffectPlugin,
    id: string,
    source: string,
    context: ReturnType<typeof buildPluginContext>['context'],
    registrations: Disposable[],
    eventAbort: AbortController,
    installId: string | undefined,
  ): Promise<void> {
    const scope = await Effect.runPromise(Scope.make());
    try {
      await Effect.runPromise(
        definition.effect(context).pipe(Effect.provideService(Scope.Scope, scope)),
      );
    } catch (err) {
      await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
      throw err;
    }
    this.plugins.set(id, {
      id,
      source,
      registrations,
      scope,
      eventAbort,
      ...(installId === undefined ? {} : { installId }),
    });
  }

  private async activatePromise(
    definition: PromisePlugin,
    id: string,
    source: string,
    context: ReturnType<typeof buildPluginContext>['context'],
    registrations: Disposable[],
    eventAbort: AbortController,
    installId: string | undefined,
  ): Promise<void> {
    const cleanup = await definition.setup(context);
    this.plugins.set(id, {
      id,
      source,
      registrations,
      eventAbort,
      ...(installId === undefined ? {} : { installId }),
      ...(typeof cleanup === 'function' ? { cleanup } : {}),
    });
  }

  /**
   * 解析并注册插件声明的 UI 扩展。
   *
   * 三态语义（见 `manifest.ts`）：`absent` 静默跳过、`invalid` 只 warn、
   * `ok` 才注册。任何异常都在这里吞掉——UI 扩展是**附加能力**，
   * 不能影响插件本体的激活结果。
   */
  private async tryRegisterUiExtensions(
    pluginId: string,
    installId: string | undefined,
    installDir: string | undefined,
  ): Promise<void> {
    if (installId === undefined || installDir === undefined) return;
    try {
      const result = await readPluginManifest(installDir);
      if (result.status === 'absent') return;
      if (result.status === 'invalid') {
        logGatewayWarn(`[plugin] "${pluginId}" 的 openawork manifest 无效：${result.reason}`);
        return;
      }
      for (const warning of result.warnings) {
        logGatewayWarn(`[plugin] "${pluginId}": ${warning}`);
      }
      if (result.manifest.uiOverlays.length === 0) return;
      registerUiOverlays({
        installId,
        pluginId,
        pluginName: result.manifest.name ?? pluginId,
        installDir,
        overlays: result.manifest.uiOverlays,
      });
    } catch (error) {
      logGatewayWarn(
        `[plugin] "${pluginId}" 的 UI 扩展注册失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Unload a plugin: dispose hooks, run cleanup, close the Effect scope. */
  async deactivate(id: string): Promise<void> {
    const plugin = this.plugins.get(id);
    if (!plugin) return;
    this.plugins.delete(id);

    // UI 描述符随插件一起下线：素材路由随即 404，前端下次拉取时消失。
    if (plugin.installId !== undefined) {
      unregisterUiOverlays(plugin.installId);
    }

    // Stop event subscriptions first: a subscription callback must never
    // observe a half-unloaded plugin.
    plugin.eventAbort?.abort();

    // Drop plugin-contributed tools (definitions + sandbox whitelist are
    // rebuilt per turn, so the next turn no longer sees them).
    getPluginToolRegistry().removeByPlugin(id);

    this.disposeRegistrations(plugin.registrations);

    if (plugin.cleanup) {
      try {
        await plugin.cleanup();
      } catch (err) {
        logGatewayWarn(
          `[plugin] cleanup for "${id}" threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (plugin.scope) {
      await Effect.runPromise(Scope.close(plugin.scope, Exit.void)).catch((err: unknown) => {
        logGatewayWarn(
          `[plugin] scope close for "${id}" threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }

  /** True when a plugin with this id is currently active. */
  hasActive(id: string): boolean {
    return this.plugins.has(id);
  }

  /** Active and failed plugins, in registration order. */
  list(): readonly PluginInfo[] {
    return [
      ...[...this.plugins.values()].map((plugin): PluginInfo => ({
        id: plugin.id,
        source: plugin.source,
        state: { status: 'active' },
      })),
      ...[...this.failures.entries()].map(([id, error]): PluginInfo => ({
        id,
        state: { status: 'failed', error },
      })),
    ];
  }

  /** Unload every plugin (gateway shutdown). */
  async close(): Promise<void> {
    for (const id of [...this.plugins.keys()]) {
      await this.deactivate(id);
    }
    this.failures.clear();
  }

  private disposeRegistrations(registrations: Disposable[]): void {
    for (const registration of [...registrations].reverse()) {
      registration.dispose();
    }
    registrations.length = 0;
  }
}

let registryInstance: PluginRegistry | undefined;

/** Process-wide plugin registry (one gateway instance per process). */
export function getPluginRegistry(): PluginRegistry {
  registryInstance ??= new PluginRegistry(getPluginHooks());
  return registryInstance;
}

/** Test-only: replace the process-wide registry with a fresh one. */
export function _resetPluginRegistryForTest(): void {
  registryInstance = new PluginRegistry(getPluginHooks());
}
