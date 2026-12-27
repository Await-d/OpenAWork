# Team 3D Studio V2 · 日光协作空间

> OpenAWork team 3D 视图重设计方案与可运行原型：**明亮通透的卡通现代办公室 + 抽象数据舞台**，使用原生 WebGL 1 + 手写 GLSL + 多层 FBO 后处理。单文件 HTML、零外部依赖、无网络请求，直接双击 `index.html` 即可运行。

![preview](./preview.png)

## 版本说明

- **V1**（已废弃）：深色霓虹「环形任务指挥舱」。
- **V2**（当前）：按反馈整体转向 **明亮通透的现代办公 + 卡通风格 + 抽象数据舞台 + 均衡质感**；**相机、动画、输入、FBO 后处理管线与 `TeamStudio` 参数接口全部保留**，只重做场景、材质、配色、光效、UI 主题与文案。
- 本次仍仅交付独立 Demo，未修改 `apps/web` 生产代码；接入建议见第 9.4 节。

## 打开方式

```bash
# 方式一：直接打开（推荐）
open demo/team-3d-view/index.html

# 方式二：任意静态服务器
python3 -m http.server 8765 --directory demo/team-3d-view
# 浏览器访问 http://127.0.0.1:8765/index.html
```

文件清单：

```
demo/team-3d-view/
├── index.html    自包含 Demo（HTML + CSS + 全部手写 GLSL / JS，约 7,950 行 / 252 KB）
├── README.md     本文件：技术分析、方案设计与验证记录
└── preview.png   1440×900 实机截图
```

---

## 1. 改造方向与判断

### 1.1 从现状到 V2

| 阶段        | 特征                                                                                             | 问题 / 结论                                                          |
| ----------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 生产现状    | `OfficeThreeCanvas.tsx` 用 Three.js + `MeshStandardMaterial` 盒体搭办公室，固定俯视角 + 平移缩放 | 木色低模盒体、发光体没有溢光、无后处理参数、无画质档位、相机交互单一 |
| V1 方案     | 原生 WebGL 1 + 深色霓虹指挥舱 + FBO 后处理                                                       | 技术管线与动画成立，但深色赛博方向不符合预期                         |
| **V2 方案** | **日光卡通办公室 + 数据舞台 + 浅色通透 UI + 克制后处理**                                         | 保留 V1 的管线、相机、动画与参数接口，重做视觉表达                   |

### 1.2 V2 设计目标

- **明亮通透**：浅蓝晴空 + 暖橡木露台 + 粉彩家具；UI 改为白色玻璃拟态，不再是深色面板。
- **卡通而非写实**：超椭球（superellipsoid）生成圆润盒体 / 软垫；6 名大头比例卡通成员，独立头 / 身网格、不同发型与配饰、腮红、微笑、眼镜与帽子全部程序化拼装。
- **真实办公 + 抽象数据舞台**：3 个工位、会议角、休息区都按真实办公场景布置；中央是水磨石舞台 + 四段彩色甜甜圈图雕塑 + 指标卡 + 地面虚线数据流，把数据可视化做成场景装置。
- **均衡后处理**：Bloom 强度从 V1 的 0.85 降到 0.35、阈值升到 0.90；色散 / 暗角 / 颗粒全部减半以上；只让吊灯灯泡、平板屏幕和高光产生柔和溢光。
- **保留可用性**：FBO 拓扑、参数 API、快捷键、对比原图、HDR 回退、上下文恢复、响应式与无障碍行为与 V1 一致并重新验证。

---

## 2. 场景与界面设计

### 2.1 场景分区

| 区域     | 位置     | 内容                                                                                                                                               | 成员 / 状态                                                                                |
| -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 工位区   | 左后弧线 | 3 张圆角橡木桌、白色桌腿、抽屉柜、椅子、笔电（粉彩外壳 + 星星贴纸）、马克杯、书堆、小盆栽                                                          | 林知遥（规划层，珊瑚色）、周予安（管控层，淡紫）、何清和（执行层，青绿帽子）— 均「工作中」 |
| 会议角   | 右侧     | 奶油色圆桌、软垫圆凳、平板 / 马克杯 / 笔记本、Sprint 白板画架、浅蓝圆毯                                                                            | 顾南乔（测试层，奶油黄）、苏映雪（执行层，天蓝）— 均「讨论中」                             |
| 休息区   | 左前     | 珊瑚色沙发 + 黄 / 蓝抱枕、熟睡的小猫、鼠尾草绿圆毯、木质茶几、落地灯、大盆栽                                                                       | 陈致远（评审层，鼠尾草绿）— 「休息中」，闭眼、捧杯                                         |
| 数据舞台 | 中央     | 浅色水磨石圆台（粉彩石粒 + 三道嵌环）、悬浮甜甜圈图（珊瑚 / 天蓝 / 奶油黄 / 淡紫四段）、白色珍珠球、3 颗环绕数据珠、半透明玻璃圆盘、6 条虚线数据流 | 4 张指标卡（84% / 32/32 / 98.4% / 2.4M）环绕                                               |
| 环境     | 外围     | 背后拱形落地窗（白色窗框 + 双色窗帘）、3 盏吊灯、环形单柱书架 + 彩书、5 组盆栽、漂浮云朵、粉彩光点                                                 | —                                                                                          |

