/**
 * 遍历工作区时按 basename 命中的跳过集合（VCS / 依赖 / 构建 / 工具状态）。
 *
 * 这里区分两个集合，而不是一份「合并大名单」，因为两个消费方的语义不同：
 *
 * - {@link WORKSPACE_CORE_IGNORED_DIRS}：**agent 文件遍历工具**（`list` / `tree`
 *   / `glob` / `grep`）的既有 denylist，只含 VCS 元数据与依赖/虚拟环境目录。
 *   这份集合一旦增长，就会让 agent 看不到某些真实目录（例如 `build/`、`out/`、
 *   `temp/` 里可能存着可读产物或提交过的源码），因此**只做常量收敛，不放宽或
 *   收紧语义**。
 * - {@link WORKSPACE_BROWSABLE_IGNORED_DIRS}：**面向用户浏览 / 检索的入口**
 *   （前端文件树 `/workspace/tree`、`@` 文件提及索引 `/workspace/files/search`、
 *   按名查找与全文搜索）的剪枝集合，**只剪依赖库与 VCS 元数据**（`node_modules`、
 *   虚拟环境、包管理器存储、`.git` / `.hg` / `.svn`）。
 *
 * 浏览集合**刻意不从 core 派生**，两者是「各自独立、允许不同」而非「core 的超集」。
 * 浏览入口需要的只是「递归遍历时绝不能进去的巨量依赖目录」；构建产物（`dist` / `build`
 * / `out` / `target` / `coverage`）、工具状态（`.husky` / `.codegraph` / `.claude`）
 * 与 IDE 配置（`.vscode` / `.idea`）里也可能有用户想引用的文件，把它们硬编码进
 * 浏览集合等于用一份与具体项目无关的名单替用户决定什么值得看。这类「项目相关的
 * 噪音」交给该仓库自己的 `.gitignore` / `.agentignore` 表达。
 *
 * 叶子模块，零导入：文件索引及其测试必须在没有 db / env 的情况下仍可加载。
 * 真正的 `.gitignore` / agentignore 语义由 `AgentIgnoreManager` 按工作区根处理，
 * 这里只处理与具体项目无关的通用依赖目录；committed 源码目录（如 `bin`、`obj`）
 * 绝不进入任一集合。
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
 * 面向用户浏览 / 检索的剪枝集合：**只剪依赖库与 VCS 元数据**。
 *
 * 消费方（四处共用同一份，不得各自复制名单）：
 * - `routes/workspace.ts` — `GET /workspace/tree`（前端文件树 / 文件列表）；
 * - `routes/workspace-search-routes.ts` — `GET /workspace/find-by-name` 与 `GET /workspace/search`；
 * - `workspace/workspace-file-index.ts` — `GET /workspace/files/search`（`@` 提及）。
 *
 * 判据是「这个目录里是不是只有依赖包 / 版本库对象，任何文件都不可能值得被
 * 用户看到或引用」——只有这类目录才配得上硬编码。构建产物、工具状态、IDE 配置都
 * 不满足该判据（它们属于「项目相关噪音」，由仓库自己的 ignore 文件表达），因此不列入。
 *
 * **不影响** agent 工具（`list` / `tree` / `glob` / `grep`）——它们用 core 集合。
 */
export const WORKSPACE_BROWSABLE_IGNORED_DIRS: ReadonlySet<string> = new Set([
  // 依赖库 / 包管理器存储
  'node_modules',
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
