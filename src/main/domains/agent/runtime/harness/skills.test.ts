import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Skill } from '@earendil-works/pi-coding-agent';
import { SkillsManager } from './skills.ts';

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

test('提问建议块：只注入可见且带 ok 节的技能', () => {
  const root = mkdtempSync(join(tmpdir(), 'ws-skills-'));
  try {
    const skills = managerWith(root);
    assert.deepEqual(skills.askGuideBlocks(), []);
    skills.setActive(['demo', 'other']);
    const blocks = skills.askGuideBlocks();
    assert.equal(blocks.length, 1);
    assert.match(blocks[0]!, /### 提问建议 · demo/);
    assert.match(blocks[0]!, /只在必要时提问。/);
    skills.setDisabled(['demo']);
    assert.deepEqual(skills.askGuideBlocks(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
