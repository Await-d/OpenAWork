import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 守卫：`pages/team/**` 全域不允许攒死代码。
 *
 * **当前范围（2026-12-13 核）**：`SCANNED_DIRS` 14 个扫描根、覆盖 345 个非测试模块；
 * 仅 `runtime/shell/sidebar/` 的 4 个模块**尚未纳入**（TB-015 死子树卡 `demo/**` 决策，见文末
 * 「仍未纳入的落点」）。所以「本守卫全绿」**不等于**「全 team 无死代码」—— 判全仓仍要
 * 「从 `main.tsx` 做可达性遍历」。
 *
 * 为什么需要这个测试：它起初只守 `runtime/shared/`（「跨 tab 共享组件」目录），删掉最后一个使用者时
 * 没有任何机制会提醒你，于是它悄悄攒了一批零引用模块 —— 2026-11-30 实测清出四个：
 * `WorkflowPackageSelector.tsx`（116 行）/ `BuddyCard.tsx`（81 行）/
 * `WorkflowTemplateEditor.tsx`（148 行）/ `AdapterConfigPanel.tsx`（78 行）。
 *
 * 危害不是多占几 KB，而是**读代码的人会把死文件当成活的入口**，两个真实案例：
 * - `WorkflowPackageSelector` 的空格键未 `preventDefault()` 被当成「待修的 a11y 缺陷」
 *   登记进了台账，实际它从未被任何组件渲染，正确处置是删除；
 * - `AdapterConfigPanel.tsx` 与 `WorkflowEditor.tsx` 里的同名导出曾是**两份重复实现**，
 *   真正被 `tabs/governance/team-runtime-settings-panel.tsx` 用的是后者；只靠 grep 组件名
 *   会数出「3 处引用、看着挺活」，改的人极可能改到死的那一份。
 *   （2026-12-04 起后者已按 TB-013 改名为 `AdapterConfigPanel.tsx`，同名文件撞车的隐患消失。）
 * 本守卫按 **import 说明符**判定，天然能区分「同名但不同文件」。
 *
 * 判据（三条，缺一不可）：
 * 1. 存活：扫描目录下每个非测试模块，必须被 `pages/team/**` 内**至少一个其它文件**
 *    import（测试文件也算引用者，否则「只有测试没有实现入口」的模块会被误判）。
 *    零引用集合必须**恰等于** `KNOWN_ORPHANS` 的登记集合 —— 双向比对：新攒出一个零引用
 *    模块立刻红；删掉登记项却没同步清单也红。
 * 2. 登记：**只**被 `*.test.*` 引用的模块，必须出现在 `TEST_ONLY_MODULES` 里，双向比对
 *    （多登记一条 / 少登记一条都红），且登记项文件必须仍然存在 —— 将来接线或删除它时，
 *    本守卫会强制同步这份技术债清单，不允许静默漂移。
 * 3. `KNOWN_ORPHANS` 的每个登记项文件必须仍然存在、且写明待处置原因（空原因 = 红）。
 *
 * **已知盲区（本轮实测踩到，别指望这条守卫兜住）**：判据 1 只看**直接引用数**，所以「唯一引用者是
 * 另一个死模块」的模块不算零引用 —— 例如 `runtime/shell/controls/ResizableDivider.tsx` 只被
 * `TeamWorkspaceSidebarShell.tsx` import，而后者自己零引用；`ResizableDivider` 于是既不进
 * `KNOWN_ORPHANS`、也不报红，属**死子树**。这类要靠「从 `main.tsx` 出发做可达性遍历」才发现
 * （2026-12-01 实测 `pages/team/**` 521 个源文件里有 25 个不可达，其中 13 个是这种二级形态）。
 * 本守卫不建模可达性：那需要知道真实入口，且会把测试文件的引用语义搅进来。死子树按台账 TB-011
 * 逐棵连根拔，拔完自然从「有引用」变成「零引用」，届时才会进 `KNOWN_ORPHANS`。
 *
 * 判定口径是「import 语句」而不是「字符串出现在文件里」：注释里提到某个组件不算引用，
 * 这与 `conversation/team-chat-page-cross-imports.test.ts` 的扫描口径保持一致。
 *
 * **扫描根为何从 `runtime/shared/` 扩到 `runtime/shell/controls/`（2026-12-01）**：台账 TB-011 用
 * 同一套口径扫出 `pages/team/**` 有 12 个零引用模块（本轮再用「从 main.tsx 出发的可达性」复核，
 * 实际不可达模块 25 个，12 个是「连测试都没有」那一档）。受「单次改动 ≤ 5 文件」限制一次删不完，
 * 于是先把扫描根落到本轮真正清理过的 `controls/`，未处置的零引用模块进 `KNOWN_ORPHANS` 显式登记。
 *
 * **扫描根再扩到 `runtime/data/`（2026-12-02）**：该目录原先不在守护范围，
 * `runtime/data/team-leader-flow.ts`（187 行）因此长期零引用而无人发现 —— 它的全部导出
 * （`buildTeamLeaderMessage` / `LeaderDispatchResult` / `TeamRosterMember` …）在
 * `apps/web/src` + `apps/desktop/src` + `packages` + `services` 里同样零命中，属导出级也全死。
 * 删完实测该目录 36 个非测试模块**零孤儿**，是扩根的最低成本时机。
 *
 * **扫描根再扩到 `runtime/shell/header/`（2026-12-05）**：`header/` 此前完全在守护范围外，
 * `TeamTopBar.tsx`（215 行）因此躺到今天 —— 它的文件头自述「取代原 `TeamTabBar variant="single"`
 * 的三行超级栏」，而事实上 `TeamTabBar` 仍是 V2 唯一入口（`views/TeamPageV2.tsx` 引用它），
 * 想取代的那个东西活得好好的、它自己从未被挂载。这类「重构写了新件、旧件没下线、新件没人接线」
 * 的中间态最容易被误读成待接线代码，删掉后该目录 5 个非测试模块零孤儿，是扩根的最低成本时机。
 * 同目录 `WorkspaceSwitcher.tsx` 属 TB-015 死子树（唯一引用者是自己的单测），本轮只登记不删。
 *
 * **扫描根再扩到 `runtime/tabs/{tasks,overview}`（2026-12-03）**：`runtime/tabs/**`
 * 此前完全在守护范围外，这正是 `runtime/tabs/tasks/ArtifactMarkers.tsx`（180 行）与
 * `runtime/tabs/overview/artifact-phase-icons.tsx`（177 行）能躺到今天的原因 —— 两个目录从来没人扫过。
 * 删完实测：`tasks/` 17 个非测试模块零孤儿；`overview/` 连同递归子目录 `graph/` 共 55 个模块零孤儿，
 * 但其中 2 个「只被自己的单测引用」（见 `TEST_ONLY_MODULES`）。扩根之所以一次加两个目录，
 * 是因为它们的孤儿数都恰好为 1，删完即达「零孤儿」门槛。
 *
 * **6 个扫描根全部清零（2026-12-07）**：`runtime/shell/controls/` 的最后一条登记项
 * `SuggestionBar.tsx`（48 行，空态建议条）已删除 —— 它想占的空态位早由 `TeamWelcomeScreen`
 * 接走（`ConversationArea.tsx:202`），自己从未被任何组件挂载。至此 6 个扫描根目录**全部零孤儿**，
 * `KNOWN_ORPHANS` 成为空表：判据 1 的含义从「允许 N 条登记」变成「一条都不许攒」，
 * 在这些目录新攒出一个零引用模块会立刻报红。登记表**保留**（不删代码），后续若某目录清理受
 * 名额 / 依赖关系限制，仍按原语义登记待处置项。
 *
 * **扫描根再扩到 `conversation/ops/`（2026-12-08）**：`conversation/**` 此前完全在守护范围外，
 * 于是 `conversation/ops/index.ts`（21 行的 barrel）能长期零引用而无人发现 —— 它再导出 6 个模块，
 * 自己却一个引用者都没有；同目录 `TeamChatOpsBar.tsx`（198 行）的唯一引用者**就是那个死 barrel**，
 * 属标准死子树（台账 TB-015）。删之前逐个查过同目录另 5 个模块，它们另有活引用者
 * （`views/TeamPageMiddleArea.tsx` 与 `ops/ClassicTeamConversation{OpsChrome,InlineCards}.tsx`），
 * 所以删 barrel 不会造出新孤儿。删完该目录 5 个非测试模块零孤儿、零「仅测试引用」，
 * 且引用者全在 `pages/team/**` 内，符合本守卫的扫描口径，故无需改 `KNOWN_ORPHANS` / `TEST_ONLY_MODULES`。
 *
 * **删 barrel / 删中间层之前必须先查「它是不是某个死模块的最后一个引用者」**：是 → 要么连根拔，
 * 要么别动。`conversation/ops/index.ts` 正是这种「自己死了、却还在给另一个死模块供引用」的中间层，
 * 只删它会让 `TeamChatOpsBar.tsx` 从「有 1 个引用者」掉成零引用孤儿（台账 TB-014 遗留边界）。
 *
 * 扩根**不能无脑加目录**：本守卫的引用图只扫 `pages/team/**`，被 `pages/team/**` 之外
 * （路由 / 其它页面）引用的模块会被误判成孤儿 —— 实测反例：
 * `views/TeamPageV2.tsx` / `views/TeamTemplatesPage.tsx` 在本口径下「零引用」，
 * 实际由 `apps/web/src/routes/preloadable-route-modules.ts` 挂载。扩根前先确认「该目录所有模块的引用者都在 team 内」。
 *
 * **扫描根扩到 team 全域（2026-12-10，台账 TB-017）**：把 7 个根重组为 12 个**互不重叠**的根
 * （递归目录一律上提到父级，否则同一模块会被统计两次、孤儿列表出现重复项）：
 * `conversation/`（递归含 `extras` `ops` `submit`）、`hooks/`、`runtime/data/`、`runtime/hooks/`、
 * `runtime/shared/`、`runtime/shell/{controls,header,modals,session-view}/`、`runtime/tabs/`（递归含
 * 6 个子目录，替代原先单列的 `tasks/` `overview/`）、`views/{templates,workbench}/`。
 * 覆盖非测试模块 142 → **332 个**，`KNOWN_ORPHANS` 仍为空表。
 *
 * **仍未纳入的三个落点（2026-12-10 状态；其中两条已于 2026-12-13 落地，见下一段）**：
 * - `runtime/shell/sidebar/`：`TeamSidebarWithFileTree.tsx` 零生产引用（台账 TB-015 死子树，卡
 *   `demo/sidebar-file-preview-demo.html` 的人工决策），加进来就得往 `KNOWN_ORPHANS` 里塞一条；
 * - `views/` 顶层：`TeamPageV2.tsx` / `TeamTemplatesPage.tsx` 由路由挂载（团队外引用 → 本口径误判孤儿），
 *   且 `TeamFusionSidePanel.tsx` 仅测试引用（TB-015）；
 * - `runtime/shell/` 顶层：`collectSourceFiles` 是递归的，加它会顺带把 `sidebar/` 拉进来。
 *   要覆盖这一层，得先给守卫加「非递归」模式（另立条目，不要在这里硬塞）。
 *
 * **2026-12-13（台账 TB-020）：上段三个落点解决了两个，根数 12 → 14** ——
 * - 加了「非递归扫描根」能力：`SCANNED_DIRS` 的元素可以是 `string`（递归，原行为）或
 *   `{ dir, recursive: false }`（只扫一层）。没有这个能力，`runtime/shell/` 顶层就永远纳不进守护：
 *   递归加它会顺带扫进 `sidebar/`，那里的 TB-015 孤儿会立刻污染 `KNOWN_ORPHANS`。
 *   扩根后 `runtime/shell/` 顶层 1 个模块（`team-runtime-shell-primitives.tsx`，3 处 team 内引用）
 *   存活，`KNOWN_ORPHANS` 仍为空表。
 * - `views/` 顶层 12 个模块用同一个非递归根纳管。其中 `TeamPageV2.tsx` / `TeamTemplatesPage.tsx`
 *   在 team 内**确实零引用**（唯一挂载点是 `apps/web/src/routes/preloadable-route-modules.ts:125`
 *   / `:130` 的动态 import），于是新增 `EXTERNAL_REFERENCED_MODULES` 登记表表达「团队外引用」——
 *   这是「团队外引用口径」的落地方式：**登记而不是记成孤儿，且登记项必须确实零 team 内引用**
 *   （双向判定）。`TeamFusionSidePanel.tsx` 仅测试引用，按 TB-015 登记进 `TEST_ONLY_MODULES`。
 * - 仍未纳入：只剩 `runtime/shell/sidebar/`（4 个模块，卡 TB-015 的 `demo/**` 人工决策）。
 *   加它之前必须先解决那些孤儿归属，否则 `KNOWN_ORPHANS` 会被迫塞进 4 条。
 * 另：`conversation/extras` 的 2 条仅测试引用模块已登记进 `TEST_ONLY_MODULES`（同属 TB-015 死子树）。
 *
 * **文件名（2026-12-11，台账 TB-018）**：本文件原名把「只守 `runtime/shared/`」那个旧范围编进了
 * 文件名（含 `shared` 与 `dead-modules` 两段），扩到 12 个根后文件名与职责差了一个数量级、按职责
 * 搜不到它，故改名为 `team-dead-modules.test.ts`。旧名不再写在这里 —— 保留字面量会让
 * 「`grep` 旧名是否还有残留」永远查不干净；改名溯源看台账 TB-018 与当日方案文档。
 * 位置仍在 `runtime/shared/`：按 `team/AGENTS.md:14`，`team/` 根目录只允许放 `AGENTS.md`，
 * 不要为了「看起来更配名字」把守卫挪到 team 根。
 *
 * 上面是它**唯一**的演进记录。加根 / 加登记时请在对应段落后**追加**，不要就地改写历史结论 ——
 * 历史结论一旦被改写，后来人无法判断某条边界是「当时未知」还是「后来被推翻」。
 */

