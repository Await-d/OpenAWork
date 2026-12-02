/**
 * `RunCodeJsonResult` —— 结论为 JSON 时的渲染入口。
 *
 * ## 为什么是转发而不是实现
 *
 * 形状增强（表格 / 行卡 / 路径 / 指标 / 原始 JSON 切换）实现在 `json-view.tsx` 的
 * `RunCodeJsonView` 里，那里同时被 `run-code-tool-call-card.tsx` 直接引用。两份实现
 * 并存会立刻分叉：改了工具栏的一边、另一边不动，同一条结论在两个入口里长得不一样。
 *
 * 所以这里只做**改名转发**：调用点用哪个名字是历史差异，实现只有一份。
 */
export { RunCodeJsonView as RunCodeJsonResult } from './json-view.js';
