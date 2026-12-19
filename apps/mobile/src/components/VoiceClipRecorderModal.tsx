import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme/colors';
import { radii } from '../theme/radii';
import { textPresets } from '../theme/typography';

interface SpeechRecognitionModuleLike {
  isRecognitionAvailable: () => boolean;
  requestPermissionsAsync: () => Promise<{ granted: boolean; canAskAgain?: boolean }>;
  start: (opts: Record<string, unknown>) => void;
  stop: () => void;
  abort: () => void;
}

let ExpoSpeechRecognitionModule: SpeechRecognitionModuleLike | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let useSpeechRecognitionEvent: (event: string, callback: (event: any) => void) => void = () => {
  /* noop */
};

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('expo-speech-recognition');
  ExpoSpeechRecognitionModule = mod.ExpoSpeechRecognitionModule;
  useSpeechRecognitionEvent = mod.useSpeechRecognitionEvent;
} catch {
  // expo-speech-recognition native module not available (e.g. Expo Go)
}

function resolveSpeechLocale(): string {
  const locale = Intl.DateTimeFormat().resolvedOptions().locale;
  return locale?.replace('_', '-') || 'zh-CN';
}

function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

type RecorderPhase = 'finishing' | 'idle' | 'recording' | 'starting' | 'uploading';

export interface VoiceClipRecorderModalProps {
  visible: boolean;
  onClose: () => void;
  /** 上传录制的音频；抛错时弹层展示错误并允许重试。 */
  onCaptured: (uri: string) => Promise<void>;
}

const PHASE_TEXT: Record<RecorderPhase, string> = {
  idle: '点击开始录音，停止后会添加为语音附件',
  starting: '正在启动麦克风…',
  recording: '正在录音',
  finishing: '正在保存录音…',
  uploading: '正在上传录音…',
};

