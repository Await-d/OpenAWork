import { useCallback, useMemo, useState } from 'react';
import { KeyboardAvoidingView, Platform, StyleSheet, View } from 'react-native';
import { createMemoriesClient, type MemoryEntry } from '@openAwork/web-client';
import { Chip, ScreenHeader } from '../ui';
import { Screen } from '../Screen';
import { useAuthStore } from '../../store/auth';
import { layoutSpacing } from '../../theme/spacing';
import { MemoriesTab } from './MemoriesTab';
import { MemoryRulesTab } from './MemoryRulesTab';
import { MemoryProposalsTab, type GovernanceSection } from './MemoryProposalsTab';
import { MemoryMaintenanceTab } from './MemoryMaintenanceTab';
import { EmptyBlock } from './MemoryCenterShared';

type MemoryCenterTab = 'memories' | 'rules' | 'governance' | 'maintenance';

const TABS: ReadonlyArray<{ id: MemoryCenterTab; label: string }> = [
  { id: 'memories', label: '记忆' },
  { id: 'rules', label: '规则' },
  { id: 'governance', label: '候选与历史' },
  { id: 'maintenance', label: '维护' },
];

export function MemoryCenterScreen() {
  const accessToken = useAuthStore((state) => state.accessToken);
  const gatewayUrl = useAuthStore((state) => state.gatewayUrl);
  const client = useMemo(() => createMemoriesClient(gatewayUrl), [gatewayUrl]);

  const [activeTab, setActiveTab] = useState<MemoryCenterTab>('memories');
  const [governanceSection, setGovernanceSection] = useState<GovernanceSection>('proposals');
  const [selectedMemory, setSelectedMemory] = useState<MemoryEntry | null>(null);

  const handleSelectHistory = useCallback((memory: MemoryEntry) => {
    setSelectedMemory(memory);
    setGovernanceSection('revisions');
    setActiveTab('governance');
  }, []);

  const handleGoToMemories = useCallback(() => {
    setActiveTab('memories');
  }, []);

  if (!accessToken) {
    return (
      <Screen>
        <ScreenHeader title="记忆中心" />
        <View style={styles.fallback}>
          <EmptyBlock
            icon="lock-closed-outline"
            title="请先登录并连接网关"
            description="登录后可管理长期记忆、结构化规则、候选提议与整理报告。"
          />
        </View>
      </Screen>
    );
  }

  return (
    <Screen>
      <ScreenHeader title="记忆中心" />
      <View style={styles.tabBar}>
        {TABS.map((tab) => (
          <Chip
            key={tab.id}
            label={tab.label}
            tone="accent"
            selected={activeTab === tab.id}
            onPress={() => {
              setActiveTab(tab.id);
            }}
          />
        ))}
      </View>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {activeTab === 'memories' ? (
          <MemoriesTab client={client} token={accessToken} onSelectHistory={handleSelectHistory} />
        ) : null}
        {activeTab === 'rules' ? <MemoryRulesTab client={client} token={accessToken} /> : null}
        {activeTab === 'governance' ? (
          <MemoryProposalsTab
            client={client}
            token={accessToken}
            section={governanceSection}
            onSectionChange={setGovernanceSection}
            selectedMemory={selectedMemory}
            onGoToMemories={handleGoToMemories}
          />
        ) : null}
        {activeTab === 'maintenance' ? (
          <MemoryMaintenanceTab client={client} token={accessToken} />
        ) : null}
      </KeyboardAvoidingView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  tabBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: layoutSpacing.pageHorizontal,
    paddingBottom: 10,
  },
  fallback: {
    paddingHorizontal: layoutSpacing.pageHorizontal,
    paddingTop: 24,
  },
});
