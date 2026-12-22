import { describe, expect, it } from 'vitest';
import {
  buildCompanionPutPayload,
  clampCompanionVoiceRate,
  COMPANION_BEHAVIOR_TONE_LABELS,
  COMPANION_INJECTION_MODE_LABELS,
  COMPANION_SPECIES_LABELS,
  COMPANION_VOICE_OUTPUT_MODE_LABELS,
  COMPANION_VOICE_RATE_DEFAULT,
  COMPANION_VOICE_RATE_MAX,
  COMPANION_VOICE_RATE_MIN,
  COMPANION_VOICE_VARIANT_LABELS,
  createCompanionBindingForm,
  DEFAULT_COMPANION_PREFERENCES,
  describeCompanionBinding,
  extractCompanionBindings,
  extractCompanionPreferences,
  extractCompanionProfileSummary,
  isCompanionSpecies,
  parseCompanionBinding,
  removeCompanionBinding,
  stepCompanionVoiceRate,
  upsertCompanionBinding,
  validateCompanionBindingForm,
  validateCompanionVoiceRateInput,
  type CompanionAgentBinding,
  type CompanionBindingFormValues,
} from './companion-settings';

const FULL_BINDING: CompanionAgentBinding = {
  species: 'owl',
  displayName: '  夜班猫头鹰  ',
  behaviorTone: 'supportive',
  injectionMode: 'always',
  verbosity: 'minimal',
  themeVariant: 'playful',
  voiceOutputMode: 'important_only',
  voiceRate: 1.25,
  voiceVariant: 'calm',
};

describe('extractCompanionPreferences', () => {
  it('完整偏好逐字段保留', () => {
    expect(
      extractCompanionPreferences({
        enabled: false,
        muted: true,
        reducedMotion: true,
        verbosity: 'minimal',
        injectionMode: 'always',
        themeVariant: 'playful',
        voiceOutputEnabled: true,
        voiceOutputMode: 'important_only',
        voiceRate: 1.5,
        voiceVariant: 'bright',
      }),
    ).toEqual({
      enabled: false,
      muted: true,
      reducedMotion: true,
      verbosity: 'minimal',
      injectionMode: 'always',
      themeVariant: 'playful',
      voiceOutputEnabled: true,
      voiceOutputMode: 'important_only',
      voiceRate: 1.5,
      voiceVariant: 'bright',
    });
  });

  it('缺失响应与非法字段回落到 gateway 默认值', () => {
    expect(extractCompanionPreferences(null)).toEqual(DEFAULT_COMPANION_PREFERENCES);
    expect(extractCompanionPreferences({})).toEqual(DEFAULT_COMPANION_PREFERENCES);
    expect(
      extractCompanionPreferences({
        enabled: 'false',
        muted: 1,
        reducedMotion: null,
        verbosity: 'verbose',
        injectionMode: 'sometimes',
        themeVariant: 'neon',
        voiceOutputEnabled: 'yes',
        voiceOutputMode: 'loud',
        voiceRate: 4,
        voiceVariant: 'robot',
      }),
    ).toEqual(DEFAULT_COMPANION_PREFERENCES);
  });

  it('语速只接受 0.50–2.00 范围内的数字', () => {
    expect(extractCompanionPreferences({ voiceRate: 0.5 }).voiceRate).toBe(0.5);
    expect(extractCompanionPreferences({ voiceRate: 2 }).voiceRate).toBe(2);
    expect(extractCompanionPreferences({ voiceRate: 0.49 }).voiceRate).toBe(
      COMPANION_VOICE_RATE_DEFAULT,
    );
    expect(extractCompanionPreferences({ voiceRate: 2.01 }).voiceRate).toBe(
      COMPANION_VOICE_RATE_DEFAULT,
    );
    expect(extractCompanionPreferences({ voiceRate: Number.NaN }).voiceRate).toBe(
      COMPANION_VOICE_RATE_DEFAULT,
    );
    expect(extractCompanionPreferences({ voiceRate: '1.2' }).voiceRate).toBe(
      COMPANION_VOICE_RATE_DEFAULT,
    );
  });
});

