/**
 * 紧凑无障碍快照与元素引用（借鉴 agent-browser / IDE BrowserSnapshot 的 ref 工作流）。
 *
 * 传统 CSS selector 方案要求模型先读整页 HTML、再猜选择器；
 * 这里把 CDP `Accessibility.getFullAXTree` 压成带 `@eN` 引用的紧凑树，
 * 模型只需一次快照即可直接 `@eN` 点击/输入，引用表留在运行时内部。
 *
 * 本模块保持纯函数，不依赖 Playwright，便于独立单测。
 */

export interface CdpA11yValueLike {
  readonly value?: unknown;
}

export interface CdpA11yPropertyLike {
  readonly name: string;
  readonly value?: CdpA11yValueLike;
}

export interface CdpA11yNodeInput {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: CdpA11yValueLike;
  readonly name?: CdpA11yValueLike;
  readonly value?: CdpA11yValueLike;
  readonly description?: CdpA11yValueLike;
  readonly backendDOMNodeId?: number;
  readonly parentId?: string;
  readonly childIds?: readonly string[];
  readonly properties?: readonly CdpA11yPropertyLike[];
}

export interface BrowserA11yRefEntry {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly backendDOMNodeId: number | null;
}

export interface BrowserA11yCompactSnapshot {
  readonly text: string;
  readonly refs: readonly BrowserA11yRefEntry[];
  readonly nodeCount: number;
  readonly truncated: boolean;
}

export interface BuildA11ySnapshotOptions {
  readonly maxNodes?: number;
  readonly maxDepth?: number;
}

const DEFAULT_MAX_NODES = 300;
const MAX_ALLOWED_NODES = 1000;
const DEFAULT_MAX_DEPTH = 16;

/** 纯排版/文本节点不单独给引用，避免噪音与 token 浪费。 */
const NON_REF_ROLES = new Set([
  'RootWebArea',
  'WebArea',
  'StaticText',
  'InlineTextBox',
  'LineBreak',
  'generic',
  'none',
  'paragraph',
  'list',
  'listitem',
  'section',
  'document',
  'group',
  'presentation',
  'block',
  'layout',
  'text',
]);

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'heading',
  'img',
  'progressbar',
  'dialog',
  'alertdialog',
]);

function readString(value: CdpA11yValueLike | undefined): string {
  return typeof value?.value === 'string' ? value.value : '';
}

function readProperties(node: CdpA11yNodeInput): Map<string, unknown> {
  const properties = new Map<string, unknown>();
  for (const property of node.properties ?? []) {
    properties.set(property.name, property.value?.value);
  }
  return properties;
}

function shouldAssignRef(
  role: string,
  name: string,
  backendDOMNodeId: number | undefined,
): boolean {
  if (NON_REF_ROLES.has(role)) {
    return false;
  }
  if (backendDOMNodeId === undefined || backendDOMNodeId <= 0) {
    return false;
  }
  return name.length > 0 || INTERACTIVE_ROLES.has(role);
}