### 2.2 角色与动画（保留并强化）

每名成员由 `body` 与 `head` 两套独立网格组成：身体原点在座面，头部以颈部为轴心，因此可以分别做身体倾斜 / 摇摆与头部转动 / 点头：

| 姿态           | 身体动画                   | 头部动画                                              | 附加                                     |
| -------------- | -------------------------- | ----------------------------------------------------- | ---------------------------------------- |
| 工作 `work`    | 前倾约 0.07 rad + 轻微起伏 | 低头看屏幕 + 周期点头 + 左右小幅转动                  | 手放在键盘前；笔电 / 杯子 / 绿植细节     |
| 讨论 `discuss` | 身体左右摇摆、轻微前后倾   | 较大幅度转头 + 歪头，基础朝向朝相机偏转（`headTurn`） | 右手抬起做手势                           |
| 休息 `rest`    | 后靠约 -0.12 rad、缓慢呼吸 | 歪头 + 闭眼，基础朝向朝相机偏转                       | 双手捧杯；小猫睡在沙发扶手；Zzz 气泡浮动 |

- 所有角色带一个 `headTurn` 基础偏转，使身体面向桌子 / 工位时，头部仍朝向镜头，默认视角下 6 张脸都可见。
- 甜甜圈雕塑持续绕自身轴旋转（颜色转动）、整体轻微偏航 + 上下浮动；3 颗数据珠沿倾斜轨道公转。
- 6 条地面虚线数据流按状态色（工作天蓝 / 讨论珊瑚橙 / 休息薄荷绿）沿曲线流动；选中成员时增亮。
- 6 张 billboard 卡片（4 指标 + 1 气泡 + 1 Zzz）轻微上下浮动并带 ±0.035 rad 摇摆；白板固定在画架上。
- 粒子、吊灯、植物等环境动画保持轻量；`prefers-reduced-motion` 下关闭自动环绕与开场补间。

### 2.3 浅色 UI 主题

- 面板：白色玻璃拟态（`rgba(255,255,255,.9)` → `.82` + 22px 背景模糊 + 柔和蓝色投影），描边为半透明白 + 浅蓝线。
- 文字：`#1d2c42` 主文字 / `#4d617a` 次文字 / `#7e91a8` 弱文字；珊瑚 `#e57c68` 作为 eyebrow 点缀，天蓝 `#2f9fe8` 作为交互主色。
- 状态色：工作 `#2f9fe8`、讨论 `#ff9a5c`、休息 `#35c28f`；成员身份色用于头像、服装、椅垫与笔电外壳。
- 3D 标签改为白色胶囊 + 彩色状态点；与打开的侧栏面板相交时自动隐藏，避免半截裁切。
- 保留布局与交互：名册、显示设置（默认仅画质档位；`?debug=1` 或 `?tab=...` 展开完整渲染实验室：效果 / FBO 管线 / 性能）、成员详情卡、相机 Dock、协作指南抽屉、Toast、无 WebGL 回退卡片。

### 2.4 协作指南抽屉

顶栏「协作指南」打开右侧抽屉，面向使用者说明 3D 视图本身而非渲染实现，内容由静态说明与 `TEAM` 实时数据共同组成：

| 章节                  | 内容                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| 01 这个空间在展示什么 | 场景定位 + 实时快照（团队名 / 运行状态 / 成员与在线人数 / 平均进度 / 工作·讨论·休息分布）         |
| 02 五层协作链路       | 规划 → 管控 → 执行 → 测试 → 评审，各层职责与人数（按 `roleShort` 统计）；有成员的部门行可点击定位 |
| 03 当前成员与任务     | 按部门分组的成员列表（状态色点、姓名、角色、状态、当前任务、进度条）；点击成员关闭抽屉并聚焦      |
| 04 成员状态与姿态     | 工作中 / 讨论中 / 休息中的颜色、动作与含义                                                        |
| 05 场景元素速览       | 中央数据舞台、指标卡、Sprint 白板、数据流与气泡                                                   |
| 06 交互与快捷键       | 视角操作、键盘快捷键与面板入口                                                                    |

抽屉每次打开都会调用 `renderGuideSnapshot()` 刷新实时快照；成员行与部门行通过 `data-guide-agent` / `data-guide-dept` 委托点击，复用 `selectAgent(..., { focus: true })` 完成「关闭抽屉 + 聚焦」。`?tech=1` 与 `TeamStudio.openTech() / closeTech()` 保留原参数 / 接口名以兼容既有脚本与测试。

---

