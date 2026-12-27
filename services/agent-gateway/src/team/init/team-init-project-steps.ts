/**
 * team-init-project-steps · 项目理解类初始化步骤执行体
 *
 * 包含：
 *   - read-project-level1：采集项目证据 + AI 解读一级结构（证据落库供后续复用）
 *   - extract-project-memory：复用 level1 记忆文档摘录（或现读）并提炼记忆要点
 *   - understand-architecture：复用 level1 证据（或现采）生成架构摘要
 *   - scaffold-memory：空项目按首个目标 / 工作区线索生成会话内记忆骨架
 *
 * 每步失败不抛错：LLM 未配置 / 调用失败 / 解析失败均回落确定性启发式。
 */

import * as path from 'node:path';
import { validateWorkspacePath } from '../../workspace/workspace-paths.js';
import type { TeamInitSessionContext } from './team-init-store.js';
import {
  MAX_README_EXCERPT_CHARS,
  MEMORY_DOC_CANDIDATES,
  TEAM_INIT_EVIDENCE_VERSION,
  collectProjectEvidence,
  compactManifestsForResult,
  evidenceFromLevel1Result,
  formatEvidenceForPrompt,
  parseMemoryDocs,
  parseStringArray,
  readProjectLevel1,
  readWorkspaceFileSafe,
} from './team-init-evidence.js';
import { runInitLlm, runInitLlmJson } from './team-init-llm.js';
import { normalizeTaskGoal, priorStepResult } from './team-init-step-helpers.js';

export async function execReadProjectLevel1(
  ctx: TeamInitSessionContext,
): Promise<{ result: Record<string, unknown> }> {
  const safeRoot = ctx.workingDirectory ? validateWorkspacePath(ctx.workingDirectory) : null;
  if (!safeRoot) {
    return { result: { directories: [], files: [], note: '工作目录不可用' } };
  }

  // 深度证据采集：一级结构 + 二级子树 + 语言直方图 + 清单 / README + 记忆文档。
  const evidence = await collectProjectEvidence(safeRoot);
  const base = {
    directories: evidence.directories,
    files: evidence.files,
    directoryCount: evidence.directories.length,
    fileCount: evidence.files.length,
    // 结构化证据落入 result，供后续步骤与前端复用（避免重复 IO / 全量扫描）。
    subtree: evidence.subtree,
    languageHistogram: evidence.languageHistogram,
    detectedManifests: evidence.manifests.map((m) => m.label),
    evidenceVersion: TEAM_INIT_EVIDENCE_VERSION,
    totalFilesScanned: evidence.totalFilesScanned,
    quickFingerprint: evidence.quickFingerprint,
    // 精简证据（控制体积）：后续 extract / understand / scaffold 优先复用。
    manifests: compactManifestsForResult(evidence.manifests),
    readme: evidence.readme ? evidence.readme.slice(0, MAX_README_EXCERPT_CHARS) : null,
    memorySources: evidence.memoryDocs,
  };
  if (evidence.directories.length === 0 && evidence.files.length === 0) {
    return { result: { ...base, usedLlm: false } };
  }

  // AI 解读：基于深度证据推断项目类型 / 技术栈 / 各目录职责。要求结构化 JSON
  // 以便前端分区展示；解析失败回落为纯文本解读，再失败只回结构数据。
  const evidenceBlock = formatEvidenceForPrompt(evidence);
  const jsonPrompt = [
    '你是一名资深工程师，正在快速但扎实地了解一个项目。',
    '请基于下面的「项目证据」（目录结构 / 二级子树 / 文件类型分布 / 配置文件 / README）',
    '推断结论，不要只看目录名臆测——要结合配置文件与文件类型分布做判断。',
    '严格只输出如下 JSON（不要代码块外的任何文字）：',
    '{"projectType":"一句话项目类型","techStack":["技术栈关键词"],' +
      '"keyDirectories":[{"name":"目录名","role":"职责"}],"summary":"不超过150字的整体解读"}',
    '',
    evidenceBlock,
  ].join('\n');

  interface Level1Ai {
    projectType?: unknown;
    techStack?: unknown;
    keyDirectories?: unknown;
    summary?: unknown;
  }
  const ai = await runInitLlmJson<Level1Ai>(ctx.userId, jsonPrompt, {
    temperature: 0.2,
    maxOutputTokens: 1024,
  });
  if (ai) {
    const techStack = Array.isArray(ai.techStack)
      ? ai.techStack.filter((t): t is string => typeof t === 'string').slice(0, 20)
      : [];
    const keyDirectories = Array.isArray(ai.keyDirectories)
      ? ai.keyDirectories
          .filter(
            (d): d is Record<string, unknown> =>
              !!d &&
              typeof d === 'object' &&
              typeof (d as Record<string, unknown>)['name'] === 'string',
          )
          .map((d) => ({
            name: String(d['name']),
            role: typeof d['role'] === 'string' ? d['role'] : '',
          }))
          .slice(0, 30)
      : [];
    const projectType = typeof ai.projectType === 'string' ? ai.projectType : '';
    const summary = typeof ai.summary === 'string' ? ai.summary : '';
    // interpretation：拼成 markdown，前端预览直接渲染；同时保留结构化字段。
    const interpretation = [
      projectType ? `**项目类型**：${projectType}` : '',
      techStack.length > 0 ? `**技术栈**：${techStack.join(' / ')}` : '',
      summary,
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      result: {
        ...base,
        usedLlm: true,
        projectType,
        techStack,
        keyDirectories,
        interpretation,
      },
    };
  }

  // JSON 失败兜底：退化为纯文本解读。
  const textPrompt = [
    '你是一名资深工程师，正在快速了解一个项目。根据下面的项目证据，',
    '用中文输出一段不超过 200 字的解读：推断项目类型 / 技术栈，并简述主要目录的职责。',
    '结合配置文件与文件类型分布判断，不要只看目录名臆测。只输出解读正文，不要标题或寒暄。',
    '',
    evidenceBlock,
  ].join('\n');
  const interpretation = await runInitLlm(ctx.userId, textPrompt, { temperature: 0.2 });
  return {
    result: {
      ...base,
      usedLlm: interpretation !== null,
      ...(interpretation ? { interpretation } : {}),
    },
  };
}

