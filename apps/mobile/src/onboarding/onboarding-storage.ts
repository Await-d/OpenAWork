import AsyncStorage from '@react-native-async-storage/async-storage';
import { resolvePostLoginDestination, type PostLoginDestination } from './host-config';

const ONBOARDED_KEY = 'onboarded';
const DEFAULT_WORKSPACE_KEY = 'openwork_default_workspace';

export async function hasCompletedOnboarding(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(ONBOARDED_KEY)) === 'true';
  } catch {
    return false;
  }
}

export async function markOnboardingCompleted(): Promise<void> {
  try {
    await AsyncStorage.setItem(ONBOARDED_KEY, 'true');
  } catch {
    // 存储异常不阻塞登录；下次冷启动可能仍按首次引导流程处理。
  }
}

/**
 * 登录成功后读取「是否已引导过」并写入 onboarded 标记，返回应落地的路由。
 * 必须在写入 onboarded 之前读取旧值，否则首次登录无法进入 Host 配置。
 */
export async function completeLoginOnboarding(): Promise<PostLoginDestination> {
  const wasOnboarded = await hasCompletedOnboarding();
  await markOnboardingCompleted();
  return resolvePostLoginDestination(wasOnboarded);
}

export async function saveDefaultWorkspacePath(path: string): Promise<void> {
  const trimmed = path.trim();
  try {
    if (trimmed.length > 0) {
      await AsyncStorage.setItem(DEFAULT_WORKSPACE_KEY, trimmed);
    } else {
      await AsyncStorage.removeItem(DEFAULT_WORKSPACE_KEY);
    }
  } catch {
    // 忽略存储异常：仅影响后续新建会话的默认工作区绑定。
  }
}

export async function loadDefaultWorkspacePath(): Promise<string> {
  try {
    return (await AsyncStorage.getItem(DEFAULT_WORKSPACE_KEY))?.trim() ?? '';
  } catch {
    return '';
  }
}
