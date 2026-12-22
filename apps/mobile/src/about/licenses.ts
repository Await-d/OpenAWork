/**
 * 「开源许可」页面的纯数据逻辑：依赖元信息、排序与搜索过滤。
 *
 * 依赖名称与版本从 `apps/mobile/package.json` 的 `dependencies` 读取（由页面传入），
 * 许可证与说明在这里维护。许可证取值以各依赖
 * `node_modules/<pkg>/package.json` 的 `license` 字段为准；未声明的包统一显示
 * 「未声明」，不臆造许可证名称。
 */

export const UNDECLARED_LICENSE = '未声明';

export const LICENSE_SCREEN_NOTE =
  '本页仅列出移动端主要生产依赖；完整许可证文本随各依赖包一同分发，可在 node_modules 对应包目录中查看。';

export interface LicenseMetadata {
  license: string;
  note: string;
}

export type DependencyMap = Readonly<Record<string, string>>;

export interface LicenseEntry {
  name: string;
  version: string;
  license: string;
  note: string;
}

export const LICENSE_METADATA: Readonly<Record<string, LicenseMetadata>> = {
  '@expo/metro-runtime': {
    license: 'MIT',
    note: 'Expo Metro 运行时，支撑 Web 端打包与运行',
  },
  '@expo/vector-icons': {
    license: 'MIT',
    note: 'Expo 图标集（Ionicons 等）',
  },
  '@openAwork/agent-core': {
    license: UNDECLARED_LICENSE,
    note: 'OpenAWork 工作区内部包：Agent 核心逻辑',
  },
  '@openAwork/artifacts': {
    license: UNDECLARED_LICENSE,
    note: 'OpenAWork 工作区内部包：产物模型',
  },
  '@openAwork/shared': {
    license: UNDECLARED_LICENSE,
    note: 'OpenAWork 工作区内部包：共享类型与工具',
  },
  '@openAwork/web-client': {
    license: UNDECLARED_LICENSE,
    note: 'OpenAWork 工作区内部包：网关 API 客户端',
  },
  '@react-native-async-storage/async-storage': {
    license: 'MIT',
    note: '本地键值持久化存储',
  },
  '@react-native-community/netinfo': {
    license: 'MIT',
    note: '网络连接状态监听',
  },
  '@sentry/react-native': {
    license: 'MIT',
    note: '崩溃与错误监控 SDK',
  },
  expo: {
    license: 'MIT',
    note: 'Expo 应用运行时与构建工具链',
  },
  'expo-camera': {
    license: 'MIT',
    note: '相机权限与拍摄能力',
  },
  'expo-constants': {
    license: 'MIT',
    note: '应用配置与运行时常量',
  },
  'expo-dev-client': {
    license: 'MIT',
    note: '自定义开发客户端支持',
  },
  'expo-document-picker': {
    license: 'MIT',
    note: '文档选择器',
  },
  'expo-file-system': {
    license: 'MIT',
    note: '本地文件读写',
  },
  'expo-font': {
    license: 'MIT',
    note: '自定义字体加载',
  },
  'expo-linking': {
    license: 'MIT',
    note: '外部链接与深链打开',
  },
  'expo-router': {
    license: 'MIT',
    note: '基于文件路由的 Expo 导航方案',
  },
  'expo-secure-store': {
    license: 'MIT',
    note: '安全凭据存储（Keychain / Keystore）',
  },
  'expo-speech-recognition': {
    license: 'MIT',
    note: '语音识别输入',
  },
  'expo-sqlite': {
    license: 'MIT',
    note: '本地 SQLite 会话数据库',
  },
  'expo-status-bar': {
    license: 'MIT',
    note: '状态栏样式控制',
  },
  'expo-updates': {
    license: 'MIT',
    note: 'OTA 更新与热更新',
  },
  react: {
    license: 'MIT',
    note: 'UI 组件库核心',
  },
  'react-dom': {
    license: 'MIT',
    note: 'React DOM 渲染器（Expo Web 兼容）',
  },
  'react-native': {
    license: 'MIT',
    note: 'React Native 跨平台 UI 框架',
  },
  'react-native-safe-area-context': {
    license: 'MIT',
    note: '安全区适配',
  },
  'react-native-screens': {
    license: 'MIT',
    note: '原生屏幕容器优化',
  },
  zustand: {
    license: 'MIT',
    note: '轻量状态管理',
  },
};

export function buildLicenseEntries(
  dependencies: DependencyMap,
  metadata: Readonly<Record<string, LicenseMetadata>> = LICENSE_METADATA,
): LicenseEntry[] {
  return Object.entries(dependencies)
    .map(([name, version]) => {
      const meta = metadata[name];
      return {
        name,
        version: version.trim() || '—',
        license: meta?.license ?? UNDECLARED_LICENSE,
        note: meta?.note ?? '未收录说明',
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function filterLicenseEntries(
  entries: readonly LicenseEntry[],
  query: string,
): LicenseEntry[] {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return [...entries];
  return entries.filter((entry) =>
    [entry.name, entry.version, entry.license, entry.note].some((field) =>
      field.toLowerCase().includes(keyword),
    ),
  );
}
