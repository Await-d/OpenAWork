import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WorkflowTemplateRecord } from '@openAwork/web-client';
import { DEFAULT_FIXED_TEAM_MEMBER_SLOTS, FIXED_TEAM_CORE_ROLE_BINDINGS } from '@openAwork/shared';
import type { FixedTeamMemberSlot } from '@openAwork/shared';
import {
  createBlankTeamSessionDraft,
  type TeamSessionCreationDraft,
  type TeamSessionCreationFieldErrors,
  type TeamSessionCreationSource,
  type TeamSessionCreationStep,
} from '../data/team-session-creation.types.js';

interface UseTeamSessionCreationOptions {
  defaultMemberSlots?: FixedTeamMemberSlot[];
  initialWorkingDirectory?: string | null;
  teamWorkspaceId: string;
}

const STEP_ORDER: TeamSessionCreationStep[] = [
  'source',
  'required-roles',
  'optional-members',
  'review',
];

function cloneMemberSlots(slots: FixedTeamMemberSlot[]): FixedTeamMemberSlot[] {
  return slots.map((slot) => ({ ...slot, toolsets: [...slot.toolsets] }));
}

/**
 * 空白会话的基线花名册：优先使用工作区默认花名册；工作区未配置（undefined / 空数组）时
 * 回退系统默认花名册（与网关 normalizeTeamWorkspaceDefaultRoster 的兜底一致）。
 */
function resolveBlankMemberSlots(
  defaultMemberSlots?: FixedTeamMemberSlot[],
): FixedTeamMemberSlot[] {
  if (Array.isArray(defaultMemberSlots) && defaultMemberSlots.length > 0) {
    return cloneMemberSlots(defaultMemberSlots);
  }
  return cloneMemberSlots(DEFAULT_FIXED_TEAM_MEMBER_SLOTS);
}

/**
 * 空白来源的字段重置补丁：只重置模板相关字段，调用方负责保留 title / workingDirectory /
 * teamWorkspaceId 等用户输入。
 */
function buildBlankSourcePatch(
  defaultMemberSlots?: FixedTeamMemberSlot[],
): Pick<
  TeamSessionCreationDraft,
  'defaultProvider' | 'memberSlots' | 'optionalAgentIds' | 'requiredRoleBindings' | 'source'
> {
  return {
    defaultProvider: null,
    memberSlots: resolveBlankMemberSlots(defaultMemberSlots),
    optionalAgentIds: [],
    requiredRoleBindings: { ...FIXED_TEAM_CORE_ROLE_BINDINGS },
    source: { kind: 'blank' },
  };
}

function buildFieldErrors(_draft: TeamSessionCreationDraft): TeamSessionCreationFieldErrors {
  // 标题不再强制：空标题在提交前会被 fillDefaultTitle 兜底为「团队会话 + 时间戳」。
  return {};
}

/**
 * 生成默认会话标题：「团队会话 YYYY-MM-DD HH:mm」
 * 用于在用户未填写标题时兜底，避免空标题阻塞创建流程。
 */
export function generateDefaultSessionTitle(now: Date = new Date()): string {
  const pad = (n: number) => n.toString().padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return `团队会话 ${date} ${time}`;
}

function hasBlockingErrors(
  _step: TeamSessionCreationStep,
  _errors: TeamSessionCreationFieldErrors,
) {
  // 当前所有步骤无强制错误。预留扩展能力：未来若加新字段，可在此返回 true 阻塞。
  return false;
}