describe('parseCompanionBinding / extractCompanionBindings', () => {
  it('解析完整绑定并 trim displayName', () => {
    expect(parseCompanionBinding(FULL_BINDING)).toEqual({
      ...FULL_BINDING,
      displayName: '夜班猫头鹰',
    });
  });

  it('species 必填且必须命中枚举', () => {
    expect(parseCompanionBinding({ displayName: 'x' })).toBeNull();
    expect(parseCompanionBinding({ species: 'unicorn' })).toBeNull();
    expect(parseCompanionBinding(null)).toBeNull();
    expect(parseCompanionBinding({ species: 'chonk' })).toEqual({ species: 'chonk' });
    expect(isCompanionSpecies('axolotl')).toBe(true);
    expect(isCompanionSpecies('unicorn')).toBe(false);
    expect(COMPANION_SPECIES_LABELS.axolotl).toBe('六角恐龙');
  });

  it('非法可选字段被丢弃，不使整条绑定失效', () => {
    expect(
      parseCompanionBinding({
        species: 'cat',
        displayName: '   ',
        behaviorTone: 'angry',
        injectionMode: 1,
        verbosity: 'huge',
        themeVariant: 'neon',
        voiceOutputMode: 'loud',
        voiceRate: 9,
        voiceVariant: 'robot',
      }),
    ).toEqual({ species: 'cat' });
    expect(parseCompanionBinding({ species: 'cat', displayName: 'x'.repeat(41) })).toEqual({
      species: 'cat',
    });
  });

  it('提取绑定表时 trim agentId 键、跳过空键与非法项', () => {
    expect(
      extractCompanionBindings({
        ' agent-1 ': { species: 'duck', voiceRate: 1.1 },
        '': { species: 'cat' },
        '   ': { species: 'cat' },
        broken: { species: 'unicorn' },
        'agent-2': FULL_BINDING,
      }),
    ).toEqual({
      'agent-1': { species: 'duck', voiceRate: 1.1 },
      'agent-2': { ...FULL_BINDING, displayName: '夜班猫头鹰' },
    });
    expect(extractCompanionBindings(null)).toEqual({});
    expect(extractCompanionBindings([])).toEqual({});
  });

  it('读取只读档案摘要', () => {
    expect(
      extractCompanionProfileSummary({
        name: '雾灯',
        species: '小鸭',
        archetype: '低打扰观察员',
        note: '轻声陪跑',
        rarityStars: '★★',
        traits: ['低打扰', 42, '看输入'],
      }),
    ).toEqual({
      name: '雾灯',
      species: '小鸭',
      archetype: '低打扰观察员',
      note: '轻声陪跑',
      rarityStars: '★★',
      traits: ['低打扰', '看输入'],
    });
    expect(extractCompanionProfileSummary(null)).toBeNull();
    expect(extractCompanionProfileSummary({})).toBeNull();
  });
});

describe('voiceRate validation and stepping', () => {
  it('校验偏好语速输入框范围', () => {
    expect(validateCompanionVoiceRateInput(' 1.02 ')).toEqual({ ok: true, value: 1.02 });
    expect(validateCompanionVoiceRateInput('0.5')).toEqual({ ok: true, value: 0.5 });
    expect(validateCompanionVoiceRateInput('2')).toEqual({ ok: true, value: 2 });
    expect(validateCompanionVoiceRateInput('')).toEqual({ ok: false, error: '请输入语速' });
    expect(validateCompanionVoiceRateInput('   ')).toEqual({ ok: false, error: '请输入语速' });
    expect(validateCompanionVoiceRateInput('abc')).toEqual({
      ok: false,
      error: '语速必须是数字',
    });
    expect(validateCompanionVoiceRateInput('0.49')).toEqual({
      ok: false,
      error: '语速必须在 0.50 到 2.00 之间',
    });
    expect(validateCompanionVoiceRateInput('2.01')).toEqual({
      ok: false,
      error: '语速必须在 0.50 到 2.00 之间',
    });
  });

  it('步进按 0.05 四舍五入并在边界钳制', () => {
    expect(stepCompanionVoiceRate(1.02, 0.05)).toBe(1.07);
    expect(stepCompanionVoiceRate(1.02, -0.05)).toBe(0.97);
    expect(stepCompanionVoiceRate(0.5, -0.05)).toBe(COMPANION_VOICE_RATE_MIN);
    expect(stepCompanionVoiceRate(2, 0.05)).toBe(COMPANION_VOICE_RATE_MAX);
    expect(stepCompanionVoiceRate(Number.NaN, 0.05)).toBe(1.07);
    expect(clampCompanionVoiceRate(Number.POSITIVE_INFINITY)).toBe(COMPANION_VOICE_RATE_DEFAULT);
    expect(clampCompanionVoiceRate(1.234)).toBe(1.23);
  });
});

