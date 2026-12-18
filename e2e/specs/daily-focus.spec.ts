import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  closeApp,
  launchApp,
  shellWindow,
  windowByUrl,
} from '../support/fixtures.ts';

// 用真实的插件装载、注销和重新注册流程，测试不依赖钉钉账号或联网。
function writePlugin(root: string, version: string) {
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'test-daily-focus',
      version,
      type: 'module',
      exports: { './workstudio': './engine.js' },
      workstudio: {
        id: 'dingtalk-oa',
        label: '日清测试',
        claims: [{ prefixes: ['dingtalk-oa://'] }],
        pages: { content: 'index.html' },
      },
    }),
  );
  writeFileSync(join(root, 'index.html'), '<body>今日工作台</body>');
  writeFileSync(
    join(root, 'commands.json'),
    JSON.stringify({
      'dingtalk-oa.today': {
        summary: '查看今日工作',
        args: { localOnly: { type: 'boolean' } },
      },
      'dingtalk-oa.change': {
        summary: '测试账号变化',
        args: { event: { type: 'string' } },
      },
      'dingtalk-oa.dailyContext': {
        summary: '定位',
        args: {
          id: { type: 'string' },
          workspaceId: { type: 'string' },
          operation: { type: 'string' },
          index: { type: 'number' },
        },
      },
    }),
  );
  writeFileSync(
    join(root, 'engine.js'),
    `
    let scope;
    let title = '核对合同 ${version}';
    let index;
    const card = () => ({
      role:'项目管理', count:1, late:1, meetings:1, next:'14:00 交付例会', partial:false,
      picks:[{title, reason:'逾期 1 天'}],
    });
    export const workstudio = {
      events:true, resources:{}, lifecycle:{activate(s){scope=s}},
      commands:{
        'dingtalk-oa.today':{run:async()=>({focus:card()})},
        'dingtalk-oa.change':{run:({event})=>{
          if (event==='accountChanged') title='新账号事项';
          if (event==='getIndex') return index;
          scope.events.emit(event);
        }},
        'dingtalk-oa.dailyContext':{run:({operation,workspaceId,index:target})=>{
          if(operation==='request') scope.events.emit('dailyFocus',{workspaceId,id:'cbba3f21-f441-40fb-bfce-219f37561dba'});
          if(operation==='read') return card();
          if(operation==='locate') index=target;
        }},
      },
    };
  `,
  );
}

test('我的工作首屏在钉钉热更新后重连，切换账号清除旧焦点，点选后定位日清', async () => {
  const fixture = await launchApp();
  try {
    const shell = await shellWindow(fixture.app);
    const assistant = await windowByUrl(
      fixture.app,
      /^work:\/\/studio\/assistant$/,
    );
    const card = assistant.getByTestId('daily-focus');
    const install = async (version: string) => {
      const source = join(fixture.dataDir, 'probe-' + version);
      writePlugin(source, version);
      const result = await shell.evaluate(
        (source) =>
          window.workStudio.command('plugin', 'installed', 'install', {
            source,
          }),
        source,
      );
      if (!result.ok) throw Error(result.error.message);
      await expect(card).toContainText('核对合同 ' + version);
    };
    const change = (event: string) =>
      shell.evaluate(async (event) => {
        const result = await window.workStudio.command(
          'dingtalk-oa',
          'dingtalk-oa',
          'change',
          { event },
        );
        if (!result.ok) throw Error(result.error.message);
        return result.data;
      }, event);
    await install('1.0.0');
    await expect(card).toContainText('1 项已逾期');
    await expect(card).toContainText('14:00 交付例会');
    await install('1.0.1');
    await expect(card).not.toContainText('1.0.0');
    expect(
      fixture.app
        .windows()
        .some((p) => p.url().startsWith('plugin://dingtalk-oa/')),
    ).toBe(false);
    const reload = await shell.evaluate(() =>
      window.workStudio.command('plugin', 'installed', 'reload', {
        id: 'dingtalk-oa',
      }),
    );
    expect(reload.ok).toBe(true);
    await expect(card).toContainText('1.0.1');
    await change('accountChanging');
    await expect(card).toHaveCount(0);
    await change('accountChanged');
    await expect(card).toContainText('新账号事项');
    await card.getByText('新账号事项').click();
    await expect.poll(() => change('getIndex')).toBe(0);
    await shell
      .getByTestId('doc-tabs')
      .getByText('我的工作', { exact: true })
      .click();
    await expect(card).toContainText('新账号事项');
    await expect(card).not.toContainText('核对合同');
  } finally {
    await closeApp(fixture, true, true);
  }
});
