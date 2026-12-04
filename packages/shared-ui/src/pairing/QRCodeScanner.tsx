import { color } from '../tokens.js';
import type { CSSProperties } from 'react';
import { useState } from 'react';

export interface QRCodeScannerProps {
  onScan: (data: string) => void;
  onError?: (err: string) => void;
  /**
   * 是否渲染内置的「粘贴 QR 数据 JSON」输入框。默认渲染。
   *
   * `PairingPanel` 的客户端视图**自己**有一份手动输入（而且接受纯 token，
   * 不只是 JSON），两份并存会出现两个长得差不多的输入框和一个「到底该往哪个里
   * 粘」的疑问。那里传 `false`，把手动输入交给外层的单一入口。
   */
  showManualInput?: boolean;
  style?: CSSProperties;
}

export function QRCodeScanner({
  onScan,
  onError,
  showManualInput = true,
  style,
}: QRCodeScannerProps) {
  const [manualInput, setManualInput] = useState('');
  const [scanning, setScanning] = useState(false);

  async function startCamera() {
    setScanning(true);
    try {
      if (!('BarcodeDetector' in window)) {
        throw new Error('BarcodeDetector not supported in this browser');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      const video = document.createElement('video');
      video.srcObject = stream;
      await video.play();

      const detector = new (
        window as unknown as {
          BarcodeDetector: new (opts: unknown) => {
            detect(img: unknown): Promise<Array<{ rawValue: string }>>;
          };
        }
      ).BarcodeDetector({ formats: ['qr_code'] });
      const frame = async () => {
        const barcodes = await detector.detect(video);
        if (barcodes.length > 0) {
          for (const t of stream.getTracks()) t.stop();
          setScanning(false);
          onScan(barcodes[0]!.rawValue);
          return;
        }
        if (scanning)
          requestAnimationFrame(() => {
            void frame();
          });
      };
      requestAnimationFrame(() => {
        void frame();
      });
    } catch (err) {
      setScanning(false);
      onError?.(err instanceof Error ? err.message : String(err));
    }
  }

  function handleManualSubmit() {
    if (!manualInput.trim()) return;
    try {
      JSON.parse(manualInput);
      onScan(manualInput.trim());
      setManualInput('');
    } catch {
      onError?.('二维码数据格式无效');
    }
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
        padding: '1.5rem',
        background: 'var(--bg-overlay)',
        border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
        borderRadius: 12,
        ...style,
      }}
    >
      <button
        type="button"
        onClick={() => {
          void startCamera();
        }}
        disabled={scanning}
        style={{
          background: 'var(--accent)',
          color: color.fgOnAccent,
          border: 'none',
          borderRadius: 8,
          padding: '0.65rem',
          fontSize: 12,
          fontWeight: 600,
          cursor: scanning ? 'not-allowed' : 'pointer',
          opacity: scanning ? 0.7 : 1,
        }}
      >
        {scanning ? '扫描中…' : '扫描 QR 码'}
      </button>

      {showManualInput && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              style={{
                flex: 1,
                height: 1,
                background: 'var(--border-default, hsla(215, 18%, 50%, 0.12))',
              }}
            />
            <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>或手动输入</span>
            <div
              style={{
                flex: 1,
                height: 1,
                background: 'var(--border-default, hsla(215, 18%, 50%, 0.12))',
              }}
            />
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <input
              value={manualInput}
              onChange={(e) => setManualInput(e.target.value)}
              placeholder="粘贴 QR 数据 JSON…"
              style={{
                flex: 1,
                background: 'var(--bg-base)',
                border: '1px solid var(--border-default, hsla(215, 18%, 50%, 0.12))',
                borderRadius: 6,
                padding: '0.5rem 0.75rem',
                color: 'var(--fg-strong)',
                fontSize: 12,
                outline: 'none',
              }}
            />
            <button
              type="button"
              onClick={handleManualSubmit}
              disabled={!manualInput.trim()}
              style={{
                background: 'var(--accent)',
                color: color.fgOnAccent,
                border: 'none',
                borderRadius: 6,
                padding: '0.5rem 0.9rem',
                fontSize: 12,
                cursor: manualInput.trim() ? 'pointer' : 'not-allowed',
                opacity: manualInput.trim() ? 1 : 0.5,
              }}
            >
              连接
            </button>
          </div>
        </>
      )}
    </div>
  );
}