## 3. 多层 FBO 渲染流程

拓扑与 V1 完全一致，保证动画与参数接口无需重写；V2 的改动在于**亮度预算**：天空、卡片、浅色家具都压在 Bloom 阈值以下，只有吊灯灯泡（强度 1.55）、平板屏幕（1.25）与高光超过 1.0 的 HDR 像素才会产生溢光。

```
Scene(1× HDR + Depth16)
  → ① Bright(1/2) → ② Blur H → ③ Blur V (1/2)
  → ④ Downsample(1/4) → ⑤ Blur H → ⑥ Blur V (1/4)
  → ⑦ Composite(1× LDR)：Scene + 0.62·Bloom₀ + 0.86·Bloom₁ → 曝光
       → ACES → 轻调色 → sRGB → 暗角 / 颗粒
  → ⑧ FXAA(1×, LDR/sRGB) → Screen
```

| #     | Pass       | 目标 FBO              | 分辨率 | 格式                            | 说明                                                                                  |
| ----- | ---------- | --------------------- | ------ | ------------------------------- | ------------------------------------------------------------------------------------- |
| 00    | Scene      | `sceneFBO`            | 1×     | RGBA16F + Depth16（回退 RGBA8） | 天空、木地板、地毯、水磨石舞台、Blob 阴影、静态环境、角色、甜甜圈、卡片、数据流、粒子 |
| 01    | Bright     | `bloom0A`             | 1/2    | 同场景格式                      | 4-tap 降采样 + 软膝阈值（`knee = 0.16 + 0.12·threshold`）                             |
| 02–03 | Blur H/V   | `bloom0B` / `bloom0A` | 1/2    | 同场景格式                      | 5 次双线性采样等价 9-tap 高斯                                                         |
| 04    | Downsample | `bloom1A`             | 1/4    | 同场景格式                      | 4-tap 降采样                                                                          |
| 05–06 | Blur H/V   | `bloom1B` / `bloom1A` | 1/4    | 同场景格式                      | 半径 ×1.2，形成宽光晕                                                                 |
| 07    | Composite  | `ldrFBO` 或屏幕       | 1×     | RGBA8                           | 双级 Bloom、色散、曝光、ACES、调色、sRGB、暗角、颗粒；RAW 分支                        |
| 08    | FXAA       | 默认帧缓冲            | 1×     | RGBA8                           | LDR / sRGB 空间亮度边缘检测与方向混合                                                 |

旁路规则：`bloom=false` 跳过 01–06；`quality=performance` 跳过 04–06；`fxaa=false` 时合成直写默认帧缓冲；按住对比原图只执行 Scene + Composite（RAW 直出）。

显存估算（含深度，与 V1 相同）：

| 缓冲                 | 1440×900       | 2880×1800（DPR 2 · 高档） |
| -------------------- | -------------- | ------------------------- |
| `sceneFBO` RGBA16F   | 9.89 MiB       | 39.55 MiB                 |
| 1/2 Bloom × 2        | 4.94 MiB       | 19.78 MiB                 |
| 1/4 Bloom × 2        | 1.24 MiB       | 4.94 MiB                  |
| `ldrFBO` RGBA8       | 4.94 MiB       | 19.78 MiB                 |
| Depth16 renderbuffer | 2.47 MiB       | 9.89 MiB                  |
| **合计**             | **≈ 23.5 MiB** | **≈ 94 MiB**              |

---

## 4. 后处理取舍：均衡质感

| 效果            | V2 默认                               | 实现要点                                                                                                        | 取舍                                                                                                                                        |
| --------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Bloom**       | 开启，强度 0.35，阈值 0.90，半径 0.85 | 软膝亮部提取 + 1/2、1/4 两级高斯；合成权重 0.62 / 0.86                                                          | 明亮场景中天空、卡片、浅色家具都在 0.5–0.85 线性区间，阈值必须高于它们，否则整屏发雾；代价是白墙 / 奶油家具没有溢光，只保留灯泡与屏幕的暖光 |
| **ACES Filmic** | 开启                                  | Narkowicz 拟合 + 曝光 + 轻冷暗部 / 暖高光（`0.975,0.995,1.02` ↔ `1.02,1.0,0.975`）+ 1.10 饱和度补偿 + 精确 sRGB | 保留柔和滚降和通透感；比 V1 减少色调偏移，避免粉彩发灰；仍是多项式近似，不是完整色彩管理                                                    |
| **FXAA**        | 开启，混合 0.82                       | 在 ACES + sRGB 之后的 LDR 图像上做边缘检测 + 3×3 近邻 / 4-tap 宽平均，最坏约 9 次采样，平坦区提前返回           | 卡通轮廓与大色块对锯齿敏感；成本低且覆盖着色器边缘。会让 3D 白板 / 卡片小字略软，因此所有 UI 标签与面板仍由 DOM 渲染                        |
| **色散 CA**     | 开启，0.14                            | 按到中心距离平方偏移 R/B，中心为零，uv 宽高比校正                                                               | 只保留很轻的镜头感；过强会破坏明亮通透感                                                                                                    |
| **暗角 / 颗粒** | 0.18 / 0.07                           | `smoothstep` 椭圆暗角；亮度加权散列颗粒                                                                         | 比 V1 降低一半以上，作为画面收边与轻微防色带，不再主导氛围                                                                                  |
| **接触阴影**    | Blob 阴影                             | 合并的径向渐隐贴花（`FS_SHADOW`），普通 alpha 混合铺在地板、地毯、舞台与家具底部                                | 不依赖深度纹理 / 阴影贴图，避免额外阴影 Pass；卡通风格下柔和接触影足够，但不会产生真实物体间投影                                            |