/** 语音片段录制弹层：通过 expo-speech-recognition 的 persist 选项落盘音频文件。 */
export function VoiceClipRecorderModal({
  visible,
  onClose,
  onCaptured,
}: VoiceClipRecorderModalProps) {
  const [phase, setPhase] = useState<RecorderPhase>('idle');
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const phaseRef = useRef<RecorderPhase>('idle');
  phaseRef.current = phase;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onCapturedRef = useRef(onCaptured);
  onCapturedRef.current = onCaptured;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const capturedUriRef = useRef<string | null>(null);
  const finalizedRef = useRef(false);
  const cancelledRef = useRef(false);
  const stopRequestedRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startTimer = useCallback(() => {
    clearTimer();
    setSeconds(0);
    timerRef.current = setInterval(() => setSeconds((value) => value + 1), 1000);
  }, [clearTimer]);

  const resetSession = useCallback(() => {
    clearTimer();
    capturedUriRef.current = null;
    finalizedRef.current = false;
    cancelledRef.current = false;
    stopRequestedRef.current = false;
    setPhase('idle');
    setSeconds(0);
  }, [clearTimer]);

  const finishFromCapturedUri = useCallback(() => {
    if (finalizedRef.current) return;
    const uri = capturedUriRef.current;
    if (!uri) return;
    finalizedRef.current = true;
    setPhase('uploading');
    void (async () => {
      try {
        await onCapturedRef.current(uri);
        resetSession();
        setError(null);
        onCloseRef.current();
      } catch (err) {
        finalizedRef.current = false;
        setPhase('idle');
        setError(err instanceof Error ? err.message : '录音上传失败，请重试');
      }
    })();
  }, [resetSession]);

  useSpeechRecognitionEvent('start', () => {
    if (!visibleRef.current) return;
    setError(null);
    setPhase('recording');
    startTimer();
  });

  useSpeechRecognitionEvent('audioend', (event: unknown) => {
    if (!visibleRef.current) return;
    const uri =
      event &&
      typeof event === 'object' &&
      typeof (event as { uri?: unknown }).uri === 'string' &&
      (event as { uri: string }).uri.length > 0
        ? (event as { uri: string }).uri
        : null;
    if (uri) {
      capturedUriRef.current = uri;
      finishFromCapturedUri();
    }
  });

  useSpeechRecognitionEvent('end', () => {
    if (!visibleRef.current) return;
    clearTimer();
    if (cancelledRef.current) return;
    if (capturedUriRef.current) {
      finishFromCapturedUri();
      return;
    }
    if (stopRequestedRef.current || phaseRef.current === 'finishing') {
      setPhase('idle');
      setError('未生成录音文件，请重试');
      return;
    }
    setPhase('idle');
  });

  useSpeechRecognitionEvent('error', (event: unknown) => {
    if (!visibleRef.current) return;
    clearTimer();
    if (cancelledRef.current) return;
    const message =
      event &&
      typeof event === 'object' &&
      typeof (event as { message?: unknown }).message === 'string' &&
      (event as { message: string }).message.length > 0
        ? (event as { message: string }).message
        : '录音失败，请重试';
    setPhase('idle');
    setError(message);
  });

  useEffect(() => {
    if (visible) return;
    cancelledRef.current = true;
    clearTimer();
    if (ExpoSpeechRecognitionModule) {
      ExpoSpeechRecognitionModule.abort();
    }
    resetSession();
    setError(null);
  }, [visible, clearTimer, resetSession]);

  useEffect(
    () => () => {
      clearTimer();
      if (ExpoSpeechRecognitionModule) {
        ExpoSpeechRecognitionModule.abort();
      }
    },
    [clearTimer],
  );

  const handleStart = useCallback(async () => {
    if (phaseRef.current === 'starting' || phaseRef.current === 'recording') return;
    setError(null);
    if (!ExpoSpeechRecognitionModule) {
      setError('语音录制不可用（需要 dev-client 构建）');
      return;
    }
    try {
      if (!ExpoSpeechRecognitionModule.isRecognitionAvailable()) {
        setError('当前设备不可用语音录制服务');
        return;
      }
      const permission = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      if (!permission.granted) {
        setError(
          permission.canAskAgain
            ? '未授予麦克风或语音识别权限'
            : '麦克风权限已被拒绝，请前往系统设置开启',
        );
        return;
      }
      capturedUriRef.current = null;
      finalizedRef.current = false;
      cancelledRef.current = false;
      stopRequestedRef.current = false;
      setPhase('starting');
      ExpoSpeechRecognitionModule.start({
        lang: resolveSpeechLocale(),
        interimResults: false,
        continuous: true,
        addsPunctuation: false,
        recordingOptions: { persist: true },
      });
    } catch (err) {
      setPhase('idle');
      setError(err instanceof Error ? err.message : '启动录音失败');
    }
  }, []);

  function handleStop() {
    if (!ExpoSpeechRecognitionModule) return;
    stopRequestedRef.current = true;
    setPhase('finishing');
    ExpoSpeechRecognitionModule.stop();
  }

  function handleCancel() {
    if (phase === 'uploading') return;
    cancelledRef.current = true;
    stopRequestedRef.current = false;
    clearTimer();
    if (ExpoSpeechRecognitionModule) {
      ExpoSpeechRecognitionModule.abort();
    }
    resetSession();
    setError(null);
    onClose();
  }

  const busy = phase === 'starting' || phase === 'finishing' || phase === 'uploading';

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={handleCancel}>
      <TouchableWithoutFeedback onPress={phase === 'recording' ? handleStop : handleCancel}>
        <View style={styles.overlay} />
      </TouchableWithoutFeedback>
      <View style={styles.wrapper} pointerEvents="box-none">
        <View style={styles.card}>
          <View style={[styles.iconWrap, phase === 'recording' && styles.iconWrapRecording]}>
            <Ionicons name="mic-outline" size={26} color={colors.white} />
          </View>
          <Text style={styles.title}>录制语音</Text>
          <Text style={styles.status}>{PHASE_TEXT[phase]}</Text>
          <Text style={styles.timer}>{formatDuration(seconds)}</Text>
          {error ? <Text style={styles.errorText}>{error}</Text> : null}
          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.cancelBtn, phase === 'uploading' && styles.disabledBtn]}
              onPress={handleCancel}
              disabled={phase === 'uploading'}
              activeOpacity={0.7}
              accessibilityRole="button"
            >
              <Text style={styles.cancelText}>取消</Text>
            </TouchableOpacity>
            {phase === 'recording' ? (
              <TouchableOpacity
                style={styles.stopBtn}
                onPress={handleStop}
                activeOpacity={0.8}
                accessibilityRole="button"
              >
                <Ionicons name="stop-circle-outline" size={18} color={colors.white} />
                <Text style={styles.primaryText}>停止并添加</Text>
              </TouchableOpacity>
            ) : busy ? (
              <View style={styles.busyBtn}>
                <ActivityIndicator color={colors.white} size="small" />
                <Text style={styles.primaryText}>
                  {phase === 'starting'
                    ? '正在启动…'
                    : phase === 'finishing'
                      ? '正在保存…'
                      : '正在上传…'}
                </Text>
              </View>
            ) : (
              <TouchableOpacity
                style={styles.startBtn}
                onPress={() => void handleStart()}
                activeOpacity={0.8}
                accessibilityRole="button"
              >
                <Ionicons name="mic" size={18} color={colors.white} />
                <Text style={styles.primaryText}>开始录音</Text>
              </TouchableOpacity>
            )}
          </View>
          <Text style={styles.hint}>录音结束后会作为语音附件上传到当前会话。</Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(15,23,61,0.42)',
  },
  wrapper: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.surface1,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    padding: 24,
  },
  iconWrap: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
  },
  iconWrapRecording: { backgroundColor: colors.danger },
  title: { ...textPresets.heading, color: colors.textStrong, marginTop: 4 },
  status: { ...textPresets.bodySmall, color: colors.textMuted, textAlign: 'center' },
  timer: {
    ...textPresets.title,
    color: colors.textStrong,
    fontVariant: ['tabular-nums'],
    marginVertical: 2,
  },
  errorText: {
    ...textPresets.caption,
    color: colors.danger,
    textAlign: 'center',
    lineHeight: 17,
  },
  actions: { flexDirection: 'row', gap: 10, marginTop: 10, width: '100%' },
  cancelBtn: {
    flex: 1,
    height: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.lineDefault,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelText: { ...textPresets.body, color: colors.textMuted, fontWeight: '600' },
  startBtn: {
    flex: 1.4,
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  stopBtn: {
    flex: 1.4,
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.danger,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  busyBtn: {
    flex: 1.4,
    height: 44,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    opacity: 0.75,
  },
  primaryText: { ...textPresets.body, color: colors.white, fontWeight: '700' },
  disabledBtn: { opacity: 0.5 },
  hint: { ...textPresets.caption, color: colors.textSubtle, textAlign: 'center', marginTop: 4 },
});