function formatSnapshotLine(
  depth: number,
  role: string,
  name: string,
  ref: string | null,
  properties: Map<string, unknown>,
): string {
  const indent = '  '.repeat(depth);
  const parts: string[] = [];
  if (ref) parts.push(ref);
  parts.push(`[${role}]`);

  const flags: string[] = [];
  if (properties.get('disabled') === true) flags.push('disabled');
  if (properties.get('focused') === true) flags.push('focused');
  if (properties.get('checked') === true) flags.push('checked');
  if (properties.get('expanded') === true) flags.push('expanded');
  if (flags.length > 0) parts.push(`(${flags.join(', ')})`);

  if (name.length > 0) {
    const escaped = name.replace(/"/g, '\\"').replace(/\s+/g, ' ').slice(0, 120);
    parts.push(`"${escaped}"`);
  }
  return `${indent}${parts.join(' ')}`;
}

/**
 * 将 CDP 无障碍树节点数组压成紧凑文本 + 内部引用表。
 *
 * - `ignored` 节点本身不输出，但其子节点会被提升到父级，避免漏掉真实控件；
 * - 达到 `maxNodes` 或 `maxDepth` 时停止并标记 `truncated`；
 * - 引用按 `@e1`、`@e2` 递增，每次快照独立编号，调用方需以 generation 判定失效。
 */
export function buildCompactA11ySnapshot(
  nodes: readonly CdpA11yNodeInput[],
  options: BuildA11ySnapshotOptions = {},
): BrowserA11yCompactSnapshot {
  const maxNodes = Math.min(
    MAX_ALLOWED_NODES,
    Math.max(1, Math.trunc(options.maxNodes ?? DEFAULT_MAX_NODES)),
  );
  const maxDepth = Math.max(1, Math.trunc(options.maxDepth ?? DEFAULT_MAX_DEPTH));

  if (nodes.length === 0) {
    return { text: '', refs: [], nodeCount: 0, truncated: false };
  }

  const byId = new Map<string, CdpA11yNodeInput>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
  }

  const root =
    nodes.find((node) => {
      const role = readString(node.role);
      return role === 'RootWebArea' || role === 'WebArea';
    }) ??
    nodes.find((node) => !node.parentId) ??
    nodes[0];
  if (!root) {
    return { text: '', refs: [], nodeCount: 0, truncated: false };
  }

  const childrenByParent = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.childIds) {
      childrenByParent.set(node.nodeId, [...node.childIds]);
    }
    if (node.parentId) {
      const siblings = childrenByParent.get(node.parentId) ?? [];
      if (!siblings.includes(node.nodeId)) {
        siblings.push(node.nodeId);
      }
      childrenByParent.set(node.parentId, siblings);
    }
  }

  const refs: BrowserA11yRefEntry[] = [];
  const lines: string[] = [];
  const seen = new Set<string>();
  let emitted = 0;
  let truncated = false;

  const visit = (nodeId: string, depth: number): void => {
    if (truncated || emitted >= maxNodes || depth > maxDepth || seen.has(nodeId)) {
      if (emitted >= maxNodes || depth > maxDepth) truncated = true;
      return;
    }
    const node = byId.get(nodeId);
    if (!node) return;
    seen.add(nodeId);

    const role = readString(node.role) || 'generic';
    const name = readString(node.name).replace(/\s+/g, ' ').trim();
    const children = childrenByParent.get(nodeId) ?? [];

    if (node.ignored === true) {
      for (const childId of children) {
        visit(childId, depth);
      }
      return;
    }

    const backendDOMNodeId =
      typeof node.backendDOMNodeId === 'number' && node.backendDOMNodeId > 0
        ? node.backendDOMNodeId
        : null;
    let ref: string | null = null;
    if (shouldAssignRef(role, name, backendDOMNodeId ?? undefined)) {
      ref = `@e${refs.length + 1}`;
      refs.push({ ref, role, name, backendDOMNodeId });
    }

    lines.push(formatSnapshotLine(depth, role, name, ref, readProperties(node)));
    emitted += 1;

    for (const childId of children) {
      visit(childId, depth + 1);
      if (truncated) break;
    }
  };

  visit(root.nodeId, 0);
  return {
    text: lines.join('\n'),
    refs,
    nodeCount: emitted,
    truncated,
  };
}

/** 校验元素引用格式；非法格式直接报错，避免把 `@e1` 误当 CSS 选择器。 */
export function parseA11yRef(ref: string): number {
  const match = /^@e([1-9]\d*)$/.exec(ref);
  if (!match) {
    throw new Error(`无效的元素引用：${ref}，应为 @e1 / @e2 形式`);
  }
  return Number(match[1]);
}

export interface A11yRefEntry {
  readonly generation: number;
  readonly backendDOMNodeId: number;
  selector?: string;
}

/**
 * `@eN` 引用表：每次快照/导航/切页递增 generation，旧引用一律失效。
 *
 * 解析出的稳定 CSS 选择器按引用缓存，避免同一代引用反复触发 CDP 解析。
 */
export class A11yRefStore {
  private generation = 0;
  private readonly refs = new Map<string, A11yRefEntry>();

  get currentGeneration(): number {
    return this.generation;
  }

  invalidate(): void {
    this.generation += 1;
    this.refs.clear();
  }

  replace(entries: readonly BrowserA11yRefEntry[]): number {
    this.invalidate();
    for (const entry of entries) {
      if (entry.backendDOMNodeId !== null) {
        this.refs.set(entry.ref, {
          generation: this.generation,
          backendDOMNodeId: entry.backendDOMNodeId,
        });
      }
    }
    return this.generation;
  }

  get(ref: string): A11yRefEntry | undefined {
    parseA11yRef(ref);
    const entry = this.refs.get(ref);
    return entry && entry.generation === this.generation ? entry : undefined;
  }
}

/** 供 `Runtime.callFunctionOn` 使用的自包含函数：为 DOM 元素计算稳定唯一 CSS 选择器。 */
export const UNIQUE_SELECTOR_FUNCTION = `function () {
  if (!(this instanceof Element)) return null;
  if (this.id) {
    var escapedId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(this.id) : this.id;
    var idSelector = '#' + escapedId;
    if (document.querySelectorAll(idSelector).length === 1) return idSelector;
  }
  var parts = [];
  var current = this;
  while (current && current.nodeType === 1 && current.tagName !== 'HTML') {
    var tag = current.tagName.toLowerCase();
    var parent = current.parentElement;
    if (!parent) { parts.unshift(tag); break; }
    var index = 1;
    for (var sibling = current.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.tagName === current.tagName) index += 1;
    }
    parts.unshift(tag + ':nth-of-type(' + index + ')');
    current = parent;
  }
  var selector = parts.join(' > ');
  try {
    return document.querySelectorAll(selector).length === 1 ? selector : null;
  } catch (_error) {
    return null;
  }
}`;