**明确不做**：实时阴影贴图、SSAO、SSR、景深、TAA。明亮卡通风格更依赖造型、配色与干净轮廓，这些效果在 WebGL 1 上成本高、收益低。

---

## 5. 手写 GLSL 结构

### 5.1 分层与约定

```
GLSL_FRAG_HEADER   #ifdef GL_FRAGMENT_PRECISION_HIGH → highp，否则 mediump
GLSL_VERT_HEADER   precision highp float
GLSL_UTIL          hash11 / hash21 / hash31 / vnoise2 / fbm2 + PI
        │
        ├── 顶点源（4 个）：VS_FULLSCREEN / VS_SCENE / VS_WORLD / VS_PARTICLES
        └── 片元源（15 个）：场景族 10 个 + 后处理族 5 个（Bright / Blur / Down / Composite / FXAA）
```

- 链接前显式绑定属性槽位：`aPosition/aPos=0`、`aNormal=1`、`aUv=2`、`aData=3`。
- 全部 GLSL ES 1.00、源码纯 ASCII；`pow` 底数保证非负；除法加 `1e-4` 级保护；片元只用常量循环与 uniform 分支。
- **卡片纹理 sRGB 解码**：`holo` 片元内执行 `pow(t.rgb, 2.2)` 后再乘 `uTint * uIntensity`，与线性场景 / ACES 管线保持一致；卡片整体 `uIntensity ≈ 0.86`，线性亮度压在 Bloom 阈值以下。
- **混合模式区分**：不透明场景（地板 / 舞台 / 家具 / 角色 / 甜甜圈）深度写入 + 背面剔除；Blob 阴影、卡片、数据流、玻璃圆盘、粒子使用普通 alpha 混合（`SRC_ALPHA, ONE_MINUS_SRC_ALPHA`），深度测试开启、深度写入关闭，不再使用 V1 的加色霓虹混合。

### 5.2 程序清单（15 个链接后 Program）

| 程序         | 顶点          | 片元          | 职责                                                                    |
| ------------ | ------------- | ------------- | ----------------------------------------------------------------------- |
| `background` | VS_FULLSCREEN | FS_BACKGROUND | 晴空渐变、太阳光晕、fbm 云层；整体压到 Bloom 阈值以下                   |
| `floor`      | VS_SCENE      | FS_FLOOR      | 暖橡木拼板：错缝木板、接缝、木纹与边缘压暗                              |
| `stage`      | VS_SCENE      | FS_STAGE      | 水磨石舞台：两档粉彩石粒 + 蓝 / 珊瑚 / 奶油三道嵌环                     |
| `rug`        | VS_SCENE      | FS_RUG        | 圆形地毯：同心色带、中心圆章、织纹噪声                                  |
| `shadow`     | VS_WORLD      | FS_SHADOW     | 软接触影贴花：径向 `smoothstep` 透明度                                  |
| `scene`      | VS_SCENE      | FS_SCENE      | 通用粉彩材质：GGX + Schlick + Smith + 半球环境 + 主光 + 3 盏补光 + 轻雾 |
| `holo`       | VS_WORLD      | FS_HOLO       | 粉彩卡片 / 白板：纹理 sRGB 解码 + alpha 混合                            |
| `ribbon`     | VS_WORLD      | FS_RIBBON     | 地面虚线数据流：沿 UV 流动的短划、横向柔边、选中增亮                    |
| `glow`       | VS_WORLD      | FS_GLOW       | 半透明玻璃圆盘 / 纯色辅助                                               |
| `particles`  | VS_PARTICLES  | FS_PARTICLES  | 粉彩光点：上升 / 摆动 / 闪烁 / 透视点尺寸 / 软圆点                      |
| `bright`     | VS_FULLSCREEN | FS_BRIGHT     | 4-tap 降采样 + 软膝阈值亮部提取                                         |
| `blur`       | VS_FULLSCREEN | FS_BLUR       | 5-tap 线性采样高斯，通过 `uDir` 复用 H / V                              |
| `down`       | VS_FULLSCREEN | FS_DOWN       | 4-tap 降采样 1/2 → 1/4                                                  |
| `composite`  | VS_FULLSCREEN | FS_COMPOSITE  | 双级 Bloom、色散、曝光、ACES、调色、sRGB、暗角、颗粒、RAW 分支          |
| `fxaa`       | VS_FULLSCREEN | FS_FXAA       | LDR / sRGB 空间后置抗锯齿                                               |