export function useTeamSessionCreation(options: UseTeamSessionCreationOptions) {
  const [draft, setDraft] = useState<TeamSessionCreationDraft>(() =>
    createBlankTeamSessionDraft(
      options.teamWorkspaceId,
      resolveBlankMemberSlots(options.defaultMemberSlots),
      options.initialWorkingDirectory,
    ),
  );
  const [step, setStep] = useState<TeamSessionCreationStep>('source');
  const [maxVisitedStepIndex, setMaxVisitedStepIndex] = useState(0);
  /**
   * 工作区默认花名册的 ref：setSource / applyTemplate 通过 ref 读取，避免父级刷新
   * 导致 defaultMemberSlots 换引用时回调身份变化、进而让弹窗的模板刷新 effect 反复触发。
   */
  const defaultMemberSlotsRef = useRef(options.defaultMemberSlots);
  useEffect(() => {
    defaultMemberSlotsRef.current = options.defaultMemberSlots;
  }, [options.defaultMemberSlots]);

  useEffect(() => {
    setDraft((current) => {
      // 已套用模板时保留模板花名册：工作区默认花名册变化不应覆盖用户已选的模板配置。
      if (current.source.kind !== 'blank') {
        return current;
      }
      return {
        ...current,
        memberSlots: resolveBlankMemberSlots(options.defaultMemberSlots),
      };
    });
  }, [options.defaultMemberSlots]);

  useEffect(() => {
    setDraft((current) => ({
      ...current,
      workingDirectory: options.initialWorkingDirectory ?? null,
    }));
  }, [options.initialWorkingDirectory]);

  const fieldErrors = useMemo(() => buildFieldErrors(draft), [draft]);
  const currentStepIndex = STEP_ORDER.indexOf(step);
  const canAdvance = !hasBlockingErrors(step, fieldErrors);
  const canSubmit = step === 'review' && !hasBlockingErrors('review', fieldErrors);

  const setTitle = useCallback((title: string) => {
    setDraft((current) => ({
      ...current,
      title,
    }));
  }, []);

  /**
   * 当用户跳过填写标题时，使用「团队会话 + 时间戳」自动填充。
   * 仅在标题当前为空时填充，避免覆盖用户输入。
   */
  const fillDefaultTitle = useCallback(() => {
    setDraft((current) => {
      if (current.title.trim().length > 0) return current;
      return { ...current, title: generateDefaultSessionTitle() };
    });
  }, []);

  const setSource = useCallback((source: TeamSessionCreationSource) => {
    setDraft((current) => {
      if (source.kind === 'blank') {
        // 切回空白来源：重置所有模板派生字段（花名册 / 增援 / 绑定 / provider），
        // 保留用户已填写的 title / workingDirectory / teamWorkspaceId。
        return {
          ...current,
          ...buildBlankSourcePatch(defaultMemberSlotsRef.current),
        };
      }
      return {
        ...current,
        source,
      };
    });
  }, []);

  const applyTemplate = useCallback((template: WorkflowTemplateRecord) => {
    const teamTemplate = template.metadata?.teamTemplate;
    const rawBindings = teamTemplate?.defaultBindings ?? {};

    const requiredRoleBindings: Record<string, string> = { ...FIXED_TEAM_CORE_ROLE_BINDINGS };
    for (const [role, binding] of Object.entries(rawBindings) as Array<[string, unknown]>) {
      if (typeof binding === 'string' && binding.trim().length > 0) {
        requiredRoleBindings[role] = binding;
      } else if (
        typeof binding === 'object' &&
        binding !== null &&
        'agentId' in binding &&
        typeof (binding as { agentId: string }).agentId === 'string'
      ) {
        requiredRoleBindings[role] = (binding as { agentId: string }).agentId;
      }
    }

    // 以新模板为基线重建：模板自带花名册则采用之，否则回退空白默认花名册
    // （不保留上一个模板 / 当前 draft 的花名册，避免 A → B 切换残留）。
    const memberSlots =
      Array.isArray(teamTemplate?.memberSlots) && teamTemplate.memberSlots.length > 0
        ? cloneMemberSlots(teamTemplate.memberSlots)
        : resolveBlankMemberSlots(defaultMemberSlotsRef.current);

    const nextSource = {
      kind: 'saved-template' as const,
      templateId: template.id,
    };

    setDraft((current) => ({
      ...current,
      defaultProvider: teamTemplate?.defaultProvider ?? null,
      memberSlots,
      optionalAgentIds: [...(teamTemplate?.optionalAgentIds ?? [])],
      requiredRoleBindings,
      source: nextSource,
    }));
  }, []);

  const toggleOptionalAgent = useCallback((agentId: string) => {
    setDraft((current) => {
      const selected = new Set(current.optionalAgentIds);
      if (selected.has(agentId)) {
        selected.delete(agentId);
      } else {
        selected.add(agentId);
      }
      return {
        ...current,
        optionalAgentIds: Array.from(selected),
      };
    });
  }, []);

  const nextStep = useCallback(() => {
    if (!canAdvance) {
      return false;
    }

    const nextIndex = Math.min(currentStepIndex + 1, STEP_ORDER.length - 1);
    setStep(STEP_ORDER[nextIndex]!);
    setMaxVisitedStepIndex((max) => Math.max(max, nextIndex));
    return true;
  }, [canAdvance, currentStepIndex]);

  const prevStep = useCallback(() => {
    setStep((current) => STEP_ORDER[Math.max(STEP_ORDER.indexOf(current) - 1, 0)]!);
  }, []);

  /**
   * 跳转到指定步骤（步骤条点击 / 模板快捷创建使用）。
   * 只允许回到已经到达过的步骤，或在前方可继续推进时向前跳转（当前无阻塞错误）。
   */
  const goToStep = useCallback(
    (target: TeamSessionCreationStep) => {
      const targetIndex = STEP_ORDER.indexOf(target);
      if (targetIndex < 0) {
        return false;
      }
      if (targetIndex === currentStepIndex) {
        return true;
      }
      if (targetIndex > maxVisitedStepIndex && !canAdvance) {
        return false;
      }
      setStep(target);
      setMaxVisitedStepIndex((max) => Math.max(max, targetIndex));
      return true;
    },
    [canAdvance, currentStepIndex, maxVisitedStepIndex],
  );

  const reset = useCallback(() => {
    setDraft(
      createBlankTeamSessionDraft(
        options.teamWorkspaceId,
        resolveBlankMemberSlots(options.defaultMemberSlots),
        options.initialWorkingDirectory,
      ),
    );
    setStep('source');
    setMaxVisitedStepIndex(0);
  }, [options.defaultMemberSlots, options.initialWorkingDirectory, options.teamWorkspaceId]);

  return {
    canAdvance,
    canSubmit,
    currentStepIndex,
    draft,
    fieldErrors,
    fillDefaultTitle,
    generateDefaultSessionTitle,
    goToStep,
    maxVisitedStepIndex,
    nextStep,
    prevStep,
    reset,
    applyTemplate,
    setSource,
    setTitle,
    step,
    steps: STEP_ORDER,
    toggleOptionalAgent,
  };
}