const WEB_SRC = resolve(process.cwd(), 'src');
const TEAM_DIR = join(WEB_SRC, 'pages', 'team');
const CONVERSATION_DIR = join(TEAM_DIR, 'conversation');
const HOOKS_DIR = join(TEAM_DIR, 'hooks');
const DATA_DIR = join(TEAM_DIR, 'runtime', 'data');
const RUNTIME_HOOKS_DIR = join(TEAM_DIR, 'runtime', 'hooks');
const SHARED_DIR = join(TEAM_DIR, 'runtime', 'shared');
const SHELL_DIR = join(TEAM_DIR, 'runtime', 'shell');
const CONTROLS_DIR = join(TEAM_DIR, 'runtime', 'shell', 'controls');
const HEADER_DIR = join(TEAM_DIR, 'runtime', 'shell', 'header');
const MODALS_DIR = join(TEAM_DIR, 'runtime', 'shell', 'modals');
const SESSION_VIEW_DIR = join(TEAM_DIR, 'runtime', 'shell', 'session-view');
const TABS_DIR = join(TEAM_DIR, 'runtime', 'tabs');
const VIEWS_DIR = join(TEAM_DIR, 'views');
const VIEWS_TEMPLATES_DIR = join(TEAM_DIR, 'views', 'templates');
const VIEWS_WORKBENCH_DIR = join(TEAM_DIR, 'views', 'workbench');

