/** Bash preview and best-effort full-output storage. Restricted mode uses only workspace roots. */

import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { logGatewayWarn } from '../infra/gateway-logger.js';
import { WORKSPACE_ACCESS_RESTRICTED, WORKSPACE_ROOT, WORKSPACE_ROOTS } from '../infra/db.js';
import { resolveGatewayDataDir } from '../infra/storage-paths.js';

export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024; // 50 KB

/**
 * @deprecated **Do not use this to read/write/check actual truncation files.**
 * This is a static path derived from the single `WORKSPACE_ROOT` at module
 * load time. The real write location is chosen dynamically at call time by
 * {@link resolveWritableTruncationDir}, which iterates `WORKSPACE_ROOTS` (all
 * configured workspace roots, not just the first) and falls back to the
 * gateway data dir or the OS tmp dir when the preferred candidate isn't
 * writable — see {@link listTruncationDirCandidates}. When there are multiple
 * workspace roots, or the first root is not writable, `TRUNCATION_DIR` will
 * NOT match where files actually end up.
 *
 * Kept only as a stable "primary candidate" reference for tests/docs (e.g.
 * asserting it's first in {@link listTruncationDirCandidates}'s output).
 * Production code that needs to locate, read, or verify existence of a
 * truncation file MUST call {@link resolveWritableTruncationDir} (async)
 * instead of assuming this constant.
 */
export const TRUNCATION_DIR = path.join(WORKSPACE_ROOT, '.openAwork', 'tool-output');

function workspaceTruncationDirs(): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const workspaceRoot of WORKSPACE_ROOTS) {
    const dir = path.resolve(workspaceRoot, '.openAwork', 'tool-output');
    if (seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    result.push(dir);
  }

  return result;
}

/** Candidate dirs in preference order (deduped, absolute). */
export function listTruncationDirCandidates(): string[] {
  const workspaceCandidates = workspaceTruncationDirs();
  const candidates = WORKSPACE_ACCESS_RESTRICTED
    ? workspaceCandidates
    : [
        ...workspaceCandidates,
        path.join(resolveGatewayDataDir(), 'tool-output'),
        path.join(tmpdir(), 'openAwork', 'tool-output'),
      ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    result.push(resolved);
  }
  return result;
}

let cachedWritableDir: string | undefined;

/**
 * Ensure a writable truncation directory exists. Tries each candidate until
 * mkdir + a probe write succeed. Caches the first success for the process
 * lifetime; cache is cleared only when every candidate fails so a later retry
 * can recover after permissions change.
 */
