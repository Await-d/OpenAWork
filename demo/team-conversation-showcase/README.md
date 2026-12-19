# Team Conversation · View Study Showcase

编辑型展示页：把团队会话视图重构的四个方向，做成接近热门产品发布页的浏览体验。

## 打开方式

直接用浏览器打开：

```
demo/team-conversation-showcase/index.html
```

展示页直接把上一版交互原型的样式与脚本挂载进内联容器 `#app`（**不再使用 iframe**，避免本地预览或沙箱环境拦截嵌套页面）：

```
../team-conversation-redesign/styles.css
../team-conversation-redesign/app.js
```

不需要构建步骤，也不需要启动服务。

## 页面结构

1. **Hero**：大标题 + 深色方案索引卡 + 产品态浏览器窗口，首屏直接给出实时可交互的团队会话视图。
2. **实时预览 Dock**：在 00 / A / B / C 四个方向间切换；通过原型脚本暴露的 `window.__openAworkTeamDemo.setMode()` 驱动内联应用，不重新加载页面。
3. **Bento 方案画廊**：四张带微缩 UI 的方案卡；点击后切换实时预览并滚动回舞台。现状卡片用低饱和 + 空心编号标记为对照基线。
4. **设计原则**：深色段落，说明减少噪音、渐进披露、任务脉络与视图状态四项取舍。
5. **观察笔记**：把参考来源拆成三条展示/产品观察，并链接到原始页面。
6. **Footer**：回到完整原型或顶部。

## 参考的展示方式

这版不是复刻某个产品，而是借用热门产品常见的展示手法：

- **产品先说话**：Linear 把 issue、chat、code 与 agent work 放进聚焦界面；展示页先给真实产品窗口，再用短文案说明。
  <https://linear.app/>
- **上下文、交接与产出**：OpenAI Workspace agents 强调共享上下文与跨团队交接；Claude Cowork 把任务直接交付成可审阅的 deck / spreadsheet / research。
  <https://openai.com/index/introducing-workspace-agents-in-chatgpt/>  
  <https://www.anthropic.com/product/claude-cowork>
- **安静但清楚**：SaaSUI 的 2026 趋势把 calm design、progressive disclosure、role-based adaptive interfaces、strategic minimalism 作为主要方向。
  <https://www.saasui.design/blog/7-saas-ui-design-trends-2026>

页面里的“暖纸底色 + 深色产品窗口 + 高亮衬线字”也是这个思路：展示本身克制，让产品画面占据主舞台。

## 交互

- 点击顶部索引卡、底部 Dock、Bento 方案卡，都会切换实时预览。
- Dock 与索引卡支持 `←` / `→` 切换方案。
- 内联应用内部仍可操作：切换角色、阶段、卡片展开、发送消息、打开抽屉。
- 点击方案卡会滚动到实时预览；「全屏体验 / 打开完整原型」会在新标签页打开完整 Demo。
- 展示页加载 `team-conversation-redesign` 的 token/组件样式后，再加载自己的展示皮肤；内联应用本身保持原型的暗色视觉。

## 验证

```bash
node demo/team-conversation-showcase/verify.mjs
node demo/team-conversation-redesign/verify.mjs
```

当前结果：

- Showcase：**34 项通过，0 项失败**
- 完整原型：**70 项通过，0 项失败**

验证覆盖方案切换、内联应用联动（含应用内角色切换）、键盘方向键、链接安全属性、响应式断点、CSS 花括号配对与入场可见性。

## 文件

```
demo/team-conversation-showcase/
├── index.html      展示页结构
├── styles.css      编辑型视觉系统 + 微缩 UI + 响应式
├── app.js          方案同步、内联应用联动、键盘导航
├── verify.mjs      jsdom 验证
└── README.md
```
