import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import mobilePackage from '../package.json';
import { Screen } from '../src/components/Screen';
import { ScreenHeader, SearchField, StatusBadge, SurfaceCard } from '../src/components/ui';
import { useBottomNavContentInset } from '../src/layout/use-bottom-nav-inset';
import {
  LICENSE_SCREEN_NOTE,
  UNDECLARED_LICENSE,
  buildLicenseEntries,
  filterLicenseEntries,
} from '../src/about/licenses';
import { colors } from '../src/theme/colors';
import { radii } from '../src/theme/radii';
import { textPresets } from '../src/theme/typography';

const mobileDependencies: Record<string, string> = { ...mobilePackage.dependencies };
const LICENSE_ENTRIES = buildLicenseEntries(mobileDependencies);

/** 开源许可：列出移动端主要生产依赖的名称、声明版本、许可证与用途说明。 */
export default function LicensesScreen() {
  const [query, setQuery] = useState('');
  const bottomInset = useBottomNavContentInset();
  const entries = useMemo(() => filterLicenseEntries(LICENSE_ENTRIES, query), [query]);
  const total = LICENSE_ENTRIES.length;
  const trimmedQuery = query.trim();

  return (
    <Screen>
      <ScreenHeader title="开源许可" />
      <SearchField
        value={query}
        onChangeText={setQuery}
        placeholder="搜索包名、许可证或说明"
        returnKeyType="search"
        containerStyle={styles.searchField}
      />
      <ScrollView
        style={styles.container}
        contentContainerStyle={[styles.content, { paddingBottom: bottomInset + 24 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <SurfaceCard variant="soft" radius="lg" padding={14} style={styles.noteCard}>
          <Text style={styles.noteTitle}>依赖与许可证说明</Text>
          <Text style={styles.noteText}>{LICENSE_SCREEN_NOTE}</Text>
          <Text style={styles.noteMeta}>
            共 {total} 个生产依赖 · 版本号来自 apps/mobile/package.json 声明
          </Text>
        </SurfaceCard>

        <Text style={styles.resultMeta}>
          {trimmedQuery ? `匹配 ${entries.length} / ${total} 项` : `全部 ${total} 项`}
        </Text>

        {entries.length === 0 ? (
          <SurfaceCard variant="default" radius="lg" padding={16} style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>没有匹配的依赖</Text>
            <Text style={styles.emptyText}>换个关键词试试，例如 MIT、expo 或 react。</Text>
          </SurfaceCard>
        ) : (
          <View style={styles.list}>
            {entries.map((entry) => (
              <SurfaceCard
                key={entry.name}
                variant="default"
                radius="lg"
                padding={14}
                style={styles.card}
              >
                <View style={styles.cardHeader}>
                  <Text style={styles.packageName} numberOfLines={1}>
                    {entry.name}
                  </Text>
                  <StatusBadge
                    tone={entry.license === UNDECLARED_LICENSE ? 'muted' : 'success'}
                    label={entry.license}
                  />
                </View>
                <View style={styles.metaRow}>
                  <Text style={styles.versionLabel}>版本</Text>
                  <Text style={styles.versionValue}>{entry.version}</Text>
                </View>
                <Text style={styles.note}>{entry.note}</Text>
              </SurfaceCard>
            ))}
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: {
    paddingHorizontal: 16,
    paddingTop: 4,
    gap: 12,
  },
  searchField: { marginBottom: 10 },
  noteCard: { gap: 6 },
  noteTitle: { ...textPresets.label, color: colors.textStrong, fontWeight: '700' },
  noteText: { ...textPresets.bodySmall, color: colors.textDefault, lineHeight: 19 },
  noteMeta: { ...textPresets.caption, color: colors.textMuted, lineHeight: 16 },
  resultMeta: {
    ...textPresets.label,
    color: colors.textMuted,
    fontWeight: '700',
    paddingHorizontal: 2,
  },
  list: { gap: 10 },
  card: { gap: 8 },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  packageName: {
    ...textPresets.body,
    color: colors.textStrong,
    fontWeight: '700',
    flex: 1,
    minWidth: 0,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  versionLabel: {
    ...textPresets.caption,
    color: colors.textMuted,
    fontWeight: '700',
    borderRadius: radii.xs,
    backgroundColor: colors.surface2,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  versionValue: {
    ...textPresets.code,
    color: colors.textDefault,
    flex: 1,
    minWidth: 0,
  },
  note: { ...textPresets.bodySmall, color: colors.textMuted, lineHeight: 18 },
  emptyCard: { gap: 4 },
  emptyTitle: { ...textPresets.body, color: colors.textStrong, fontWeight: '700' },
  emptyText: { ...textPresets.bodySmall, color: colors.textMuted },
});
