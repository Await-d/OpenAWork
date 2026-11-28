/**
 * React 版本对齐检查。
 *
 * 为什么需要它
 * ------------
 * `apps/web`、`apps/desktop`、`packages/shared-ui` 是同一份 React 运行时的三个消费者
 * （桌面端直接相对导入 Web 页面，shared-ui 是两端共用的组件包）。三者只要声明出不同的
 * 版本范围，`bun install` 就会解析出**多份 React**：hooks 会在两份 instance 之间错乱
 * （典型表现是 `Invalid hook call` / `useContext` 拿到另一份的 context），而
 * `@testing-library/react` 依赖 `react-dom` 与 `react` 是同一份，跨版本时会以
 * `TypeError: React.act is not a function` 之类的形式炸在测试里。
 *
 * 更隐蔽的一条：**库包把 react 写进 `dependencies`** 会强制为它自己链接一份 react，
 * 即使同时声明了 `peerDependencies`。于是消费方（版本不同）会同时持有自己那份和
 * 库里那份 —— 这正是 shared-ui 早先声明 `react: ^19.0.0`（dependencies）+
 * `react-dom: ^19.2.4`（devDependencies）时出现分叉的机制。库包必须**只**声明
 * peerDependencies，devDependencies 仅供自身测试/构建。
 *
 * 唯一允许的例外
 * --------------
 * `apps/mobile` 的 `react` / `react-dom` 由 **Expo SDK 钉死**（Expo SDK 55 对齐
 * React 19.2.x，`expo-router` 的 peer 把 `react-server-dom-webpack` 锁在 `~19.2.4`）。
 * 它是独立运行时、且**不依赖 shared-ui**，所以不参与本对齐，但必须保持**精确版本**
 * （不允许 `^` / `~`），以便与 Expo 的期望版本逐字一致。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();

/** 必须彼此一致声明版本的包。 */
const ALIGNED_PACKAGES = ['apps/web', 'apps/desktop', 'packages/shared-ui'];

/** 由 Expo SDK 钉住、不参与对齐的包。 */
const EXPO_MANAGED_PACKAGES = ['apps/mobile'];

/**
 * 库包：react 必须**只**出现在 peerDependencies。
 *
 * 应用（`apps/*`）是运行时宿主，把 react 写在 dependencies 里是对的 —— 它就是要
 * 安装并拥有这份运行时。库包相反：它不该决定消费方用哪个 React，写进 dependencies
 * 会强制为自己链接一份，与消费方那份并存。
 */
const LIBRARY_PACKAGES = ['packages/shared-ui'];

/** 需要对齐的依赖名。 */
const ALIGNED_DEPENDENCIES = ['react', 'react-dom', '@types/react', '@types/react-dom'];

/** 版本范围的唯一来源（Web 是主 UI 宿主）。 */
const CANONICAL_SOURCE = 'apps/web';

const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

function readManifest(workspacePath) {
  const manifestPath = path.join(rootDir, workspacePath, 'package.json');
  if (!existsSync(manifestPath)) {
    return null;
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

function findDeclaration(manifest, dependencyName) {
  for (const section of DEPENDENCY_SECTIONS) {
    const declared = manifest?.[section]?.[dependencyName];
    if (typeof declared === 'string') {
      return { section, version: declared };
    }
  }
  return null;
}

function isExactVersion(version) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version);
}

const errors = [];

const canonicalManifest = readManifest(CANONICAL_SOURCE);
if (canonicalManifest === null) {
  errors.push(`找不到基准包 ${CANONICAL_SOURCE}/package.json`);
}

const canonicalVersions = Object.fromEntries(
  ALIGNED_DEPENDENCIES.map((dependencyName) => [
    dependencyName,
    findDeclaration(canonicalManifest, dependencyName)?.version ?? null,
  ]),
);

for (const dependencyName of ALIGNED_DEPENDENCIES) {
  if (canonicalVersions[dependencyName] === null) {
    errors.push(`${CANONICAL_SOURCE} 未声明 ${dependencyName}（它是版本基准，必须声明）`);
  }
}

for (const workspacePath of ALIGNED_PACKAGES) {
  const manifest = readManifest(workspacePath);
  if (manifest === null) {
    errors.push(`找不到 ${workspacePath}/package.json`);
    continue;
  }
  for (const dependencyName of ALIGNED_DEPENDENCIES) {
    const declared = findDeclaration(manifest, dependencyName);
    if (declared === null) {
      errors.push(`${workspacePath} 未声明 ${dependencyName}（必须与 ${CANONICAL_SOURCE} 一致）`);
      continue;
    }
    if (declared.version !== canonicalVersions[dependencyName]) {
      errors.push(
        `${workspacePath} 的 ${dependencyName} 是 ${declared.version}，` +
          `与 ${CANONICAL_SOURCE} 的 ${canonicalVersions[dependencyName]} 不一致` +
          `（所在段：${declared.section}）`,
      );
    }
  }
}

// 库包不得把 react / react-dom 放进 dependencies —— 那会为它自己强制链接一份副本。
for (const workspacePath of LIBRARY_PACKAGES) {
  const manifest = readManifest(workspacePath);
  if (manifest === null) continue;
  for (const dependencyName of ['react', 'react-dom']) {
    if (typeof manifest.dependencies?.[dependencyName] === 'string') {
      errors.push(
        `${workspacePath} 把 ${dependencyName} 写在 dependencies 里：` +
          `库包/应用共用运行时只能声明 peerDependencies（自身测试用 devDependencies），` +
          `否则消费方版本不同时会解析出两份 React`,
      );
    }
  }
}

// Expo 钉住的包：react / react-dom 必须是精确版本。
for (const workspacePath of EXPO_MANAGED_PACKAGES) {
  const manifest = readManifest(workspacePath);
  if (manifest === null) continue;
  for (const dependencyName of ['react', 'react-dom']) {
    const declared = findDeclaration(manifest, dependencyName);
    if (declared === null) continue;
    if (!isExactVersion(declared.version)) {
      errors.push(
        `${workspacePath} 的 ${dependencyName} 是 ${declared.version}：` +
          `由 Expo SDK 钉住的版本必须写成精确版本（不带 ^ / ~），` +
          `否则 bun 会解析到 SDK 未验证的版本`,
      );
    }
  }
}

if (errors.length > 0) {
  console.error('React 版本对齐检查失败：\n');
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
  console.error(
    '\n基准版本：' +
      ALIGNED_DEPENDENCIES.map((name) => `${name}@${canonicalVersions[name] ?? '?'}`).join(', '),
  );
  console.error('详见 scripts/check-react-alignment.mjs 的顶部说明。');
  process.exit(1);
}

console.log(
  'React 版本对齐通过：' +
    ALIGNED_DEPENDENCIES.map((name) => `${name}@${canonicalVersions[name]}`).join(', ') +
    `（${ALIGNED_PACKAGES.join(' / ')} 一致；${EXPO_MANAGED_PACKAGES.join(' / ')} 由 Expo 精确钉住）`,
);
