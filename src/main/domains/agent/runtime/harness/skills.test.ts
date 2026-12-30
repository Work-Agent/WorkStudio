import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Skill } from '@earendil-works/pi-coding-agent';
import { SkillsManager, renderSkillPromptContexts } from './skills.ts';

function skill(
  name: string,
  filePath: string,
  extra: Partial<Skill> = {},
): Skill {
  return {
    name,
    description: `${name} desc`,
    filePath,
    sourceInfo: { source: 'plugin', scope: 'user' },
    ...extra,
  } as unknown as Skill;
}

function setup(root: string): {
  okPath: string;
  missingPath: string;
  builtinPath: string;
} {
  const pluginDir = join(root, 'plugin-a');
  mkdirSync(pluginDir, { recursive: true });
  const okPath = join(pluginDir, 'SKILL.md');
  writeFileSync(
    okPath,
    [
      '---',
      'name: demo',
      'description: demo',
      '---',
      '',
      '## 提问建议',
      '',
      '只在必要时提问。',
      '',
    ].join('\n'),
    'utf-8',
  );
  const missingPath = join(pluginDir, 'other', 'SKILL.md');
  mkdirSync(join(root, 'plugin-a', 'other'), { recursive: true });
  writeFileSync(
    missingPath,
    [
      '---',
      'name: other',
      'description: other',
      '---',
      '',
      '正文没有提问建议。',
      '',
    ].join('\n'),
    'utf-8',
  );
  const builtinPath = join(root, 'builtin', 'SKILL.md');
  mkdirSync(join(root, 'builtin'), { recursive: true });
  writeFileSync(
    builtinPath,
    [
      '---',
      'name: builtin-skill',
      'description: b',
      '---',
      '',
      '内置技能。',
      '',
    ].join('\n'),
    'utf-8',
  );
  return { okPath, missingPath, builtinPath };
}

function managerWith(root: string): SkillsManager {
  const skills = new SkillsManager();
  const { okPath, missingPath, builtinPath } = setup(root);
  skills.registerLoaded(
    [
      skill('demo', okPath),
      skill('other', missingPath),
      skill('builtin-skill', builtinPath),
    ],
    [],
    (source) =>
      source.startsWith(join(root, 'plugin-a'))
        ? { id: 'plugin-a', label: '插件A' }
        : null,
  );
  return skills;
}