/**
 * 扫描根。`string` = 递归扫描该目录（原行为）；`{ dir, recursive: false }` = **只扫该目录一层**。
 *
 * 为什么需要非递归形态（2026-12-13，台账 TB-020）：`runtime/shell/` 顶层与 `views/` 顶层都曾是
 * 「加不进来」的落点 —— 递归加 `runtime/shell/` 会顺带把 `sidebar/` 扫进来（那里有 TB-015 的
 * 孤儿 `TeamSidebarWithFileTree.tsx`，卡 `demo/**` 人工决策），扫进来就得往 `KNOWN_ORPHANS` 里塞；
 * 递归加 `views/` 则会重复统计 `templates/` `workbench/` 两个已有递归根。
 *
 * 非递归根与已有递归根**不重叠**（前者不进子目录），所以同一模块不会被统计两次、孤儿列表
 * 也不会出现重复项。
 */
type ScanRoot = string | { dir: string; recursive: false };

/**
 * 守卫覆盖的目录。
 *
 * 加目录前先确认「该目录里现存的零引用模块是否都能在本轮处置完」：本守卫的判据是
 * 「零引用集合恰等于 `KNOWN_ORPHANS`」，扩根等于一次性把这批孤儿摊到台面上，
 * 处置不完就得登记进 `KNOWN_ORPHANS` —— 而那份清单一旦变成大杂烩，就失去「施工队列表」的意义。
 */
