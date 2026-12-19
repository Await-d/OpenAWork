import type { WorkbenchColumn } from './home-workbench.types.js';

export interface HomeWorkbenchMinimapProps {
  readonly columns: readonly WorkbenchColumn[];
  readonly onSelectGroup: (groupId: string) => void;
}

export function HomeWorkbenchMinimap({ columns, onSelectGroup }: HomeWorkbenchMinimapProps) {
  if (columns.length === 0) {
    return null;
  }
  const groupCount = columns.reduce((count, column) => count + column.groups.length, 0);
  return (
    <aside className="wb-minimap" aria-label="画布地图">
      <div className="wb-minimap-head">
        <span>画布地图</span>
        <span>{groupCount} 组</span>
      </div>
      <div className="wb-minimap-grid">
        {columns.map((column) => (
          <div key={column.key} className="wb-minimap-col">
            {column.groups.map((group) => (
              <button
                key={group.id}
                type="button"
                className={`wb-minimap-block wb-tone-${group.tone}`}
                title={group.title}
                onClick={() => onSelectGroup(group.id)}
              >
                <span className="wb-minimap-block-title">{group.title}</span>
                <span className="wb-minimap-block-count">{group.tasks.length}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
      <p className="wb-minimap-note">点击分组定位</p>
    </aside>
  );
}