### 5.3 场景光照模型（`FS_SCENE`）

- 每盏光：`evalLight` 计算 GGX 法线分布 `D`、Smith-Schlick 几何项 `G`、Schlick 菲涅尔 `F`、Cook-Torrance 高光 + 能量守恒漫反射；高光 clamp 到 4.0，避免亮色场景出现萤火虫。
- 主光：微暖白平行光 `[1.55, 1.45, 1.28]`，方向 `normalize(-0.38, 0.82, 0.46)`。
- 补光：舞台上方暖光 `[0.9, 0.82, 0.68]`、左前冷补 `[0.55, 0.65, 0.8]`、右后暖补 `[0.65, 0.58, 0.48]`，带较柔和的二次衰减。
- 环境：半球天光 `[0.46, 0.6, 0.82]` / 地面 `[0.32, 0.28, 0.24]`，贡献 `hemi · albedo · 0.78`；另有廉价环境高光。
- 材质：高明度粉彩反照率 + 较高粗糙度（0.6–0.85）、低金属度；甜甜圈四段为半光泽塑料（roughness 0.34，自发光 0.12），中心珍珠球 roughness 0.22。
- 自发光只保留两处：`lampGlow`（暖黄 `[1.0,0.7,0.32] × 1.55`）与 `screenGlow`（淡蓝 `[0.42,0.78,1.0] × 1.25`）。

---

## 6. 几何与建模

- **超椭球** `superEllipsoid(rx, ry, rz, e, segU, segV)`：参数曲面 + 有限差分法线；`e=1` 为椭球，`e≈0.3–0.55` 得到圆角盒体 / 软垫。用于桌板、椅垫、沙发、花盆、人物躯干与头部、书本、石块等。
- **胶囊肢体**：`tube(p0→p1)` + 端点球，用于手臂、植物茎、画架腿、窗框。
- **圆环弧** `torusArc(R, r, start, arcLen, ...)`：甜甜圈分段（带球形封口）、眼镜框、杯把、微笑弧。
- **其他**：`cylinder`（花盆 / 桌腿 / 吊灯罩 / 平板）、`torus`（灯罩边 / 眼镜 / 环）、`disc`（地板 / 舞台 / 地毯 / 玻璃盘）、`ribbon`（地面虚线数据流）、`shadowQuad`（Blob 阴影）。
- 全部几何在启动时一次性构建并合并：**23 个静态材质组**、6 套角色（每人 body + head 分组）、4 段甜甜圈、6 条数据流、1 个阴影网格、1 张单位圆盘 / 球体、10 张 Canvas 纹理。

---

## 7. 相机与交互

- **轨道相机**：`yaw / pitch / radius / target` 四自由度，指数阻尼；预设切换用 `easeInOutCubic` 补间（约 1.05s，聚焦 0.95s）；拖拽时立即取消补间并标记 `free`。
- **四个预设**：
  - `overview` 全景（默认）：`yaw -0.38, pitch 0.42, radius 19.6, target [0.05, 1.45, -0.5]`
  - `stage` 舞台：`yaw 0.14, pitch 0.20, radius 8.4, target [0, 2.05, -0.15]`
  - `top` 俯视：`yaw 0, pitch 1.12, radius 21.0, target [0, 0.6, -0.7]`
  - `window` 窗边：`yaw 0.42, pitch 0.17, radius 13.2, target [0.4, 1.7, -1.6]`
- **成员聚焦**：`yaw = 成员朝向 + 0.42`（约 24° 偏转的三分之四正面），`pitch 0.15`，`radius 4.7`，`target = (x, seatY + 0.72, z)`；无论工位、会议桌还是沙发，都能得到不被桌面遮挡的正面特写。
- **操作**：左键拖拽旋转；右键或 `Shift+左键` 平移；滚轮指数缩放；双击成员聚焦、双击空白复位；触屏单指旋转、双指捏合 + 平移。
- **点选**：相机射线与 6 个包围球求交（中心 `seatY + 0.38`，半径 0.86）；悬浮高亮、点击选中、空白点击取消；名册 / DOM 标签点击同时选中并平滑聚焦。
- **键盘**：`1–6` 选择并聚焦；`R` 复位；`G` 切换自动环绕；`Esc` 关闭抽屉或取消选择。
- **对比原图**：按住 Dock 按钮旁路 Bloom / ACES / 调色 / 色散 / 暗角 / 颗粒 / FXAA，只保留曝光钳制 + sRGB；顶栏下方出现 `RAW · 后处理已旁路` 徽标，流程节点变暗。
- **减少动态效果**：`prefers-reduced-motion: reduce` 下默认关闭自动环绕并跳过开场补间；`?autoOrbit=1` 或 UI 可显式开启。

