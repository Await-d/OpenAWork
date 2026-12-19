# 工作区组合版原型

这是在三种骨架选择后的组合方向：

- 以「指挥台」承载项目和任务切换；
- 当前任务默认用「沉浸工作区」，右侧详情初始收起；
- 多 Agent 对比不是单独一级页面，而是通过任务内的执行状态、Diff/审查入口和右侧详情进入；
- 任务列表、主会话、Agent session、代码改动和任务状态放在一个工作区中。

点击标题栏的详情图标打开侧栏；任务、Agent、产物和“需要你”卡片均可打开任务内抽屉。三种工作区页面按钮、模拟状态、待办处理、发送对象及消息输入均可交互。

打开 `demo/workspace-layout-refinement/index.html`。验证运行：

```bash
node demo/workspace-layout-refinement/verify.mjs
```

本原型是布局/交互演示，不连接真实任务、Agent、Git worktree 或文件。
