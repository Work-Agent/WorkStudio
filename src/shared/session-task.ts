/** 一轮助手工作的事实投影；完成不代表用户已检查成果。 */
export interface SessionTask {
  id: number;
  sessionFile: string | null;
  status:
    | 'running'
    | 'stopping'
    | 'stopped'
    | 'failed'
    | 'done'
    | 'unconfirmed';
  request: string;
  attempt: number;
  stage: string;
  error: string | null;
  mayHaveSideEffects: boolean;
  artifacts: Array<{ ref: string; label: string }>;
  tools: Array<{
    id: string;
    name: string;
    done: boolean;
    error: boolean;
    tabId?: string;
    label?: string;
  }>;
}

export type BrowserStep = SessionTask['tools'][number];

export function browserStepTitle(
  step: Pick<BrowserStep, 'name' | 'label'>,
): string {
  const labels: Record<string, string> = {
    browser_open: '打开实时网页',
    browser_tabs: '查看网页标签',
    browser_activate: '切换网页标签',
    browser_close: '关闭网页标签',
    browser_click: '点击',
    browser_type: '填写',
    browser_upload: '选择上传文件',
    browser_scroll: '滚动网页',
    browser_screenshot: '截取页面',
    browser_extract: '提取网页图片',
    browser_read: '读取网页内容',
    browser_highlight: '标出核对结果',
    browser_save: '保存网页快照',
  };
  const title = labels[step.name] ?? '浏览网页';
  if (step.name === 'browser_click' || step.name === 'browser_type') {
    return step.label
      ? title + '「' + step.label + '」'
      : title + (step.name === 'browser_click' ? '网页控件' : '网页表单');
  }
  return title;
}

/** 仅供标题栏使用，不含消息、授权内容或可应答的卡片 ID。 */
export type WorkspaceActivity = {
  workspaceId: string;
  taskId: number;
  title: string;
  status: SessionTask['status'] | 'permission' | 'ask';
};