const SCANNED_DIRS: ScanRoot[] = [
  CONVERSATION_DIR,
  HOOKS_DIR,
  DATA_DIR,
  RUNTIME_HOOKS_DIR,
  SHARED_DIR,
  CONTROLS_DIR,
  HEADER_DIR,
  MODALS_DIR,
  SESSION_VIEW_DIR,
  TABS_DIR,
  VIEWS_TEMPLATES_DIR,
  VIEWS_WORKBENCH_DIR,
  // 2026-12-13（台账 TB-020）：只扫一层 —— 递归会连 `sidebar/` 一起拉进来。
  { dir: SHELL_DIR, recursive: false },
  { dir: VIEWS_DIR, recursive: false },
];

/**
 * 已知零引用模块（相对 `TEAM_DIR`，正斜杠）→ 待处置原因。
 *
 * 这份清单**不是**「永久豁免」：它是「已经查实为死代码、但本轮名额/依赖关系不允许删」的
 * 施工队列表。删掉任何一个都必须同步删掉对应登记项（否则判据 1 双向比对报红）。
 * 写原因时必须说清「被谁取代」或「卡在哪个前置条件」，不要只写「待处理」。
 *
 * **2026-12-07 起为空**：最后一个登记项 `runtime/shell/controls/SuggestionBar.tsx` 已删除
 * （它渲染的建议按钮早由 `TeamWelcomeScreen` 承担，`ConversationArea.tsx:19` 那句「仅在没有任何
 * 会话时显示」的注释是错的，已一并修正）。空表是**正常状态**，不要为了「让表看起来有用」往里塞
 * 东西；只有真的查实为死代码、但本轮不能删时，才登记。
 */