export async function execExtractProjectMemory(
  ctx: TeamInitSessionContext,
): Promise<{ result: Record<string, unknown>; projectMemoryDigest: string | null }> {
  const safeRoot = ctx.workingDirectory ? validateWorkspacePath(ctx.workingDirectory) : null;
  // 优先复用 read-project-level1 已采集的记忆文档摘录，避免重复读盘。
  const level1 = priorStepResult(ctx, 'read-project-level1');
  const cachedDocs = parseMemoryDocs(level1?.['memorySources']);
  if (!safeRoot && cachedDocs === null) {
    return { result: { sources: [], note: '工作目录不可用' }, projectMemoryDigest: null };
  }

  const evidenceSource: 'level1-result' | 'fresh-read' =
    cachedDocs !== null ? 'level1-result' : 'fresh-read';
  let found: Array<{ label: string; chars: number; excerpt: string }> = [];
  if (cachedDocs !== null) {
    found = cachedDocs.map((doc) => ({
      label: doc.label,
      chars: doc.chars,
      excerpt: doc.excerpt.slice(0, 1600),
    }));
  } else if (safeRoot) {
    for (const candidate of MEMORY_DOC_CANDIDATES) {
      const content = await readWorkspaceFileSafe(safeRoot, candidate.rel);
      if (content) {
        found.push({
          label: candidate.label,
          chars: content.length,
          excerpt: content.slice(0, 1600),
        });
      }
    }
  }

  if (found.length === 0) {
    return {
      result: { sources: [], excerpts: [], foundCount: 0, usedLlm: false, evidenceSource },
      projectMemoryDigest: null,
    };
  }

  // 原始摘录拼接——作为 AI 失败时的兜底 digest。
  const rawDigest = found.map((f) => `### ${f.label}\n${f.excerpt}`).join('\n\n');

  // 复用前序步骤的项目类型 / 技术栈，让提炼更有针对性。
  const projectTypeHint =
    level1 && typeof level1['projectType'] === 'string' && level1['projectType']
      ? `已知项目类型：${level1['projectType']}\n`
      : '';

  // AI 提炼：把多份记忆文件压成结构化的「关键约束 / 技术栈 / 注意事项」要点。
  const prompt = [
    '你是一名资深工程师，正在为团队提炼一个项目的「记忆要点」。',
    projectTypeHint,
    '下面是该项目记忆 / 约定 / 文档文件的摘录。请用中文输出一份不超过 400 字的要点清单，',
    '分三个小节：「核心约束」「技术栈与工具链」「易踩的坑 / 注意事项」，每节用简洁 markdown 列表。',
    '只保留对后续协作真正重要的信息，去重、合并同类项。只输出要点正文，不要寒暄。',
    '',
    found.map((f) => `### ${f.label}\n${f.excerpt}`).join('\n\n'),
  ]
    .filter(Boolean)
    .join('\n');
  const distilled = await runInitLlm(ctx.userId, prompt, {
    temperature: 0.2,
    maxOutputTokens: 1280,
  });
  const digest = distilled ?? rawDigest;
  return {
    result: {
      sources: found.map((f) => ({ label: f.label, chars: f.chars })),
      // 预览用：保留每个来源的摘录文本（前端展开渲染为 markdown）。
      excerpts: found.map((f) => ({ label: f.label, excerpt: f.excerpt })),
      foundCount: found.length,
      usedLlm: distilled !== null,
      evidenceSource,
      ...(distilled ? { digest: distilled } : {}),
    },
    projectMemoryDigest: digest,
  };
}

