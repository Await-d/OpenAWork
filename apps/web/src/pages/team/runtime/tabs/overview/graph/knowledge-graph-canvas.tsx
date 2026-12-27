/**
 * 知识图谱 · 画布入口。
 *
 * 默认使用 3d-force-graph 渲染 3D 力导向关系图；WebGL 不可用或 3D 初始化失败时，
 * 自动回退到 G6 分层关系图（`KnowledgeGraphG6Canvas`），保证任何环境都能查看关系。
 */

import { useState, type JSX } from 'react';
import type { KnowledgeGraphCanvasProps } from './knowledge-graph-canvas-types.js';
import { KnowledgeGraph3DCanvas, isWebGLSupported } from './knowledge-graph-3d-canvas.js';
import { KnowledgeGraphG6Canvas } from './knowledge-graph-g6-canvas.js';

export type {
  KnowledgeGraphColorMode,
  KnowledgeGraphLabelDensity,
} from './knowledge-graph-runtime.js';

export function KnowledgeGraphCanvas(props: KnowledgeGraphCanvasProps): JSX.Element {
  const [renderer, setRenderer] = useState<'3d' | 'g6'>(() => (isWebGLSupported() ? '3d' : 'g6'));

  if (renderer === 'g6') {
    return <KnowledgeGraphG6Canvas {...props} />;
  }
  return <KnowledgeGraph3DCanvas {...props} onUnavailable={() => setRenderer('g6')} />;
}