const KNOWN_ORPHANS: Record<string, string> = {};

/**
 * 「团队外引用」登记表（相对 `TEAM_DIR`，正斜杠）→ 外部引用者说明。
 *
 * 本守卫的引用图**只扫 `pages/team/**`**（口径见文件头），所以由路由 / 其它页面挂载的模块
 * 在本口径下会显示成零引用。这类模块**不是**死代码，但也不能因此把判据放宽成「零引用即放过」：
 * 于是单独登记 —— `KNOWN_ORPHANS` 记「真死、待处置」，本表记「活、但引用源在 team 外」。
 *
 * 判据是**双向**的（两条都成立才算绿）：
 * 1. 每个登记项必须确实零 team 内引用 —— 一旦 team 内出现真实 import，这条豁免理由就不存在了，
 *    留着登记会永久掩盖内部引用，必须删掉该条；
 * 2. 零引用集合扣掉本表后必须恰等于 `KNOWN_ORPHANS`。
 * 两个方向都卡住，才不会有「新攒一个零引用模块、往本表里一塞就变绿」的橡皮章路径。
 *
 * 加登记项的最低要求：能指出 `pages/team/**` 之外的**具体**引用点（文件 + 行号），
 * 只写「路由挂载」而不给位置的一律视为无效登记。
 */
const EXTERNAL_REFERENCED_MODULES: Record<string, string> = {
  'views/TeamPageV2.tsx':
    'team 页面主入口，由路由表动态挂载：`apps/web/src/routes/preloadable-route-modules.ts:125`' +
    "（`() => import('../pages/team/views/TeamPageV2.js')`）。team 内没有 import 它是**正确**的 ——" +
    '它是入口，不是被组装件。',
  'views/TeamTemplatesPage.tsx':
    '模板管理页，同样由路由表动态挂载：`apps/web/src/routes/preloadable-route-modules.ts:130`。' +
    '与 `TeamPageV2.tsx` 同属路由级入口，team 内零引用属预期。',
};

/**
 * 允许「只被测试引用」的模块（相对 `TEAM_DIR`，正斜杠）。
 *
 * 曾怀疑 `RolePromptPreviewPanel.tsx` 属于此类（981 行、2026-11-23 才被 a97aa809 动过），
 * 实测是**活代码**：`tabs/conversation/CrossLayerConversationView.tsx:23`、
 * `tabs/conversation/LayeredConversationView.tsx:22`、`views/TeamTemplatesPage.tsx:43` 三处真实引用。
 * 误判来源就是「按组件名 grep + 截断输出」—— 这正是不该用它替代 import 判定的理由。
 *
 * 这份清单**不是**「保留待接线」的白名单，而是「只有自己的单测在跑、生产入口为零」的显性债：
 * 登记只是让隐性事实变显性，不代表这些模块该留着。将来若真的出现只在测试里用的模块，
 * 请先确认为什么不接线；确属「保留待接线」的，在这份清单里登记并写明去向与决定人。
 */