---

## 8. 性能与 WebGL 1 兼容性

| 限制                           | V2 方案                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 无强制浮点颜色缓冲             | 探测 `OES_texture_half_float` + `OES_texture_half_float_linear`（必需）+ `EXT_color_buffer_half_float`（可选），并创建 8×8 RGBA16F FBO 检查完整性；失败则全部离屏缓冲回退 RGBA8，管线 / Shader / 参数不变。`?hdr=0` 可强制验证。 |
| 无 MRT / 深度纹理 / 计算着色器 | 全部效果为单目标全屏 Pass；不读取深度。                                                                                                                                                                                          |
| 无 VAO / 实例化                | 静态环境按 23 个材质组合并为 23 个 VBO；6 名成员共享材质工厂，独立 body / head 分组；每帧显式绑定属性槽 0–3。                                                                                                                    |
| 索引 16 位上限                 | 每个合批网格远小于 65,535 顶点；超出时 `GeoBuilder` 抛错避免静默截断。                                                                                                                                                           |
| 无导数扩展                     | 地面 / 舞台 / 地毯 / 卡片抗锯齿全部用解析宽度或纹理内绘制；零强制扩展。                                                                                                                                                          |
| 点精灵尺寸                     | `gl_PointSize` 限制在 1–10 像素并按 DPR 缩放。                                                                                                                                                                                   |
| 非 2 的幂纹理                  | 卡片 512×256、白板 1024×512 均为 POT，生成 mipmap + 三线性过滤。                                                                                                                                                                 |
| 深度精度                       | 近平面 0.4 / 远平面 120；白板贴图浮在物理白板前 7cm，避免 16 位深度下 z-fighting。                                                                                                                                               |
| 上下文丢失                     | `webglcontextlost`：`preventDefault` + 遮罩 + 停止循环；`webglcontextrestored`：重新探测 HDR、编译 15 个 Program、上传 VBO / 纹理 / FBO 并重启循环。                                                                             |
| WebGL 不可用                   | 显示含「开启硬件加速 / 更换浏览器」指引的说明卡片，不留下空白页。                                                                                                                                                                |
| 抗锯齿策略                     | 上下文 `antialias: false`，统一由 FXAA 处理，避免 FBO 路径与默认帧缓冲 MSAA 不一致。                                                                                                                                             |

**画质档位**

| 档位                    | DPR 上限 | Bloom 级数     | 粒子 | 1440×900 在 DPR 2 设备上的内部尺寸 |
| ----------------------- | -------- | -------------- | ---- | ---------------------------------- |
| 高 `high`               | 2.0      | 2（1/2 + 1/4） | 180  | 2880×1800                          |
| 均衡 `balanced`（默认） | 1.5      | 2（1/2 + 1/4） | 140  | 2160×1350                          |
| 性能 `performance`      | 1.0      | 1（仅 1/2）    | 90   | 1440×900                           |

- 内部最长边硬上限 2880。
- 默认 1440×900（DPR 1）实测：**123 次 draw call、147,808 个三角形、140 个粒子**（其中 23 个静态材质组各 1 次；6 名成员约 63 次；阴影 / 地板 / 舞台 / 地毯 / 背景 / 甜甜圈 / 数据流 / 卡片 / 粒子 / 8 个后处理 Pass 约 37 次）。
- 已知限制：无真实阴影、SSAO、SSR、景深；RGBA8 回退时高光被钳制；FXAA 会轻微软化 3D 白板 / 卡片小字；未实现自适应帧率降档；成员、状态、进度为前端 Mock。

---

## 9. 参数与接口

### 9.1 默认参数（V2）

| 键                                | 默认                             | 范围 / 取值                         | 说明                               |
| --------------------------------- | -------------------------------- | ----------------------------------- | ---------------------------------- |
| `exposure`                        | `1.00`                           | 0.5–1.8                             | 色调映射前曝光                     |
| `bloom`                           | `true`                           | boolean                             | Bloom 总开关（关闭跳过 6 个 Pass） |
| `bloomIntensity`                  | `0.35`                           | 0–2                                 | 合成阶段辉光叠加强度               |
| `bloomThreshold`                  | `0.90`                           | 0.3–1.2                             | 软膝阈值（高于天空 / 卡片亮度）    |
| `bloomRadius`                     | `0.85`                           | 0.4–2.2                             | 模糊步长倍率（1/4 级 ×1.2）        |
| `toneMap`                         | `true`                           | boolean                             | ACES Filmic 开关                   |
| `fxaa` / `fxaaBlend`              | `true` / `0.82`                  | boolean / 0–1                       | FXAA 开关与混合权重                |
| `chromatic` / `chromaticStrength` | `true` / `0.14`                  | boolean / 0–1.5                     | 径向色散                           |
| `vignette` / `vignetteStrength`   | `true` / `0.18`                  | boolean / 0–1                       | 椭圆暗角                           |
| `grain` / `grainStrength`         | `true` / `0.07`                  | boolean / 0–1                       | 亮度加权胶片颗粒                   |
| `quality`                         | `'balanced'`                     | `high` / `balanced` / `performance` | 画质档位                           |
| `autoOrbit`                       | `true`（减少动态效果时 `false`） | boolean                             | 自动环绕                           |

