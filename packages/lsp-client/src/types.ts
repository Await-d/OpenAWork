import type { ChildProcessWithoutNullStreams } from 'child_process';
import type { MessageConnection } from 'vscode-jsonrpc';
import type { Diagnostic } from 'vscode-languageserver-types';

export type RootFunction = (filePath: string) => Promise<string | undefined>;

export interface LSPServerHandle {
  process: ChildProcessWithoutNullStreams;
  initialization?: Record<string, unknown>;
}

export interface LSPServerInfo {
  id: string;
  extensions: string[];
  role?: 'primary' | 'supplemental';
  slot?: string;
  priority?: number;
  /** Binary name(s) checked by whichSync before spawn. Used for install detection. */
  binary?: string | string[];
  /** Command to install the server binary, e.g. 'npm install -g typescript-language-server'. */
  installCommand?: string;
  root: RootFunction;
  spawn(root: string): Promise<LSPServerHandle | undefined>;
}

export interface LSPManagerOptions {
  servers?: LSPServerInfo[];
  disabledServerIds?: string[];
  /** When true, automatically install missing LSP server binaries. Default: false. */
  autoInstall?: boolean;
}

export interface LSPClientInfo {
  serverID: string;
  root: string;
  connection: MessageConnection;
  diagnostics: Map<string, Diagnostic[]>;
  notify: {
    open(input: { path: string }): Promise<void>;
    change(input: { path: string; text: string }): Promise<void>;
  };
  waitForDiagnostics(input: { path: string; timeoutMs?: number }): Promise<Diagnostic[]>;
  hover(input: { file: string; line: number; character: number }): Promise<unknown>;
  definition(input: { file: string; line: number; character: number }): Promise<unknown[]>;
  implementation(input: { file: string; line: number; character: number }): Promise<unknown[]>;
  references(input: {
    file: string;
    line: number;
    character: number;
    includeDeclaration?: boolean;
  }): Promise<unknown[]>;
  documentSymbols(input: { file: string }): Promise<unknown[]>;
  workspaceSymbols(input: { query: string }): Promise<unknown[]>;
  prepareRename(input: { file: string; line: number; character: number }): Promise<unknown>;
  rename(input: {
    file: string;
    line: number;
    character: number;
    newName: string;
  }): Promise<unknown>;
  prepareCallHierarchy(input: {
    file: string;
    line: number;
    character: number;
  }): Promise<unknown[]>;
  incomingCalls(input: { item: unknown }): Promise<unknown[]>;
  outgoingCalls(input: { item: unknown }): Promise<unknown[]>;
  shutdown(): Promise<void>;
}

export interface LSPServerStatus {
  id: string;
  root: string;
  running: boolean;
  fileCount: number;
  diagnosticCount: number;
}

export interface LSPMissingServer {
  id: string;
  extensions: string[];
  binary: string | string[];
  installCommand?: string;
  installed: boolean;
}

/**
 * `LSPManager.diagnostics()` 的查询条件。
 *
 * `workspaceRoot` 把返回结果收窄到某个工作区。manager 是**进程级单例**：它按
 * 被操作文件所在的最近 `package.json` 分别 spawn 语言服务，`clients` 里会同时
 * 躺着多个项目（不同仓库、或同仓库不同子包）的 server，且没有任何淘汰机制。
 * 不带这个条件时，查询到的就是「本进程见过的所有项目的诊断」——别的仓库的错误
 * 会被当成当前工作区的问题。
 */
export interface DiagnosticsQuery {
  /** 只返回位于该目录（含子目录）之下的文件诊断，绝对路径。省略表示不过滤。 */
  workspaceRoot?: string;
}

export interface DiagnosticSummary {
  severity: 'error' | 'warning' | 'information' | 'hint';
  line: number;
  col: number;
  message: string;
  source?: string;
  code?: string | number;
}