test('登记：插件归因、提问建议状态与诊断', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-skills-'));
  try {
    const skills = managerWith(root);
    const infos = skills.getSkillInfos();
    const demo = infos.find((info) => info.name === 'demo')!;
    const other = infos.find((info) => info.name === 'other')!;
    const builtin = infos.find((info) => info.name === 'builtin-skill')!;
    assert.equal(demo.pluginId, 'plugin-a');
    assert.equal(demo.askGuide, 'ok');
    assert.equal(other.askGuide, 'missing');
    assert.equal(builtin.pluginId, 'builtin');
    assert.equal(builtin.askGuide, 'none');
    assert.ok(
      skills
        .getDiagnostics()
        .some(
          (row) => row.message.includes('提问建议') && row.path === other.path,
        ),
    );
    assert.equal(skills.askGuideOf('demo')?.status, 'ok');
    assert.equal(skills.askGuideOf('other')?.status, 'missing');
    assert.equal(skills.askGuideOf('builtin-skill'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('可见性：插件技能需激活，disabled 一律剔除，内置恒可见', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-skills-'));
  try {
    const skills = managerWith(root);
    // 未激活：插件技能被过滤，内置保留。
    const before = skills.filterSkills(
      [
        skill('demo', join(root, 'plugin-a', 'SKILL.md')),
        skill('builtin-skill', join(root, 'builtin', 'SKILL.md')),
      ],
      [],
    );
    assert.deepEqual(
      before.skills.map((item) => item.name),
      ['builtin-skill'],
    );
    assert.deepEqual(skills.activeOwners(), []);

    skills.setActive(['demo']);
    assert.deepEqual(skills.activeOwners(), ['plugin-a']);
    assert.equal(skills.skillOfDomain('plugin-a'), 'demo');
    const after = skills.filterSkills(
      [
        skill('demo', join(root, 'plugin-a', 'SKILL.md')),
        skill('other', join(root, 'plugin-a', 'other', 'SKILL.md')),
        skill('builtin-skill', join(root, 'builtin', 'SKILL.md')),
      ],
      [],
    );
    assert.deepEqual(
      after.skills.map((item) => item.name),
      ['demo', 'builtin-skill'],
    );

    skills.setDisabled(['demo']);
    assert.equal(skills.isVisible('demo'), false);
    assert.deepEqual(skills.activeOwners(), []);
    assert.equal(skills.skillOfDomain('plugin-a'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('可选元数据：version / tags / capabilities 缺省不影响加载', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-skills-'));
  try {
    const dir = join(root, 'plugin-a', 'meta');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'SKILL.md');
    writeFileSync(
      file,
      [
        '---',
        'name: excel-analysis',
        'description: excel',
        'version: 1.2.0',
        'metadata:',
        '  tags:',
        '    - excel',
        '    - analytics',
        '  capabilities: [excel.read, excel.export]',
        '---',
        '',
        '## 提问建议',
        '',
        '只在必要时提问。',
        '',
      ].join('\n'),
      'utf-8',
    );
    const skills = new SkillsManager();
    skills.registerLoaded([skill('excel-analysis', file)], [], () => ({
      id: 'plugin-a',
      label: '插件A',
    }));
    const info = skills.getSkillInfos()[0]!;
    assert.equal(info.version, '1.2.0');
    assert.deepEqual(info.tags, ['excel', 'analytics']);
    assert.deepEqual(info.capabilities, ['excel.read', 'excel.export']);
    assert.equal(info.askGuide, 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('重载后元数据与提问建议跟着更新（无陈旧缓存）', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-skills-'));
  try {
    const dir = join(root, 'plugin-a', 'reload');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'SKILL.md');
    const owner = () => ({ id: 'plugin-a', label: '插件A' });
    writeFileSync(
      file,
      [
        '---',
        'name: reload',
        'description: r',
        'version: 1.0.0',
        '---',
        '',
        '## 提问建议',
        '',
        '问吧。',
        '',
      ].join('\n'),
      'utf-8',
    );
    const skills = new SkillsManager();
    skills.registerLoaded([skill('reload', file)], [], owner);
    assert.equal(skills.askGuideOf('reload')?.status, 'ok');
    assert.equal(skills.getSkillInfos()[0]!.version, '1.0.0');

    // 文件改成无提问建议、版本升级：重载后立刻生效。
    writeFileSync(
      file,
      [
        '---',
        'name: reload',
        'description: r',
        'version: 2.0.0',
        '---',
        '',
        '没有提问建议。',
        '',
      ].join('\n'),
      'utf-8',
    );
    skills.registerLoaded([skill('reload', file)], [], owner);
    assert.equal(skills.askGuideOf('reload')?.status, 'missing');
    assert.equal(skills.getSkillInfos()[0]!.version, '2.0.0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('结构化技能上下文：只列可见技能，只给提问策略入口不注入全文', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-skills-'));
  try {
    const skills = managerWith(root);
    // 未激活：只剩内置技能，且提问策略为 none。
    const inactive = skills.promptContexts();
    assert.deepEqual(
      inactive.map((context) => context.skillId),
      ['builtin-skill'],
    );
    assert.equal(inactive[0]!.askPolicy, 'none');
    assert.equal(renderSkillPromptContexts([]), '');

    skills.setActive(['demo', 'other']);
    const contexts = skills.promptContexts();
    const demo = contexts.find((context) => context.skillId === 'demo')!;
    const other = contexts.find((context) => context.skillId === 'other')!;
    assert.equal(demo.askPolicy, 'available');
    assert.match(demo.content, /提问建议/);
    assert.match(demo.path, /^file:\/\//);
    assert.equal(other.askPolicy, 'forbidden');

    const block = renderSkillPromptContexts(contexts);
    assert.match(block, /## 激活技能与提问策略/);
    assert.match(block, /### 技能 demo/);
    // 不注入「提问建议」正文全文。
    assert.doesNotMatch(block, /只在必要时提问。/);

    skills.setDisabled(['demo']);
    assert.equal(
      skills.promptContexts().some((context) => context.skillId === 'demo'),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