### 9.2 `window.TeamStudio` API

```js
// 调参：只传需要修改的键；数值自动钳制到合法范围，非法键忽略
TeamStudio.setParams({
  bloomIntensity: 0.45,
  bloomThreshold: 0.88,
  bloomRadius: 1.0,
  fxaa: true,
  fxaaBlend: 0.85,
  exposure: 1.04,
  quality: 'high',
});

TeamStudio.getParams(); // 当前参数快照
TeamStudio.getCapabilities(); // { hdr, colorFormat, webglVersion, maxTextureSize, renderer, hdrReason }
TeamStudio.getState(); // 相机、成员、画质、分辨率、9 个 Pass 状态、实时统计、UI 状态
TeamStudio.getPasses(); // 9 个 Pass 的名称、目标格式、描述、active、tag
TeamStudio.getAgents(); // 成员与进度

TeamStudio.selectAgent('zhou', { focus: true });
TeamStudio.focusAgent('lin');
TeamStudio.clearSelection();
TeamStudio.setCameraPreset('stage'); // overview / stage / top / window
TeamStudio.setCamera({ yaw: -0.2, pitch: 0.3, radius: 12, target: [0, 1.8, 0], duration: 0.8 });
TeamStudio.setCamera({
  yaw: -0.38,
  pitch: 0.42,
  radius: 19.6,
  target: [0.05, 1.45, -0.5],
  immediate: true,
});
TeamStudio.resetCamera();
TeamStudio.setAutoOrbit(false);

TeamStudio.setQuality('performance');
TeamStudio.setComparing(true); // RAW 旁路；false 恢复
TeamStudio.screenshot(); // 仅 3D 画面，不含 DOM UI
TeamStudio.togglePanel('lab', false); // 'roster' | 'lab'
TeamStudio.switchTab('fbo'); // 'effects' | 'fbo' | 'perf'
TeamStudio.openTech();
TeamStudio.closeTech();
TeamStudio.resetParams(); // 重置后处理参数（保留档位与环绕开关）
TeamStudio.resetAll(); // 全部恢复默认

window.addEventListener('teamstudio:change', (e) => {
  console.log(e.detail.source, e.detail.keys, e.detail.params, e.detail.passStates);
});
```

### 9.3 URL 查询参数

```
index.html?quality=high&fxaa=0&exposure=1.1&bloomThreshold=0.88
index.html?hdr=0                 # 强制 RGBA8 SDR 回退路径
index.html?autoOrbit=0           # 关闭自动环绕；=1 在减少动态效果下也可显式开启
index.html?panels=0              # 初始隐藏左右面板
index.html?debug=1               # 展开完整渲染实验室（默认「显示」面板仅画质档位）
index.html?tab=fbo               # 初始打开 FBO 管线页（effects / fbo / perf，隐式开启调试模式）
index.html?selected=gu           # 初始选中成员（selected=none 取消选择）
index.html?tech=1                # 初始打开协作指南抽屉（沿用 tech 参数名）
```

### 9.4 接入生产页面的建议（本次未实施）

1. 用新的 `TeamStudioCanvas` 替换 `OfficeThreeCanvas`；保留 `useOfficeLayerBinding` 与数据适配层，把真实 `officeAgents` 映射为 `TEAM.members` 同构对象（id / label / status / task / progress / zone）。
2. 将 `TeamStudio` 实例挂到组件 ref 或模块单例；React 面板调用 `setParams / selectAgent / focusAgent / setCameraPreset`，通过 `teamstudio:change` 同步受控状态，避免在 React 渲染期直接改 3D 内部状态。
3. 3D 标签与选中详情卡迁回 React 组件；可新增导出 `projectAgentToScreen(id)` 复用现有投影与面板避让逻辑。
4. 将 15 个 Program 与几何 / 纹理构建器拆为 `shaders.ts` / `geometry.ts` / `textures.ts` / `renderer.ts`，保持零外部依赖；`?hdr=0` 与能力探测保留给 QA。
5. 若后续升级 WebGL 2，可把 HDR 目标换成核心 `RGBA16F`、用实例化 / 计算更新粒子与光缆，并评估 MSAA + FXAA 混合抗锯齿；当前 WebGL 1 管线可作为降级实现。

---

## 10. 验证记录

验证环境：Headless Chromium 1260（Playwright），**ANGLE + SwiftShader 软件光栅化**，WebGL 1.0；2026-12-24。  
最终自动化验收：**41 / 41 项检查通过**，全程 0 条 console error / pageerror。

