# Team Conversation · Unified Mainline Prototype

这是在四种展示模式之后的下一版交互方向：**日常协作只有一条主会话**，角色、阶段、交接和依据都作为就地上下文展开。

## 体验目标

用一个真实场景验证：

1. 中途加入会话后，立刻知道当前目标、负责人和卡点；
2. 查看苏澄的工作上下文，不离开主会话；
3. 看到她交给陈默的条件与上游依据；
4. 选择发送对象并发言，发送后仍回到团队主线。

## 打开

直接打开 `demo/team-conversation-unified/index.html`，或运行：

```bash
python3 -m http.server 4173 --directory .
```

## 这版刻意删除

- 日常用户不需要理解的 `00 / A / B / C` 一级模式切换；
- “角色工作台”里自动把查看对象变成发送对象的耦合；
- 为了看阶段进度而离开主会话的独立视图。

## 文件

- `index.html`：单一主会话场景
- `styles.css`：Nebula Dark 视觉与响应式布局
- `app.js`：抽屉、发送对象、发言与键盘交互
- `verify.mjs`：关键任务流程验证
