import { color } from '../tokens.js';
import { useState } from 'react';
import { QRCodeDisplay } from './QRCodeDisplay.js';
import { QRCodeScanner } from './QRCodeScanner.js';

export type PairingMode = 'host' | 'client';

export interface PairedDevice {
  id: string;
  name: string;
  connectedAt: number;
}

export interface PairingHostProps {
  qrData: string;
  expiresAt: number;
  pairedDevices?: PairedDevice[];
  onRefreshToken?: () => void;
  onDisconnect?: (deviceId: string) => void;
}

export interface PairingClientProps {
  onScanned?: (data: string) => void;
  onManualCode?: (code: string) => void;
  connecting?: boolean;
  error?: string;
}

export interface PairingPanelProps {
  mode?: PairingMode;
  onModeChange?: (mode: PairingMode) => void;
  /**
   * 允许切换的模式。只给一个时**不渲染切换条**。
   *
   * 存在的理由：宿主不一定两种能力都具备——例如「未登录的登录弹窗」里
   * `/pairing/qr` 会返回 401（生成二维码需要已登录），此时渲染「主机（桌面端）」
   * 按钮就是一张点不动的死按钮；而登录场景下用户真正需要的是「客户端」——
   * 粘贴配对码换令牌。默认两种都允许，保持既有宿主行为不变。
   */
  allowedModes?: readonly PairingMode[];
  host?: PairingHostProps;
  client?: PairingClientProps;
}

function HostView({ host }: { host: PairingHostProps }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, alignItems: 'center' }}>
      <div style={{ fontSize: 12, color: 'var(--fg-muted)', textAlign: 'center' }}>
        在其他设备上扫描此二维码以连接
      </div>
      <QRCodeDisplay
        qrData={host.qrData}
        expiresAt={host.expiresAt}
        onRefresh={host.onRefreshToken}
        size={180}
      />
      {host.pairedDevices && host.pairedDevices.length > 0 && (
        <div style={{ width: '100%' }}>
          <div
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--fg-muted)',
              marginBottom: 6,
            }}
          >
            已配对设备
          </div>
          {host.pairedDevices.map((d) => (
            <div
              key={d.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '5px 8px',
                background: 'var(--bg-overlay)',
                borderRadius: 5,
                border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
                marginBottom: 4,
              }}
            >
              <div>
                <div style={{ fontSize: 12 }}>{d.name}</div>
                <div style={{ fontSize: 10, color: 'var(--fg-muted)' }}>
                  已连接 {new Date(d.connectedAt).toLocaleTimeString()}
                </div>
              </div>
              <button
                type="button"
                onClick={() => host.onDisconnect?.(d.id)}
                style={{
                  fontSize: 11,
                  padding: '2px 7px',
                  border: '1px solid var(--danger)',
                  color: color.danger,
                  background: 'none',
                  borderRadius: 3,
                  cursor: 'pointer',
                }}
              >
                移除
              </button>
            </div>
          ))}
        </div>
      )}
      {(!host.pairedDevices || host.pairedDevices.length === 0) && (
        <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>暂无已连接设备</div>
      )}
    </div>
  );
}

function ClientView({ client }: { client: PairingClientProps }) {
  const [manualCode, setManualCode] = useState('');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ fontSize: 12, color: 'var(--fg-muted)', textAlign: 'center' }}>
        扫描主机设备上显示的二维码
      </div>
      {/* 关掉扫码器自带的手动输入：下面那一行是本组件提供的，而且接受纯 token
          （扫码器内置那份只收 JSON）。两份并存会让用户不知道该往哪个框里粘。 */}
      <QRCodeScanner onScan={client.onScanned ?? (() => undefined)} showManualInput={false} />
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          value={manualCode}
          onChange={(e) => setManualCode(e.target.value)}
          placeholder="或手动输入码"
          style={{
            flex: 1,
            background: 'var(--bg-overlay)',
            border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
            borderRadius: 4,
            padding: '4px 8px',
            color: 'inherit',
            fontSize: 12,
          }}
        />
        <button
          type="button"
          onClick={() => {
            client.onManualCode?.(manualCode);
            setManualCode('');
          }}
          disabled={!manualCode}
          style={{
            padding: '4px 10px',
            background: 'var(--accent)',
            color: color.fgOnAccent,
            border: 'none',
            borderRadius: 4,
            cursor: manualCode ? 'pointer' : 'default',
            opacity: manualCode ? 1 : 0.5,
            fontSize: 12,
          }}
        >
          连接
        </button>
      </div>
      {client.connecting && (
        <div style={{ textAlign: 'center', fontSize: 12, color: 'var(--accent)' }}>连接中…</div>
      )}
      {client.error && (
        <div style={{ textAlign: 'center', fontSize: 12, color: color.danger }}>{client.error}</div>
      )}
    </div>
  );
}

export function PairingPanel({
  mode = 'host',
  onModeChange,
  allowedModes,
  host,
  client,
}: PairingPanelProps) {
  const modes: readonly PairingMode[] =
    allowedModes && allowedModes.length > 0 ? allowedModes : (['host', 'client'] as const);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16, maxWidth: 360 }}>
      {modes.length > 1 && (
        <div
          style={{
            display: 'flex',
            gap: 0,
            background: 'var(--bg-overlay)',
            borderRadius: 6,
            padding: 2,
            border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
          }}
        >
          {modes.map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => onModeChange?.(m)}
              style={{
                flex: 1,
                padding: '4px 0',
                border: 'none',
                borderRadius: 4,
                cursor: 'pointer',
                fontSize: 12,
                fontWeight: mode === m ? 600 : 400,
                background: mode === m ? 'var(--accent)' : 'transparent',
                color: mode === m ? color.fgOnAccent : 'var(--fg-muted)',
              }}
            >
              {m === 'host' ? '主机（桌面端）' : '客户端（移动端）'}
            </button>
          ))}
        </div>
      )}
      {mode === 'host' && host && <HostView host={host} />}
      {mode === 'client' && client && <ClientView client={client} />}
    </div>
  );
}
