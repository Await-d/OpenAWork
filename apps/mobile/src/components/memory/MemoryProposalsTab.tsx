import { StyleSheet, View } from 'react-native';
import type { MemoriesClient, MemoryEntry } from '@openAwork/web-client';
import { Chip } from '../ui';
import { layoutSpacing } from '../../theme/spacing';
import { MemoryHistorySection } from './MemoryHistorySection';
import { MemoryProposalsSection } from './MemoryProposalsSection';

export type GovernanceSection = 'proposals' | 'revisions';

interface MemoryProposalsTabProps {
  client: MemoriesClient;
  token: string;
  section: GovernanceSection;
  onSectionChange: (section: GovernanceSection) => void;
  selectedMemory: MemoryEntry | null;
  onGoToMemories: () => void;
}

export function MemoryProposalsTab({
  client,
  token,
  section,
  onSectionChange,
  selectedMemory,
  onGoToMemories,
}: MemoryProposalsTabProps) {
  return (
    <View style={styles.container}>
      <View style={styles.sectionSwitch}>
        <Chip
          label="候选提议"
          tone="accent"
          selected={section === 'proposals'}
          onPress={() => {
            onSectionChange('proposals');
          }}
        />
        <Chip
          label={selectedMemory ? `版本历史 · ${selectedMemory.key}` : '版本历史'}
          tone="accent"
          selected={section === 'revisions'}
          onPress={() => {
            onSectionChange('revisions');
          }}
        />
      </View>
      {section === 'proposals' ? (
        <MemoryProposalsSection client={client} token={token} />
      ) : (
        <MemoryHistorySection
          key={selectedMemory?.id ?? 'no-memory'}
          client={client}
          token={token}
          selectedMemory={selectedMemory}
          onGoToMemories={onGoToMemories}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  sectionSwitch: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: layoutSpacing.pageHorizontal,
    paddingBottom: 8,
  },
});