describe('binding form build / validate', () => {
  it('新建表单使用 duck 默认且覆盖项全为空', () => {
    expect(createCompanionBindingForm()).toEqual({
      agentId: '',
      species: 'duck',
      displayName: '',
      behaviorTone: '',
      injectionMode: '',
      verbosity: '',
      themeVariant: '',
      voiceOutputMode: '',
      voiceRateInput: '',
      voiceVariant: '',
    });
  });

  it('编辑表单从已有绑定回填', () => {
    expect(createCompanionBindingForm('agent-2', FULL_BINDING)).toEqual({
      agentId: 'agent-2',
      species: 'owl',
      displayName: '  夜班猫头鹰  ',
      behaviorTone: 'supportive',
      injectionMode: 'always',
      verbosity: 'minimal',
      themeVariant: 'playful',
      voiceOutputMode: 'important_only',
      voiceRateInput: '1.25',
      voiceVariant: 'calm',
    });
  });

  it('最小有效表单只输出 species，并 trim agentId', () => {
    const values: CompanionBindingFormValues = {
      ...createCompanionBindingForm(),
      agentId: '  agent-1  ',
      species: 'ghost',
    };
    expect(validateCompanionBindingForm(values)).toEqual({
      ok: true,
      payload: {
        agentId: 'agent-1',
        binding: { species: 'ghost' },
      },
    });
  });

  it('合法完整表单输出全部覆盖项并 trim displayName', () => {
    const values: CompanionBindingFormValues = {
      agentId: 'agent-2',
      species: 'owl',
      displayName: '  夜班猫头鹰  ',
      behaviorTone: 'supportive',
      injectionMode: 'always',
      verbosity: 'minimal',
      themeVariant: 'playful',
      voiceOutputMode: 'important_only',
      voiceRateInput: ' 1.25 ',
      voiceVariant: 'calm',
    };
    expect(validateCompanionBindingForm(values)).toEqual({
      ok: true,
      payload: {
        agentId: 'agent-2',
        binding: {
          species: 'owl',
          displayName: '夜班猫头鹰',
          behaviorTone: 'supportive',
          injectionMode: 'always',
          verbosity: 'minimal',
          themeVariant: 'playful',
          voiceOutputMode: 'important_only',
          voiceRate: 1.25,
          voiceVariant: 'calm',
        },
      },
    });
  });

  it('校验必填、长度与枚举/语速范围', () => {
    const base = { ...createCompanionBindingForm(), agentId: 'agent-1', species: 'duck' as const };

    expect(validateCompanionBindingForm({ ...base, agentId: '   ' })).toEqual({
      ok: false,
      error: '请填写 Agent ID',
    });
    expect(validateCompanionBindingForm({ ...base, agentId: 'a'.repeat(121) })).toEqual({
      ok: false,
      error: 'Agent ID 最多 120 个字符',
    });
    expect(
      validateCompanionBindingForm({
        ...base,
        species: 'unicorn' as CompanionBindingFormValues['species'],
      }),
    ).toEqual({ ok: false, error: '请选择有效的物种' });
    expect(validateCompanionBindingForm({ ...base, displayName: 'a'.repeat(41) })).toEqual({
      ok: false,
      error: '显示名称最多 40 个字符',
    });
    expect(
      validateCompanionBindingForm({
        ...base,
        behaviorTone: 'angry' as CompanionBindingFormValues['behaviorTone'],
      }),
    ).toEqual({ ok: false, error: '行为语气无效' });
    expect(
      validateCompanionBindingForm({
        ...base,
        injectionMode: 'sometimes' as CompanionBindingFormValues['injectionMode'],
      }),
    ).toEqual({ ok: false, error: '注入策略无效' });
    expect(validateCompanionBindingForm({ ...base, voiceRateInput: 'loud' })).toEqual({
      ok: false,
      error: '语速覆盖必须是数字',
    });
    expect(validateCompanionBindingForm({ ...base, voiceRateInput: '0.49' })).toEqual({
      ok: false,
      error: '语速覆盖必须在 0.50 到 2.00 之间',
    });
    expect(validateCompanionBindingForm({ ...base, voiceRateInput: '2.01' })).toEqual({
      ok: false,
      error: '语速覆盖必须在 0.50 到 2.00 之间',
    });
    expect(validateCompanionBindingForm({ ...base, voiceRateInput: '0.5' })).toEqual({
      ok: true,
      payload: { agentId: 'agent-1', binding: { species: 'duck', voiceRate: 0.5 } },
    });
    expect(validateCompanionBindingForm({ ...base, voiceRateInput: '2' })).toEqual({
      ok: true,
      payload: { agentId: 'agent-1', binding: { species: 'duck', voiceRate: 2 } },
    });
  });

  it('空 displayName 不写入可选字段', () => {
    expect(
      validateCompanionBindingForm({
        ...createCompanionBindingForm(),
        agentId: 'agent-1',
        species: 'duck',
        displayName: '   ',
      }),
    ).toEqual({
      ok: true,
      payload: { agentId: 'agent-1', binding: { species: 'duck' } },
    });
  });
});

