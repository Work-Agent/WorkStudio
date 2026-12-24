import {
  TASK_REMINDER_SOUND,
  type TaskReminderSoundDetail,
} from '../../../shared/channels.ts';

let context: AudioContext | null = null;

function audioContext(): AudioContext | null {
  try {
    context ??= new AudioContext();
    if (context.state === 'suspended') {
      void context.resume().catch(() => undefined);
    }
    return context;
  } catch {
    return null;
  }
}

/** 两声短音：完成上行、失败下行；合成音不依赖音频文件与平台音色。 */
function chime(target: AudioContext, frequencies: number[]): void {
  const now = target.currentTime;
  frequencies.forEach((frequency, index) => {
    const start = now + index * 0.14;
    const oscillator = target.createOscillator();
    const gain = target.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.16, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.3);
    oscillator.connect(gain).connect(target.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.32);
  });
}

/** 监听主进程发来的任务提示音事件（只挂在壳层窗口）。 */
export function bindTaskReminderSound(): void {
  window.addEventListener(TASK_REMINDER_SOUND, (event) => {
    const detail = (event as CustomEvent<TaskReminderSoundDetail>).detail;
    const target = audioContext();
    if (!target) return;
    if (detail?.outcome === 'failed') chime(target, [392, 294]);
    else chime(target, [659.25, 880]);
  });
}