export async function resolveWritableTruncationDir(): Promise<string> {
  if (cachedWritableDir) {
    return cachedWritableDir;
  }

  const errors: string[] = [];
  for (const dir of listTruncationDirCandidates()) {
    try {
      await fsp.mkdir(dir, { recursive: true });
      const probe = path.join(
        dir,
        `.write-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      await fsp.writeFile(probe, '', 'utf-8');
      await fsp.rm(probe).catch(() => undefined);
      cachedWritableDir = dir;
      return dir;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`${dir}: ${message}`);
    }
  }

  throw new Error(
    `Unable to create a writable bash tool-output directory. Tried:\n${errors.join('\n')}`,
  );
}

/** @internal test helper — reset the cached writable dir between cases. */
export function resetTruncationDirCacheForTests(): void {
  cachedWritableDir = undefined;
}

const HALF_PREVIEW_BYTES = MAX_OUTPUT_BYTES / 2;
const HALF_PREVIEW_LINES = MAX_OUTPUT_LINES / 2;

export function utf8Start(bytes: Buffer, offset: number): number {
  while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset += 1;
  return offset;
}

function previewPart(bytes: Buffer, side: 'head' | 'tail'): { text: string; bytes: number } {
  if (side === 'head') {
    const decoder = new StringDecoder('utf8');
    const bounded = bytes.subarray(0, HALF_PREVIEW_BYTES);
    const decoded = decoder.write(bounded);
    const text = decoded.split('\n', HALF_PREVIEW_LINES).join('\n');
    return { text, bytes: Math.min(bounded.length, Buffer.byteLength(text)) };
  }
  const start = utf8Start(bytes, Math.max(0, bytes.length - HALF_PREVIEW_BYTES));
  let cut = bytes.length;
  for (let lines = 0; lines < HALF_PREVIEW_LINES; lines += 1) {
    cut = cut > start ? bytes.lastIndexOf(0x0a, cut - 1) : -1;
    if (cut < start) break;
  }
  const suffix = bytes.subarray(Math.max(start, cut + 1));
  return { text: suffix.toString('utf8'), bytes: suffix.length };
}

export interface BashCapturedOutput {
  content: string;
  rawOutput: string;
  truncated: boolean;
  outputPath?: string;
}

class BashOutputSpill {
  private file?: { handle: FileHandle; path: string };
  private failure?: string;
  private pending = Promise.resolve();

  write(chunks: Buffer[]): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (this.failure) return;
      try {
        this.file ??= await this.open();
        for (const chunk of chunks) await this.file.handle.writeFile(chunk);
      } catch (error) {
        this.fail(error);
        await this.discard();
      }
    });
    return this.pending;
  }

  private async open(): Promise<{ handle: FileHandle; path: string }> {
    const dir = await resolveWritableTruncationDir();
    const file = path.join(dir, `bash_${Date.now()}_${randomUUID()}.txt`);
    return { handle: await fsp.open(file, 'wx', 0o600), path: file };
  }

  private fail(error: unknown): void {
    cachedWritableDir = undefined;
    this.failure = 'Full output could not be saved.';
    logGatewayWarn('[bash] Failed to save command output', { error });
  }

  private async discard(): Promise<void> {
    if (!this.file) return;
    await this.file.handle.close().catch(() => undefined);
    await fsp.rm(this.file.path, { force: true }).catch(() => undefined);
    delete this.file;
  }

  async finish(): Promise<{ path?: string; hint: string }> {
    await this.pending;
    if (this.file) {
      try {
        await this.file.handle.close();
        return {
          path: this.file.path,
          hint: `Full output saved to: ${this.file.path}\nUse Grep to search the full content or Read with offset/limit to view specific sections.`,
        };
      } catch (error) {
        this.fail(error);
        await this.discard();
      }
    }
    return { hint: this.failure ?? 'Full output could not be saved.' };
  }

  get failed(): boolean {
    return this.failure !== undefined;
  }
}

export class BashOutputCapture {
  private readonly spill = new BashOutputSpill();
  private readonly tail: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;
  private head?: Buffer;

  // The caller pauses both pipes until this write settles, bounding the disk queue.
  append(chunk: Buffer): Promise<void> | undefined {
    const previousBytes = this.totalBytes;
    this.totalBytes += chunk.length;
    let write: Promise<void> | undefined;
    if (this.totalBytes > MAX_OUTPUT_BYTES && !this.spill.failed) {
      if (previousBytes <= MAX_OUTPUT_BYTES) {
        const prefix = Buffer.concat(this.tail, this.tailBytes).subarray(0, HALF_PREVIEW_BYTES);
        this.head = Buffer.concat([prefix, chunk.subarray(0, HALF_PREVIEW_BYTES - prefix.length)]);
        write = this.spill.write([...this.tail, chunk]);
      } else {
        write = this.spill.write([chunk]);
      }
    }
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > MAX_OUTPUT_BYTES) {
      const first = this.tail[0]!;
      const drop = Math.min(first.length, this.tailBytes - MAX_OUTPUT_BYTES);
      if (drop === first.length) this.tail.shift();
      else this.tail[0] = first.subarray(drop);
      this.tailBytes -= drop;
    }
    return write;
  }

  livePreview(): string {
    const bytes = Buffer.concat(this.tail, this.tailBytes);
    const decoder = new StringDecoder('utf8');
    return decoder.write(bytes.subarray(this.head ? utf8Start(bytes, 0) : 0));
  }

  async finish(): Promise<BashCapturedOutput> {
    const bytes = Buffer.concat(this.tail, this.tailBytes);
    const rawOutput = bytes.subarray(this.head ? utf8Start(bytes, 0) : 0).toString('utf8');
    if (!this.head && rawOutput.split('\n', MAX_OUTPUT_LINES + 1).length <= MAX_OUTPUT_LINES) {
      return { content: rawOutput, rawOutput, truncated: false };
    }
    if (!this.head) await this.spill.write([bytes]);
    const first = previewPart(this.head ?? bytes, 'head');
    const last = previewPart(bytes, 'tail');
    const omitted = this.totalBytes - first.bytes - last.bytes;
    const spill = await this.spill.finish();
    return {
      content: `${first.text}\n\nOutput truncated (${omitted} bytes omitted). ${spill.hint}\n\n${last.text}`,
      truncated: true,
      rawOutput,
      ...(spill.path ? { outputPath: spill.path } : {}),
    };
  }
}

export async function truncateBashOutput(text: string): Promise<BashCapturedOutput> {
  const capture = new BashOutputCapture();
  await capture.append(Buffer.from(text, 'utf8'));
  return capture.finish();
}