const TEST_ONLY_MODULES: string[] = [
  // 2026-12-03 扩根 `runtime/tabs/overview/` 时查出：两者都是纯函数（334 / 182 行），
  // 但**活的视图并不 import 它们** —— 唯一引用者是各自的 `*.test.ts`。属台账 TB-015 的死子树，
  // 连根拔需要连同视图侧的接线判断与对应测试一起处理，不在「零引用模块清理」这一档里。
  'runtime/tabs/overview/graph/knowledge-graph-capacity.ts',
  'runtime/tabs/overview/graph/knowledge-graph-relax.ts',
  // 2026-12-05 扩根 `runtime/shell/header/` 时查出：`WorkspaceSwitcher.tsx`（21183 字节）在
  // `pages/team/**` 内的唯一引用者是自己的 `WorkspaceSwitcher.test.tsx`，生产入口为零 ——
  // 属台账 TB-015 登记的死子树（`TeamWorkspaceSidebarShell` 那棵的一环）。本轮只让事实显性化，
  // 不删：连根拔要跟 TB-015 的整棵子树一起做，且卡在 `demo/sidebar-file-preview-demo.html`
  // 的人工决策上（见台账「四」）。
  'runtime/shell/header/WorkspaceSwitcher.tsx',
  // 2026-12-10 扩根 `conversation/`（递归含 `extras/`）时查出：两件在 `pages/team/**` 内的
  // 引用者只有各自的 `*.test.tsx`，生产入口为零 —— 属台账 TB-015 登记的 `conversation/extras`
  // 死子树。同子树的 `TeamAssistantProcessOutline.tsx` **不**在此列：它的引用者是
  // `TeamAssistantReplyCard.tsx`，属「被死模块引用」的二级形态（判据 1 的已知盲区），
  // 连根拔时必须三件一起删，单删 ReplyCard 会把它变成新孤儿。
  'conversation/extras/TeamAssistantReplyCard.tsx',
  'conversation/extras/TeamMessageRoleHeader.tsx',
  // 2026-12-13 扩根 `views/`（非递归）时查出：`TeamFusionSidePanel.tsx` 在 `pages/team/**` 内的
  // 唯一引用者是自己的 `TeamFusionSidePanel.test.tsx`，生产入口为零 —— 同属台账 TB-015 的死子树。
  // 本轮只让事实显性化，不删：连根拔要与 `views/` 那棵子树的接线判断一起做。
  'views/TeamFusionSidePanel.tsx',
];

/** NodeNext 口径下 import 说明符带 `.js`，候选扩展名要同时覆盖 `.ts` / `.tsx`。 */
const MODULE_EXTENSIONS = ['.ts', '.tsx'];

/** 匹配 `from '…'` / `import '…'` / `import('…')`；注释里的路径不带这些前缀。 */
const SPECIFIER_PATTERN = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

const TEST_FILE_PATTERN = /\.test\.(?:ts|tsx)$/;

function isTestFile(file: string): boolean {
  return TEST_FILE_PATTERN.test(file);
}

function collectSourceFiles(dir: string, recursive = true): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      if (recursive) files.push(...collectSourceFiles(fullPath, true));
      continue;
    }
    if (fullPath.endsWith('.ts') || fullPath.endsWith('.tsx')) {
      files.push(fullPath);
    }
  }
  return files;
}

function extractSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(SPECIFIER_PATTERN)) {
    const specifier = match[1];
    if (specifier) specifiers.push(specifier);
  }
  return specifiers;
}

/** 匹配 `export function X` / `export const X` / `export interface X` / `export type X` / `export class X`。 */
const EXPORT_DECLARATION_PATTERN =
  /^\s*export\s+(?:async\s+)?(?:function|const|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;

function extractExportNames(source: string): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(EXPORT_DECLARATION_PATTERN)) {
    const name = match[1];
    if (name) names.push(name);
  }
  return names.sort();
}

/** 把相对说明符解析成磁盘上可能存在的模块路径（不检查存在性，由读取侧决定）。 */
function resolveModuleCandidates(fromFile: string, specifier: string): string[] {
  if (!specifier.startsWith('.')) return [];
  const resolved = resolve(dirname(fromFile), specifier);
  const stem = resolved.endsWith('.js') ? resolved.slice(0, -'.js'.length) : resolved;
  return [stem, join(stem, 'index')].flatMap((base) =>
    MODULE_EXTENSIONS.map((extension) => `${base}${extension}`),
  );
}

/** 模块绝对路径 → 引用它的文件集合。 */
function buildReferenceMap(files: string[]): Map<string, Set<string>> {
  const referencedBy = new Map<string, Set<string>>();
  for (const file of files) {
    for (const specifier of extractSpecifiers(readFileSync(file, 'utf8'))) {
      for (const candidate of resolveModuleCandidates(file, specifier)) {
        const referrers = referencedBy.get(candidate) ?? new Set<string>();
        referrers.add(file);
        referencedBy.set(candidate, referrers);
      }
    }
  }
  return referencedBy;
}

function toTeamRelative(file: string): string {
  return relative(TEAM_DIR, file).split('\\').join('/');
}

interface ResolvedScanRoot {
  dir: string;
  recursive: boolean;
}

function collectScanRoots(roots: ScanRoot[]): ResolvedScanRoot[] {
  return roots.map((root) => (typeof root === 'string' ? { dir: root, recursive: true } : root));
}

function collectScannedModules(root: ResolvedScanRoot, referencedBy: Map<string, Set<string>>) {
  return collectSourceFiles(root.dir, root.recursive)
    .filter((file) => !isTestFile(file))
    .map((file) => ({ file, referrers: referencedBy.get(file) ?? new Set<string>() }));
}

