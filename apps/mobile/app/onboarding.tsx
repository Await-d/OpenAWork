import { ActivityIndicator, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useAuthStore } from '../src/store/auth';
import { colors } from '../src/theme/colors';

/**
 * 旧版 Host/Client/Cloud 向导入口已收口到标准首次连接流程：
 * 已登录回工作台首页，未登录进入连接方式选择页，避免进入不会持久化
 * Provider/Workspace 的旧向导。
 */
export default function OnboardingRedirectScreen() {
  const { accessToken, isLoading } = useAuthStore();

  if (isLoading) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: colors.bgBase,
        }}
      >
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  return <Redirect href={accessToken ? '/home' : '/connection'} />;
}