| 组                       | 覆盖内容                                                                                                                                                                             | 结果 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| D1–D3 启动               | 开场补间结束、默认相机 `overview`（yaw -0.38 / radius 19.6）、默认选中 `lin`、9/9 Pass、RGBA16F、1440×900；6 名册 / 6 标签 / 4 流程节点 / 9 Pass 行；默认视角 6 个成员标签全部可见   | 通过 |
| D4–D6 对比与开关         | 按住对比 → 仅 `scene + composite(RAW)`、徽标与旁路样式；松开恢复 9 Pass；Bloom / FXAA 关闭 → 仅 `scene + composite` 且对应滑杆禁用                                                   | 通过 |
| D7–D9 参数与 API         | 滑杆更新 `exposure` 并派发 `teamstudio:change`；`setParams` 批量设置 `bloomIntensity 0.45 / quality high`；`getCapabilities()` 返回 WebGL 1.0 / RGBA16F                              | 通过 |
| D10–D11 管线与档位       | 点击 Bloom 节点切到 FBO 页并聚焦 6 个 Bloom Pass；`performance` 档只保留 6 个 Pass（单级 Bloom）、90 粒子                                                                            | 通过 |
| D12–D13 协作指南         | 抽屉 6 个章节 + 实时团队快照（成员 / 任务 / 进度）；`Esc` 关闭                                                                                                                       | 通过 |
| D14–D20 成员、键盘与预设 | 名册点击选中 `zhou` 并平滑聚焦到正面机位（radius 4.7、target `[-2.55, 1.18, -4.55]`）；详情卡更新；`3` 选中 `su`；`Esc` 取消选择；`R` 复位；`G` 切换环绕；`stage` 预设（radius 8.4） | 通过 |
| D21 截图                 | 点击截图按钮触发下载，PNG 1.52 MB，仅 3D 画面                                                                                                                                        | 通过 |
| D22–D24 上下文           | `WEBGL_lose_context` 丢失 → 恢复遮罩 + Spinner；`restoreContext` 后 FBO / Program / 纹理重建，123 次 draw call 恢复，无错误                                                          | 通过 |
| S1–S2 SDR 回退           | `?hdr=0` 强制 RGBA8；格式标签、FBO 说明、9 Pass 与渲染正常；无错误                                                                                                                   | 通过 |
| W1 无 WebGL              | 屏蔽 `getContext('webgl')` 后显示含「硬件加速」指引的卡片，无 Spinner 卡死                                                                                                           | 通过 |
| P1–P6 指针               | 3D 人物悬浮 + 点击拾取（`he`）；拖拽旋转并标记 `free`；滚轮缩放；右键平移；双击空白复位；无错误                                                                                      | 通过 |
| R1–R3 移动端             | 390×844 无横向溢出；面板默认收起；详情卡完整落在视口内；打开渲染面板时位于详情卡之上且可交互                                                                                         | 通过 |
| R4–R5 DPR                | DPR 2 + 高 = 2880×1800；DPR 2 + 均衡 = 2160×1350                                                                                                                                     | 通过 |
| R6–R7 无障碍与窄屏       | `prefers-reduced-motion` 下 `autoOrbit=false` 且跳过开场补间；1280×800 下名册默认收起、实验室展开，所有可见标签均不与面板相交                                                        | 通过 |

补充说明：

- 额外截图检查了 1440×900（默认 / 原始对比 / 舞台预设 / 俯视 / 窗边 / 聚焦 / FBO 页 / 协作指南抽屉 / SDR 回退）、1280×800、390×844 与 DPR 2 高画质组合。
- 验证机为纯软件光栅化（SwiftShader），1440×900 实测约 4–5 FPS、单帧 200–250 ms；**该数字不代表真实 GPU 表现**，本环境无法验证硬件上的 60 FPS 目标。真实 GPU 上的帧率与各档位耗时需在目标设备上复测。
- 未在真实 Safari / Firefox / 移动端 GPU 上运行；HDR 探测、RGBA8 回退与零强制扩展设计用于覆盖这些环境。
- 角色、状态、进度、指标卡为演示 Mock；生产接入尚未实施。

---

## 11. 参考

- Khronos WebGL Registry · `EXT_color_buffer_half_float` — <https://registry.khronos.org/webgl/extensions/EXT_color_buffer_half_float>
- Khronos WebGL Registry · `OES_texture_half_float_linear` — <https://registry.khronos.org/webgl/extensions/OES_texture_half_float_linear>
- Timothy Lottes · _FXAA_ White Paper（NVIDIA, 2011）与 SIGGRAPH 2011 _FXAA 3.11_
- Krzysztof Narkowicz · _ACES Filmic Tone Mapping Curve_（2015）
- Inigo Quilez · Superellipsoid / rounded box notes
- LearnOpenGL · _Framebuffers_ / _HDR_ / _Bloom_