// 标题由 SCANNED_DIRS 派生：加根时标题自动跟着变，避免又出现「标题写 12、实际 13」的漂移（TB-018）。
describe(`pages/team 全域模块存活守卫（${SCANNED_DIRS.length} 个扫描根）`, () => {
  const referencedBy = buildReferenceMap(collectSourceFiles(TEAM_DIR));
  const modules = collectScanRoots(SCANNED_DIRS).flatMap((root) =>
    collectScannedModules(root, referencedBy),
  );

  it('零引用模块集合必须恰等于 KNOWN_ORPHANS 登记（团队外引用已登记的先扣除）', () => {
    const zeroReferenced = modules
      .filter(({ referrers }) => referrers.size === 0)
      .map(({ file }) => toTeamRelative(file))
      .sort();

    const externallyReferenced = new Set(Object.keys(EXTERNAL_REFERENCED_MODULES));
    const orphans = zeroReferenced.filter((entry) => !externallyReferenced.has(entry));

    expect(orphans).toEqual(Object.keys(KNOWN_ORPHANS).sort());
  });

  it('EXTERNAL_REFERENCED_MODULES 登记项必须确实零团队内引用且写明外部引用者', () => {
    const zeroReferenced = new Set(
      modules
        .filter(({ referrers }) => referrers.size === 0)
        .map(({ file }) => toTeamRelative(file)),
    );

    for (const [entry, externalReferrer] of Object.entries(EXTERNAL_REFERENCED_MODULES)) {
      expect(existsSync(join(TEAM_DIR, entry)), `登记项已不存在：${entry}`).toBe(true);
      expect(externalReferrer.trim().length, `登记项缺外部引用者说明：${entry}`).toBeGreaterThan(0);
      // 反向判定：一旦 team 内出现真实 import，这条登记就过期了 —— 留着会永久掩盖内部引用。
      expect(zeroReferenced.has(entry), `登记项已在 team 内被引用，请删除过期登记：${entry}`).toBe(
        true,
      );
    }
  });

  it('KNOWN_ORPHANS 登记项必须仍然存在且写明原因', () => {
    for (const [entry, reason] of Object.entries(KNOWN_ORPHANS)) {
      expect(existsSync(join(TEAM_DIR, entry)), `登记项已不存在：${entry}`).toBe(true);
      expect(reason.trim().length, `登记项缺待处置原因：${entry}`).toBeGreaterThan(0);
    }
  });

  it('仅被测试引用（没有生产引用者）的模块必须显式登记', () => {
    const testOnly = modules
      .filter(({ referrers }) => referrers.size > 0)
      .filter(({ referrers }) => Array.from(referrers).every(isTestFile))
      .map(({ file }) => toTeamRelative(file))
      .sort();

    expect(testOnly).toEqual([...TEST_ONLY_MODULES].sort());

    for (const entry of TEST_ONLY_MODULES) {
      expect(existsSync(join(TEAM_DIR, entry)), `登记项已不存在：${entry}`).toBe(true);
    }
  });
});