export async function execUnderstandArchitecture(
  ctx: TeamInitSessionContext,
): Promise<{ result: Record<string, unknown>; architectureSummary: string | null }> {
  const safeRoot = ctx.workingDirectory ? validateWorkspacePath(ctx.workingDirectory) : null;
  if (!safeRoot) {
    return { result: { note: '工作目录不可用' }, architectureSummary: null };
  }

  // 深度证据：优先复用 read-project-level1 已采集的证据，缺失时才现采（避免重复全量扫描）。
  const level1 = priorStepResult(ctx, 'read-project-level1');
  const reusedEvidence = evidenceFromLevel1Result(level1);
  const evidence = reusedEvidence ?? (await collectProjectEvidence(safeRoot));
  const evidenceSource: 'level1-result' | 'fresh-scan' = reusedEvidence
    ? 'level1-result'
    : 'fresh-scan';
  const evidenceBlock = formatEvidenceForPrompt(evidence);

  // 复用前序步骤产物：项目类型 / 技术栈 + 一级结构解读 + 项目记忆要点。
  const projectType =
    level1 && typeof level1['projectType'] === 'string' ? level1['projectType'] : '';
  const techStack =
    level1 && Array.isArray(level1['techStack']) ? (level1['techStack'] as string[]) : [];
  const level1Interpretation = level1?.['interpretation'];
  const memoryDigest = ctx.teamInit?.bindings.projectMemoryDigest ?? null;
  // 批量并行时 extract-project-memory 与本步骤同 stage 并发，digest 尚未生成；
  // 此时直接复用 level1 已采集的记忆文档摘录作为上下文，避免架构摘要丢失项目记忆。
  const cachedMemoryDocs = parseMemoryDocs(level1?.['memorySources']) ?? [];
  const rawMemoryExcerpt =
    cachedMemoryDocs.length > 0
      ? cachedMemoryDocs
          .map((doc) => `### ${doc.label}\n${doc.excerpt}`)
          .join('\n\n')
          .slice(0, 1500)
      : '';
  const memoryContextBlock =
    typeof memoryDigest === 'string' && memoryDigest
      ? `项目记忆要点：\n${memoryDigest.slice(0, 1500)}`
      : rawMemoryExcerpt
        ? `项目记忆摘录：\n${rawMemoryExcerpt}`
        : '';

  // 启发式摘要（无 LLM 时的兜底）。
  const heuristicSummary = [
    `项目顶层目录：${evidence.directories.join(', ') || '（无）'}`,
    `顶层文件：${evidence.files.slice(0, 20).join(', ') || '（无）'}`,
    evidence.manifests.length > 0
      ? `检测到配置文件：${evidence.manifests.map((m) => m.label).join(', ')}。`
      : '未检测到常见配置文件。',
    evidence.languageHistogram.length > 0
      ? `主要文件类型：${evidence.languageHistogram
          .slice(0, 5)
          .map((h) => h.ext)
          .join(', ')}。`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const contextBlock = [
    projectType ? `已判定项目类型：${projectType}` : '',
    techStack.length > 0 ? `已识别技术栈：${techStack.join(' / ')}` : '',
    typeof level1Interpretation === 'string' && level1Interpretation
      ? `一级结构解读：\n${level1Interpretation}`
      : '',
    memoryContextBlock,
    evidenceBlock,
  ]
    .filter(Boolean)
    .join('\n\n');
  const prompt = [
    '你是一名资深架构师。基于以下项目证据与已有判定，用中文给出一段「项目架构摘要」（不超过 350 字），',
    '需覆盖：项目类型与定位、主要技术栈、关键模块/目录的职责与协作关系、明显的架构约束或风险。',
    '结论必须有证据支撑（配置文件 / 目录结构 / 文件类型分布），不要泛泛而谈。只输出摘要正文，不要标题、不要寒暄。',
    '',
    contextBlock,
  ].join('\n');
  const summary = await runInitLlm(ctx.userId, prompt, { temperature: 0.2, maxOutputTokens: 1280 });
  if (summary === null) {
    return {
      result: { mode: 'heuristic', usedLlm: false, summary: heuristicSummary, evidenceSource },
      architectureSummary: heuristicSummary,
    };
  }
  return {
    result: { mode: 'llm', usedLlm: true, summary, evidenceSource },
    architectureSummary: summary,
  };
}

export async function execScaffoldMemory(
  ctx: TeamInitSessionContext,
): Promise<{ result: Record<string, unknown> }> {
  const taskGoal = normalizeTaskGoal(ctx.taskGoal);
  if (!taskGoal && ctx.teamInit?.projectKind === 'empty') {
    return {
      result: {
        mode: 'waiting-for-goal',
        reason: 'empty-workspace-without-goal',
        usedLlm: false,
        note: '空项目尚无明确目标，暂不生成项目记忆骨架。',
      },
    };
  }

  // 空项目：只在会话内记录骨架摘要，不落盘（保持可逆，低风险）。
  const fallbackScaffold = [
    '# 项目记忆（初始骨架）',
    `- 目标：${taskGoal ?? '待用户在首条需求中明确'}`,
    '- 技术栈：待定',
    '- 关键约束：待补充',
  ].join('\n');

  // AI 定制：结合工作区线索（目录名 / 残留种子文件 / README）生成更贴合的初始骨架。
  // 优先复用 read-project-level1 的 result（若存在），避免重复扫描目录 / 读 README。
  const safeRoot = ctx.workingDirectory ? validateWorkspacePath(ctx.workingDirectory) : null;
  const dirHint = safeRoot ? path.basename(safeRoot) : (ctx.teamWorkspaceId ?? '');
  const level1 = priorStepResult(ctx, 'read-project-level1');
  let seedHint = '';
  let evidenceSource: 'level1-result' | 'fresh-scan' = 'fresh-scan';
  const level1Directories = parseStringArray(level1?.['directories']);
  const level1Files = parseStringArray(level1?.['files']);
  if (level1 && level1Directories && level1Files) {
    evidenceSource = 'level1-result';
    const hasReadmeField = Object.hasOwn(level1, 'readme');
    let readme: string | null = null;
    if (hasReadmeField) {
      readme = typeof level1['readme'] === 'string' ? level1['readme'] : null;
    } else if (safeRoot) {
      readme =
        (await readWorkspaceFileSafe(safeRoot, 'README.md')) ??
        (await readWorkspaceFileSafe(safeRoot, 'README'));
    }
    const seeds = [...level1Directories.map((d) => `${d}/`), ...level1Files];
    seedHint = [
      seeds.length > 0 ? `已有的零星条目：${seeds.slice(0, 30).join(', ')}` : '',
      readme ? `README 摘录：\n${readme.slice(0, 1000)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  } else if (safeRoot) {
    const l1 = await readProjectLevel1(safeRoot);
    const readme =
      (await readWorkspaceFileSafe(safeRoot, 'README.md')) ??
      (await readWorkspaceFileSafe(safeRoot, 'README'));
    const seeds = [...l1.directories.map((d) => `${d}/`), ...l1.files];
    seedHint = [
      seeds.length > 0 ? `已有的零星条目：${seeds.slice(0, 30).join(', ')}` : '',
      readme ? `README 摘录：\n${readme.slice(0, 1000)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const prompt = [
    '你正在为一个全新的（近乎空白的）项目搭建「初始项目记忆骨架」，作为团队后续协作的起点。',
    taskGoal ? `用户首个项目目标：${taskGoal}` : '',
    dirHint ? `工作目录线索：${dirHint}` : '',
    seedHint,
    '请用中文输出一份简洁的 markdown 骨架，包含这些小节：项目目标、技术栈、关键约束、',
    '初始里程碑。若已有用户目标，请围绕该目标生成骨架；若上面有 README / 零星条目透露了线索，请据此给出更具体的占位提示；',
    '不要凭空臆造具体技术选型，无法确定的地方写成待确认项。',
    '只输出 markdown 正文，不要寒暄。',
  ]
    .filter(Boolean)
    .join('\n');
  const scaffold = await runInitLlm(ctx.userId, prompt, {
    temperature: 0.3,
    maxOutputTokens: 1024,
  });
  return {
    result: {
      mode: taskGoal ? 'goal-driven' : 'workspace-seed',
      scaffold: scaffold ?? fallbackScaffold,
      usedLlm: scaffold !== null,
      evidenceSource,
      ...(taskGoal ? { taskGoalPreview: taskGoal.slice(0, 240) } : {}),
      note: '空项目记忆骨架（仅会话内，未落盘）',
    },
  };
}
