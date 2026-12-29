/**
 * 遍历工作区时按 basename 命中的跳过集合（VCS / 依赖 / 构建 / 工具状态）。
 *
 * 这里区分三个集合，而不是一份「合并大名单」，因为三个消费方的语义不同：
 *
 * - {@link WORKSPACE_CORE_IGNORED_DIRS}：**agent 文件遍历工具**（`list` / `tree`
 *   / `glob` / `grep`）的既有 denylist，只含 VCS 元数据与依赖/虚拟环境目录。
 *   这份集合一旦增长，就会让 agent 看不到某些真实目录（例如 `build/`、`out/`、
 *   `temp/` 里可能存着可读产物或提交过的源码），因此**只做常量收敛，不放宽或
 *   收紧语义**。
 * - {@link WORKSPACE_TREE_IGNORED_DIRS}：**前端文件树**（`GET /workspace/tree`）
 *   的剪枝集合，**只有 `node_modules`**。
 * - {@link WORKSPACE_SEARCH_IGNORED_DIRS}：**扁平索引 / 检索**入口
 *   （`@` 文件提及索引 `/workspace/files/search`、按名查找 `/workspace/find-by-name`、
 *   全文搜索 `/workspace/search`）的剪枝集合，在树集合之外再剪 VCS 元数据。
 *
 * ## 为什么文件树只剪 `node_modules`
 *
 * 树的浏览是**逐层按需展开**的（前端每次请求只拉一层或两层，`MAX_ENTRIES = 500`
 * 兜住单次响应体量），因此「某个目录里有几万个文件」只影响展开它那一层的成本。
 * 唯一值得无条件排除的是 `node_modules`——它动辄数十万文件、且内容全是第三方依赖，
 * 展开它既没有信息量也会把 500 条预算一次吃光。除此之外的目录（`.git`、`dist`、
 * `temp`、`deploy`、`.vscode`、`.husky`、`.codex`…）都可能装着用户当下想看的东西，
 * 用一份与具体项目无关的常量替用户决定「什么值得看」是错误的取舍：
 * 用户看不到 `.git` 或 `deploy` 时只会以为是缺陷，而不是被保护了。
 *
 * 用户仍可用工作区的 `.agentignore` 表达「这些目录不要给 agent 写」，但那是
 * **写保护**（write / edit / patch 等拒绝），不是树的可见性或读取限制——
 * 两者不要混用。
 *
 * ## 为什么索引 / 搜索仍要剪 `.git`
 *
 * 这两个入口是**一次性遍历整个工作区**、而不是逐层展开：
 *
 * - `@` 提及索引把文件收集成扁平列表，默认上限 20000 条（硬顶 50000）；
 * - 全文搜索逐文件 `stat` + 读内容。
 *
 * `.git` 里的对象文件名是 40 位 hash，对「按名提及」和「按内容搜索」都零价值，
 * 但数量极大（本仓库实测 27725 个文件 / 242MB）。放进索引会先把 20000 条配额吃满，
 * 让真实源码文件从 `@` 提及里消失；放进全文搜索则要逐个读压缩的二进制对象。
 * 因此索引 / 搜索侧的剪枝**刻意比树更严**，这不是不一致，而是两种遍历方式
 * 对「目录规模」的敏感度不同。
 *
 * 叶子模块，零导入：文件索引及其测试必须在没有 db / env 的情况下仍可加载。
 * 真正的 `.gitignore` / agentignore 语义由 `AgentIgnoreManager` 按工作区根处理，
 * 这里只处理与具体项目无关的通用依赖目录；committed 源码目录（如 `bin`、`obj`）
 * 绝不进入任一集合。
 *
 * ## `.gitignore` 只管「不提交」，不管「看不看得见」
 *
 * `@` 索引（`/workspace/files/search`）的剪枝判据是「硬编码集合 + 内置敏感模式」
 * （`shouldProtectForRead`），**`.gitignore` 与 `.agentignore` 等排除策略都不参与**。
 * `.gitignore` 表达的是「这些内容不进版本库」，`.agentignore` 约束的是写入，两者都
 * 不应决定读取 / 展示可见性——用它们推导可见性，会让 `temp/`、`dist/`、`deploy/`
 * 或 `.agentdocs/workflow/` 这类目录在 `@` 里整片消失且没有任何解释。放开后产物目录
 * 会真的进索引（本仓库实测 `temp/` 796 条、`apps/web/dist/` 1791 条），配额（默认
 * 20000）因此更早被吃满、BFS 尾部的深层源码更早被截断——这是明确的取舍，不要为省
 * 配额把 `.gitignore` 加回来。写保护不受影响：`.gitignore` 命中的文件仍然能被列出，
 * 写入 / 编辑由 `shouldProtect` 那条链路决定。
 */

/** agent 文件遍历工具的 denylist：仅 VCS 元数据与依赖目录，语义不得变更。 */
export const WORKSPACE_CORE_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '__pycache__',
  '.DS_Store',
  '.vs',
  '.idea',
  '.omo',
  '.venv',
  'target',
  'coverage',
]);

/**
 * 前端文件树的剪枝集合：**只有 `node_modules`**。
 *
 * 消费方：`routes/workspace.ts` — `GET /workspace/tree`。
 *
 * 判据是「这个目录里是不是必然只有第三方依赖、展开它一定没有信息量」。除
 * `node_modules` 外没有目录满足该判据：`.git` / `dist` / `temp` / `deploy` /
 * `.vscode` 里都可能有用户当下要看的文件。**不要**把构建产物、工具状态、IDE
 * 配置加进来——加进去的后果是用户在自己的工作台里看不到自己仓库的目录，
 * 且没有任何提示说明为什么。
 *
 * **不影响** `.gitignore` / `.agentignore` 的写保护：那些规则约束的是 write / edit
 * 能否落盘，树的可见性不归它们管（读取 / 展示也不受 `.agentignore` 排除影响）。
 */
export const WORKSPACE_TREE_IGNORED_DIRS: ReadonlySet<string> = new Set(['node_modules']);

/**
 * 扁平索引 / 检索的剪枝集合：树集合 + VCS 元数据与依赖库。
 *
 * 消费方（三处共用同一份，不得各自复制名单）：
 * - `workspace/workspace-file-index.ts` — `GET /workspace/files/search`（`@` 提及）；
 * - `routes/workspace-search-routes.ts` — `GET /workspace/find-by-name` 与 `GET /workspace/search`。
 *
 * 比 {@link WORKSPACE_TREE_IGNORED_DIRS} 多剪 `.git` / `.hg` / `.svn` 与包管理器
 * 存储：这些入口一次性遍历整个工作区，VCS 对象与依赖缓存的 hash 文件名会挤满
 * 索引配额、拖慢全文扫描（见文件头注释）。构建产物（`dist` / `build` / `out` /
 * `target` / `coverage`）、工具状态（`.husky` / `.codegraph` / `.claude`）与 IDE
 * 配置（`.vscode` / `.idea`）**仍不在集合里**——它们属于「项目相关噪音」，
 * 由该仓库自己的 `.gitignore` 表达；`.agentignore` 只约束写入，不参与检索剪枝。
 */
export const WORKSPACE_SEARCH_IGNORED_DIRS: ReadonlySet<string> = new Set([
  ...WORKSPACE_TREE_IGNORED_DIRS,
  // 依赖库 / 包管理器存储
  '.pnpm-store',
  '.yarn',
  // Python 虚拟环境与字节码缓存
  '.venv',
  'venv',
  '__pycache__',
  // VCS 元数据 / OS 垃圾
  '.git',
  '.hg',
  '.svn',
  '.DS_Store',
]);