/**
 * 守卫：单文件内的**导出级**收敛（`EXPORT_CONVERGENCE` 登记表）。
 *
 * 文件级守卫（上面三条）有个盲区：只要文件里**任意一个**导出被 import，整个文件就算「活」，
 * 里面剩下的零引用导出可以无限期躺着。`WorkflowEditor.tsx` 就是这样 —— 三个导出里
 * `WorkflowSelector`（T-07）与 `WorkflowEditor`（T-06）零引用，只有 `AdapterConfigPanel` 是活的，
 * 而文件级守卫一直判它「存活」，于是 TB-012 被误登记成「给编辑器补三态」的 UI 缺陷。
 *
 * 判据：登记表里每个文件的导出集合必须**恰为** `allowed`。想往登记文件里加导出，请先确认
 * 真实使用者，再改登记表 —— 那条断言就是变更审阅点。登记项文件必须存在、`reason` 非空
 * （与 `KNOWN_ORPHANS` 同口径），否则改名 / 删文件会让登记表悄悄失效、守着一段不存在的代码。
 *
 * **为什么暂不一次性推广到全目录（2026-12-04 首测 → 2026-12-09 复核纠错）**：首测按
 * 「import 说明符 + 具名绑定 + barrel 再导出传递」扫出 `runtime/shared/**` 零引用导出 52 个，
 * 但**那一版统计把「被 `content-kit/index.ts` 再导出」当成了消费者**，三项明细是错的。
 * 2026-12-09 用 `grep -lw <标识符>` 排除定义文件 / `*.test.*` / barrel 后实测：
 * - `content-kit/MetricGrid.tsx` 原记「组件级真死」→ 实际 **12 个真实消费者**
 *   （`tabs/metrics/{UsageView,TimingView,SessionStatsPanel,shared-session-usage-view,…}`、
 *   `tabs/overview/{OverviewTab,SharedSessionHealthView,…}`、`tabs/conversation/shared-session-flow-view`）；
 * - `content-kit/content-kit-tokens.ts` 原记「11/20 死」→ 实际 **3/20 死**
 *   （`CK_ACCENT_SOFT` / `CK_ACCENT_BORDER` / `ckToneSoftBg`）；
 * - `content-kit/StatCard.tsx`（11 个消费者）/ `MiniBar.tsx`（1 个消费者）原记「只有自己单测在跑」→ 两者都活。
 * 复核后仍成立的死导出中，`content-kit/` 那个零消费者的迷你折线图组件（唯一引用者是 barrel +
 * 自己的单测）**已于 2026-12-12 按 TB-019 连根拔**：文件 + barrel 再导出 + 自己单测一并删除
 * —— 组件名不写在这里，理由同 TB-018 处理旧文件名：保留字面量会让「按名 grep 是否还有残留」
 * 永远查不干净，溯源看台账 TB-019 与 `team-20261212-TB019-*` 方案文档。它是「barrel 不是消费者」
 * 这条判据的第一个实际战果 —— 文件级守卫全程判 `content-kit/` 存活，完全没看见它。余下仍成立的
 * 死导出：`team-runtime-shared.tsx` 的 `SURFACE_STYLE`（仅同文件展开）与 `CONV_TYPE_META`
 * （零引用，已删）、以及 `TeamIcons.tsx` 的 38 个未接线图标（抽样复核成立）。见台账 TB-016。
 * **教训**：barrel 自身**不是**消费者 —— 跳过 barrel 会把活组件误判成死代码（首测踩到的坑），
 * 把 barrel 当消费者则会漏掉真死导出，两个方向都得防。
 *
 * 另一个坑：**不要**用按名 grep 代替具名绑定解析 —— import **路径字符串**
 * （`'…/AdapterConfigPanel.js'`）会让同名导出看起来有引用，这正是 TB-009 / TB-012 连错两次的原因。
 */
const EXPORT_CONVERGENCE: Record<string, { allowed: string[]; reason: string }> = {
  'runtime/shared/AdapterConfigPanel.tsx': {
    allowed: ['AdapterConfigPanel'],
    reason:
      '原 `WorkflowEditor.tsx`，2026-12-04 按 TB-013 改名（原名与唯一导出不符，且历史上与已删的 ' +
      '`shared/AdapterConfigPanel.tsx` 撞过同名导出）。另两个导出 `WorkflowSelector` / ' +
      '`WorkflowEditor` 已于 TB-012 实测全仓零具名引用后删除；要再加导出必须先确认真实使用者。',
  },
  'runtime/shared/team-runtime-shared.tsx': {
    allowed: [
      'MSG_TYPE_META',
      'PANEL_STYLE',
      'PRIORITY_META',
      'REVIEW_STATUS_META',
      'REVIEW_TYPE_META',
      'SHELL_BACKGROUND',
      'TREND_META',
    ],
    reason:
      '2026-12-09 按 TB-016 收敛：`CONV_TYPE_META` 全仓零具名引用已删除（会话卡片类型元信息实际由 ' +
      '`MSG_TYPE_META` 承担），`SURFACE_STYLE` 去掉 `export`（唯一消费者是同文件 `PANEL_STYLE` 展开）。' +
      '剩余 7 个导出在 `pages/team/**` 都有真实消费者（`PANEL_STYLE` 9 处、`SHELL_BACKGROUND` / ' +
      '`PRIORITY_META` / `MSG_TYPE_META` / `REVIEW_*_META` / `TREND_META` 各在 tabs 或 views 里被 import）；' +
      '要再加导出必须先确认真实使用者，再改本登记表。',
  },
};

describe('导出收敛登记表', () => {
  for (const [entry, { allowed, reason }] of Object.entries(EXPORT_CONVERGENCE)) {
    it(`${entry} 的导出集合必须恰为登记值`, () => {
      const absolutePath = join(TEAM_DIR, entry);

      expect(existsSync(absolutePath), `登记项已不存在：${entry}`).toBe(true);
      expect(reason.trim().length, `登记项缺收敛原因：${entry}`).toBeGreaterThan(0);
      expect(extractExportNames(readFileSync(absolutePath, 'utf8'))).toEqual([...allowed].sort());
    });
  }
});