describe('full-map binding mutations', () => {
  const initial: Record<string, CompanionAgentBinding> = {
    'agent-1': { species: 'duck', displayName: '一号' },
    'agent-2': { species: 'cat', voiceRate: 1.1 },
  };

  it('upsert 保留其它绑定并返回完整新表，不修改入参', () => {
    const next = upsertCompanionBinding(initial, ' agent-2 ', {
      species: 'dragon',
      themeVariant: 'playful',
    });
    expect(next).toEqual({
      'agent-1': { species: 'duck', displayName: '一号' },
      'agent-2': { species: 'dragon', themeVariant: 'playful' },
    });
    expect(initial['agent-2']).toEqual({ species: 'cat', voiceRate: 1.1 });

    expect(
      upsertCompanionBinding(initial, 'agent-3', { species: 'robot', voiceRate: 1.5 }),
    ).toEqual({
      ...initial,
      'agent-3': { species: 'robot', voiceRate: 1.5 },
    });
  });

  it('upsert 忽略空 agentId 与非法绑定', () => {
    expect(upsertCompanionBinding(initial, '   ', { species: 'duck' })).toEqual(initial);
    expect(
      upsertCompanionBinding(initial, 'agent-x', {
        species: 'unicorn' as CompanionAgentBinding['species'],
      }),
    ).toEqual(initial);
  });

  it('remove 返回移除后的完整表，不修改入参', () => {
    const next = removeCompanionBinding(initial, ' agent-1 ');
    expect(next).toEqual({ 'agent-2': { species: 'cat', voiceRate: 1.1 } });
    expect(initial).toHaveProperty('agent-1');
    expect(removeCompanionBinding(initial, '')).toEqual(initial);
    expect(removeCompanionBinding(initial, 'missing')).toEqual(initial);
  });
});

describe('buildCompanionPutPayload', () => {
  it('只带 preferences 时不发送 bindings（避免整包清空）', () => {
    expect(buildCompanionPutPayload({ preferences: { muted: true } })).toEqual({
      preferences: { muted: true },
    });
  });

  it('只带 bindings 时保留完整绑定表且不发送 preferences', () => {
    const bindings = {
      'agent-1': { species: 'duck' as const },
      'agent-2': { species: 'owl' as const, behaviorTone: 'focused' as const },
    };
    const payload = buildCompanionPutPayload({ bindings });
    expect(payload).toEqual({ bindings });
    expect(payload).not.toHaveProperty('preferences');
    expect(payload.bindings).not.toBe(bindings);
  });

  it('同时提交 preferences 与 bindings 时两者都保留为副本', () => {
    const preferences = { injectionMode: 'always' as const, voiceRate: 1.2 };
    const bindings = { 'agent-1': { species: 'duck' as const } };
    const payload = buildCompanionPutPayload({ preferences, bindings });
    expect(payload).toEqual({ preferences, bindings });
    expect(payload.preferences).not.toBe(preferences);
    expect(buildCompanionPutPayload({})).toEqual({});
  });
});

describe('describeCompanionBinding', () => {
  it('展示全部字段并在缺失覆盖项时显示继承全局', () => {
    const description = describeCompanionBinding(FULL_BINDING);
    expect(description).toContain('物种 猫头鹰（owl）');
    expect(description).toContain('显示名 夜班猫头鹰');
    expect(description).toContain(COMPANION_INJECTION_MODE_LABELS.always);
    expect(description).toContain(COMPANION_BEHAVIOR_TONE_LABELS.supportive);
    expect(description).toContain(COMPANION_VOICE_OUTPUT_MODE_LABELS.important_only);
    expect(description).toContain(COMPANION_VOICE_VARIANT_LABELS.calm);
    expect(description).toContain('1.25x');

    const minimal = describeCompanionBinding({ species: 'duck' });
    expect(minimal).toContain('物种 小鸭（duck）');
    expect(minimal).toContain('显示名 默认');
    expect(minimal).toContain('继承全局');
  });
});
