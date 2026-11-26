import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { DispatchEntry } from '/src/pages/dispatches/dispatch-entry.tsx';
import '/src/pages/dispatches/dispatches-page.css';
import '/src/index.css';

type Attempt = Record<string, unknown>;
const attempt = (o: Attempt = {}): Attempt => ({
  id: 'a1',
  number: 1,
  threadId: 't',
  kind: 'initial',
  status: 'succeeded',
  question: null,
  result: '三次会议围绕发布节奏达成一致：先灰度 10%，观察 48 小时无异常再全量。',
  error: null,
  stopRequested: false,
  createdAt: 0,
  finishedAt: 1,
  ...o,
});
const item = (o: Record<string, unknown> = {}) => ({
  id: 'i1',
  title: '概括三次会议的核心结论',
  objective: '概括内容',
  acceptance: '给出三点',
  role: 'summarize',
  hasEarlierAttempts: false,
  attempts: [attempt()],
  ...o,
});
const detail = (o: Record<string, unknown> = {}) => ({
  id: 'd1',
  title: '本周会议纪要整理',
  status: 'running',
  revision: 1,
  request: '整理本周三次会议',
  excerpt: '',
  total: 3,
  succeeded: 1,
  updatedAt: Date.now(),
  selection: { providerId: 'p', modelId: 'mimo-v2' },
  originSessionId: 'sess-1',
  draftItems: [],
  items: [
    item(),
    item({
      id: 'i2',
      title: '提取所有行动项与负责人',
      role: 'extract',
      attempts: [attempt({ id: 'b1', status: 'running', result: null })],
    }),
    item({ id: 'i3', title: '检查结论与原始记录是否一致', role: 'review', attempts: [] }),
  ],
  ...o,
});

const cases: Array<[string, Record<string, unknown>]> = [
  ['running', detail()],
  [
    'partial',
    detail({
      status: 'partial',
      title: '上线检查清单核对',
      succeeded: 2,
      items: [
        item(),
        item({
          id: 'i2',
          title: '整理灰度名单',
          role: 'extract',
          attempts: [
            attempt({ id: 'c1', status: 'failed', result: null, error: 'model-unavailable' }),
          ],
        }),
        item({ id: 'i3', title: '确认回滚脚本可执行', role: 'review', attempts: [] }),
      ],
    }),
  ],
  [
    'done',
    detail({
      status: 'succeeded',
      succeeded: 3,
      items: [item(), item({ id: 'i2' }), item({ id: 'i3' })],
    }),
  ],
];

const index = Number(new URLSearchParams(location.search).get('case') ?? '0');
const [, data] = cases[index] ?? cases[0]!;

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <div className="dispatch-page">
      <div className="dispatch-shell">
        <header className="dispatch-hero">
          <h1>派工</h1>
          <span className="dispatch-hero__count">6 次</span>
          <span className="dispatch-hero__spacer" />
          <a className="dispatch-hero__start" href="#发起">
            在对话里发起 →
          </a>
        </header>
        <p className="dispatch-hero__lede">
          每次派工都在原会话里留有卡片。这里是全部历史，点开看细节。
        </p>
        <DispatchEntry detail={data as never} expanded onToggle={() => undefined} />
      </div>
    </div>
  </MemoryRouter>,
);
