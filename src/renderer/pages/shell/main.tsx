/**
 * 渲染层入口 —— workStudio 就绪 → 模块各自订阅 domain → mount。
 */
import { Profiler, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { bindTitlebarInsets } from './components/titlebar/windowControls.ts';
import { bindTaskReminderSound } from './task-reminder-sound.ts';
import { initAppScope } from '../../shared/api/appScope.ts';
import { initPathDisplay } from '../../shared/api/pathDisplay.ts';
import {
  createReactProfilerCallback,
  profileRendererMark,
  startRendererProfile,
} from '../../shared/diagnostics/profile.ts';
import '../../shared/styles/index.css';

startRendererProfile('shell');

async function bootstrap(): Promise<void> {
  try {
    profileRendererMark('bootstrap.enter');
    await initAppScope();
    profileRendererMark('bootstrap.appScope');
    await initPathDisplay();
    profileRendererMark('bootstrap.pathDisplay');
    bindTitlebarInsets();
    bindTaskReminderSound();
    const onRender = createReactProfilerCallback('shell');
    const tree = (
      <StrictMode>
        <App />
      </StrictMode>
    );
    createRoot(document.getElementById('root')!).render(
      onRender ? (
        <Profiler id="shell" onRender={onRender}>
          {tree}
        </Profiler>
      ) : (
        tree
      ),
    );
    profileRendererMark('bootstrap.render.called');
    console.log('[bootstrap] rendered');
  } catch (e) {
    console.error('[bootstrap] FAILED:', e);
    const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
    const root = document.getElementById('root');
    if (root)
      root.innerHTML = `<pre style="color:red;padding:20px">${msg}</pre>`;
  }
}

void bootstrap();
