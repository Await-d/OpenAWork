/**
 * 示例插件本体。
 *
 * **必须是 default export**：加载器只认两种形状——
 *   - V2：`export default { id, activate }`（对象定义）；
 *   - V1：`export default function () { return { ...hooks } }`（工厂）。
 * 命名导出（`export function apply()`）会被判成 `no default export`，
 * 而且失败**不会进入 tracked**，表现为「安装成功但 plugin 为 null、
 * `/plugins/ui` 一直为空」——排查时容易误以为是界面挂件那层的问题。
 *
 * 界面挂件是**声明式**的：只写在 `package.json` 的 `openawork.ui.overlays` 里，
 * 网关读出来投影给前端，前端按描述符渲染素材。本文件不参与渲染，也不提供任何
 * 前端可执行代码——插件无法把 JS 注入宿主页面（这是刻意设计，不是缺失）。
 */

export default function plugin() {
  return {
    dispose() {
      // 示例没有需要释放的资源。
    },
  };
}
