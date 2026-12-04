# 插件界面挂件（openawork.ui.overlays）

插件可以在自己的 `package.json` 里声明**界面挂件**：一张随会话状态切换的图片 / 视频 / 雪碧图，固定悬浮在工作台角落，可拖拽。

**它不是「插件前端运行时」**。插件不能注入 JS、不能访问 DOM、不能读 token —— 前端只解释描述符并按白名单加载素材。这是刻意的设计边界：插件来自 GitHub，给它任意前端执行权等于把整个页面交给它。

## 快速开始

```bash
# 1. 装示例插件（示例在 demo/plugin-pet）
curl -X POST http://localhost:3000/plugins/install \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"path":"/abs/path/to/demo/plugin-pet"}'

# 2. 看投影结果（前端就是消费这个）
curl http://localhost:3000/plugins/ui -H "Authorization: Bearer $TOKEN"
```

挂件出现在右下角。开始对话后会从 `idle` 切到 `thinking`，等待审批 / 回答时切 `waiting`，上一轮失败时切 `error`。

## 插件市场从哪来

市场页（**设置 → 插件 → 第三方插件**）的「可安装」列表由**插件源**聚合：每条源是一个公开 GitHub 仓库，仓库根目录放一份 `openawork-plugins.json` 声明它提供哪些插件。

**首次打开时不是空的**：源表为空会自动播种一条内置源（本仓库 `Await-d/OpenAWork`），指向仓库里的示例插件。换成自己的源有两种方式：

- **界面**：同一页的「添加来源」填 `owner/repo`（可带 `@ref`）；
- **环境变量**（部署方预置，优先级高于内置常量）：

  ```bash
  # 逗号分隔的 owner/repo，可带 @ref 固定分支 / tag
  OPENAWORK_PLUGIN_MARKET_SOURCES=acme/plugins,acme/other@v1
  ```

三条行为约定：

- 环境变量**全部条目非法时回落到内置常量**——写错一个变量名不该让市场变成空的；单条非法只跳过那一条。
- 播种只在「一条源都没有」时发生，且进程内只检查一次。用户自己加过源就不会被内置源打扰。
- 播种失败（表缺失 / 单条仓库名非法）只跳过，**不会**让 `GET /plugin-sources` 变成 500——它是读路径。

## 声明格式

`package.json` 顶层加 `openawork.ui.overlays`：

```json
{
  "openawork": {
    "ui": {
      "overlays": [
        {
          "id": "pet",
          "label": "示例宠物",
          "kind": "image",
          "anchor": "bottom-right",
          "size": { "width": 96, "height": 96 },
          "interaction": { "draggable": true, "clickBubble": false },
          "states": {
            "idle": { "src": "assets/idle.png" },
            "thinking": { "src": "assets/thinking.png" }
          }
        }
      ]
    }
  }
}
```

| 字段                      | 必填 | 约束                                                                |
| ------------------------- | ---- | ------------------------------------------------------------------- |
| `id`                      | ✅   | `^[a-z0-9][a-z0-9-]{0,31}$`；同一插件内唯一                         |
| `label`                   | —    | 1–64 字符，作 `alt` / tooltip                                       |
| `kind`                    | —    | `video` \| `sprite` \| `image`，默认 `image`                        |
| `anchor`                  | —    | `bottom-right`（默认）\| `bottom-left` \| `top-right` \| `top-left` |
| `size`                    | —    | `{ width, height }`，各夹取到 `[64, 320]`，默认 160                 |
| `interaction.draggable`   | —    | 默认 `false`                                                        |
| `interaction.clickBubble` | —    | 默认 `false`（当前未接线，预留）                                    |
| `states`                  | ✅   | 状态名 → `{ src, loop?, frames? }`，最多 3 个 overlay               |

`states` 的键是**标准状态名**（不是任意字符串）：

| 状态       | 语义                    | 优先级    |
| ---------- | ----------------------- | --------- |
| `waiting`  | 有会话在等审批 / 等回答 | 1（最高） |
| `thinking` | 有会话在跑              | 2         |
| `error`    | 上一轮以 `error` 收尾   | 3         |
| `idle`     | 其它一切                | 4         |

**缺状态是合法的**：只声明 `idle` 就一直显示它；声明了 `waiting` 却没声明 `thinking` 时，运行中会回落到 `idle`。回落顺序是「目标状态 → idle → 任意已加载状态」。

## 素材规则

- 路径**相对插件根目录**，不许绝对路径、不许含 `..`、不许 NUL 字节。
- 扩展名白名单：`.png` `.jpg` `.jpeg` `.gif` `.webp` `.mp4` `.webm`。
  **`.svg` / `.html` / `.js` 一律拒绝** —— SVG 能带脚本，而素材会被渲染进主页面。
- 单文件上限 8 MiB；服务端按 `realpath` 校验，符号链接逃逸会被拒。
- `sprite` 用 `frames` 指定横向帧数（1–240），前端按 `steps()` 逐帧播放，帧率约 8fps。

## 状态怎么来的

前端**不轮询**，读的是已有的事件通道：

- `session.state.changed`（网关的会话运行态广播）→ `thinking` / `idle`
- 待处理交互快照（审批 / 提问）→ `waiting`
- 上一轮结果（`lastTurnStatus === 'error'`）→ `error`

任一优先级更高的状态成立就显示它，全部不成立显示 `idle`。所以挂件表达的是**全局最紧急的那件事**，不是「当前页面这个会话」——用户在别的页面也能看到有会话卡在等审批。

## 关掉某个挂件

**设置 → 插件 → 第三方插件**，每个插件行底部会列出它声明的挂件，逐个勾选即可。

- 偏好是**本机**的（`localStorage['openawork:plugin-overlays:disabled']`），换设备不同步。
- 关闭只影响**显示**：插件本体仍然运行，它的工具照常可用。想连工具一起关，用同一行的「停用」。
- 插件被停用后它的挂件会从该列表里消失（`/plugins/ui` 只聚合已启用插件的描述符），重新启用后恢复原有勾选。

## 安全与边界

| 项                   | 结论                                                        |
| -------------------- | ----------------------------------------------------------- |
| 插件执行前端代码     | ❌ 不支持，也不打算支持                                     |
| 素材带 token         | ❌ 前端先取 Blob 再转 object URL，token 不进 URL / 日志     |
| 素材跨插件读取       | ❌ 路由按 `installId` 隔离，`realpath` 必须落在该插件目录内 |
| 卸载后残留           | ❌ 卸载即从注册表移除，`/plugins/ui` 不再返回               |
| 插件激活失败影响挂件 | 只 warn，不阻断插件本体激活                                 |
| 用户无法关闭         | ❌ 可逐个关闭（见上节），不需要卸载插件                     |

## 已知限制

- `tool` 态暂不产出（工具执行中的差异化表现留待后续）。
- 挂件是**全局**的：没有「只在某个工作区显示」的声明维度。
- **素材换了要刷新页面**：网关对素材响应发 `no-cache` + ETag，但前端拿到后按 URL 缓存在内存里（`assetCache`），命中就不再发请求——ETag 无从生效。插件作者原地替换同名素材后，用户需刷新才能看到新图。不按「描述符变化就清空」修：描述符在插件增删 / 启停 / 任何一次 `GET /plugins/ui` 变化时都会换新对象，清空等于让所有挂件的素材反复重下。
- `<768px` 不渲染（会遮挡输入框）；`prefers-reduced-motion` 下视频不自动播放、雪碧图只显示首帧。
- 位置存在 `localStorage`，换设备不同步。
