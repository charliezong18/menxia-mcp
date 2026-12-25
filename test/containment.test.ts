import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { assetTarget, factsTarget, stageFolder } from '../src/worktree.js';
import { collect } from '../src/snapshot.js';
import { handleTool } from '../src/tools.js';
import { isFailure } from '../src/errors.js';

// 两条边界，各配「拒」与「照常可用」的对照：
//   ① open_folder 放文件只落在临时 worktree 里 —— 附件进 docs/assets/、事实档进 knowledge/，
//      不合规的在任何文件落盘之前整折拒收；
//   ② lint_folder 只在敕草仓的工作树里跑 git，ref / base 只当修订名，
//      只读路径上的 git 不运行仓库配置指向的程序。
//
// 全是真 git（bare origin + clone，都在临时目录里），不打网络。
// 「worktree 之外什么都不留」这条靠把 TMPDIR 指到一个专用空目录来证：
// 临时 worktree 就开在那里面，调用结束后那个目录必须还是原样。

const REAL_TMP = tmpdir();
const SAVED = {
  TMPDIR: process.env.TMPDIR, ZHUPI_REVIEW_PATH: process.env.ZHUPI_REVIEW_PATH, ZHUPI_LOCK_PATH: process.env.ZHUPI_LOCK_PATH,
  PATH: process.env.PATH,
};

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();

const EN = (slug: string): string => `**English** · [中文](${slug}.zh-CN.md)\n\nAll prose here is English.\n`;
const ZH = (slug: string): string => `[English](${slug}.md) · **中文**\n\n这里全是中文正文。\n`;

const scratches: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of scratches.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Fx {
  scratch: string;
  /** 专用的空临时目录：临时 worktree 开在这里，越界的文件也只可能落在这里。 */
  tmp: string;
  repo: string;
  origin: string;
  src: string;
  docs: string[];
  opts: { reviewPath: string; lockPath: string };
}

/** 假敕草仓：main 上有一篇已入库的文档；另备一对过得了体例的新文档。 */
function fixture(): Fx {
  const scratch = mkdtempSync(join(REAL_TMP, 'zhupi-contain-'));
  scratches.push(scratch);
  const origin = join(scratch, 'origin.git');
  const repo = join(scratch, 'review');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' });
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'docs', 'approved.md'), '已入库的文字\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  const src = join(scratch, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'n.md'), EN('n'));
  writeFileSync(join(src, 'n.zh-CN.md'), ZH('n'));
  const tmp = join(scratch, 'T');
  mkdirSync(tmp);
  process.env.TMPDIR = tmp;
  return {
    scratch, tmp, repo, origin, src,
    docs: [join(src, 'n.md'), join(src, 'n.zh-CN.md')],
    opts: { reviewPath: repo, lockPath: join(scratch, 'review.lock') },
  };
}

const noLint = async (): Promise<void> => {};
/**
 * 一个仓的全部引用（名字 + 指向）。只略过一种：`refs/remotes/<远端>/HEAD` 这条**符号引用** ——
 * 新版 git 在 fetch 时会顺手记下远端的默认分支；它不是分支，也不是推送，不算「发生了什么」。
 * 别的引用（包括别处的符号引用、同名的普通引用）一条都不略。
 */
const refs = (dir: string): string =>
  git(dir, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)'])
    .split('\n')
    .filter((l) => !/^refs\/remotes\/[^/ ]+\/HEAD \S+ \S/.test(l))
    .join('\n');

/** 被拒之后：远端零变化、本地无残留分支、无残留 worktree、专用临时目录原样。 */
function expectNothingHappened(fx: Fx, before: { origin: string; local: string }, tmpEntries: string[] = []): void {
  expect(refs(fx.origin)).toBe(before.origin);
  expect(refs(fx.repo)).toBe(before.local);
  expect(git(fx.repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');
  expect(readdirSync(fx.tmp).sort()).toEqual(tmpEntries);
  expect(git(fx.repo, ['status', '--porcelain'])).toBe('');
}

describe('落点规则：仓内路径只由 /assets/、/knowledge/ 之后那一段决定，且必须老实待在原地', () => {
  it('对照：正常的附件路径保留 /assets/ 之后的整段', () => {
    expect(assetTarget('/w/out/assets/chart.png')).toBe('docs/assets/chart.png');
    expect(assetTarget('/w/out/assets/sub/x.png')).toBe('docs/assets/sub/x.png');
    expect(assetTarget('/w/out/chart.png')).toBe('docs/assets/chart.png');
  });

  it('附件的路径段不能是 .. / . / 空', () => {
    for (const bad of ['/w/assets/../x.png', '/w/assets/a/../x.png', '/w/assets/./x.png', '/w/assets//x.png', '/w/assets/', '/w/..']) {
      const e = (() => { try { return assetTarget(bad); } catch (x) { return x; } })();
      expect(isFailure(e), bad).toBe(true);
      expect(String((e as Error).message), bad).toMatch(/docs\/assets/);
    }
  });

  it('对照：正常的事实档路径保留 /knowledge/ 之后的整段', () => {
    expect(factsTarget('/w/out/knowledge/p/FACTS.md')).toBe('knowledge/p/FACTS.md');
    expect(factsTarget('/w/out/knowledge/p/refs/a.md')).toBe('knowledge/p/refs/a.md');
  });

  it('事实档的路径段不能是 .. / . / 空', () => {
    for (const bad of ['/w/knowledge/p/../x.md', '/w/knowledge/p/../../docs/x.md', '/w/knowledge/p/./x.md', '/w/knowledge/p//x.md', '/w/knowledge/p/']) {
      const e = (() => { try { return factsTarget(bad); } catch (x) { return x; } })();
      expect(isFailure(e), bad).toBe(true);
      expect(String((e as Error).message), bad).toMatch(/knowledge\//);
    }
  });

  it('附件和事实档的路径段不能叫 .git（不分大小写）', () => {
    for (const bad of ['/w/assets/.git/x.png', '/w/assets/a/.GIT/x.png', '/w/out/.git']) {
      const e = (() => { try { return assetTarget(bad); } catch (x) { return x; } })();
      expect(isFailure(e), bad).toBe(true);
      expect(String((e as Error).message), bad).toMatch(/docs\/assets/);
    }
    for (const bad of ['/w/knowledge/p/.git/x.md', '/w/knowledge/.Git/FACTS.md', '/w/knowledge/p/.git']) {
      const e = (() => { try { return factsTarget(bad); } catch (x) { return x; } })();
      expect(isFailure(e), bad).toBe(true);
      expect(String((e as Error).message), bad).toMatch(/knowledge\//);
    }
    // 对照：只是名字里带这几个字的照常可用
    expect(assetTarget('/w/assets/.gitkeep')).toBe('docs/assets/.gitkeep');
    expect(assetTarget('/w/assets/x.git/a.png')).toBe('docs/assets/x.git/a.png');
    expect(factsTarget('/w/knowledge/p/.github.md')).toBe('knowledge/p/.github.md');
  });

  it('附件和事实档的源路径必须是绝对路径', () => {
    expect(() => assetTarget('out/assets/x.png')).toThrow(/assets 得是本机绝对路径/);
    expect(() => factsTarget('out/knowledge/p/FACTS.md')).toThrow(/facts 得是本机绝对路径/);
  });
});

describe('open_folder 放文件：只落在临时 worktree 里', () => {
  it('附件只能落在 docs/assets 之内 —— 不合规的整折拒收，worktree 之外什么都不留', async () => {
    const fx = fixture();
    mkdirSync(join(fx.src, 'a', 'b', 'assets'), { recursive: true });
    writeFileSync(join(fx.src, 'stray.txt'), 'stray\n');
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    const e = await stageFolder(
      { docs: fx.docs, assets: [`${fx.src}/a/b/assets/../../../stray.txt`], branch: 'c1', message: 'm' },
      noLint, fx.opts,
    ).catch((x: unknown) => x);
    expect(isFailure(e)).toBe(true);
    expect(String((e as Error).message)).toMatch(/docs\/assets/);
    expectNothingHappened(fx, before);
  }, 30_000);

  it('事实档只能落在 knowledge/ 之内 —— worktree 之外已有的文件原样不动', async () => {
    const fx = fixture();
    const outside = join(fx.tmp, 'keep.txt');
    writeFileSync(outside, '原样\n');
    mkdirSync(join(fx.src, 'deep', 'knowledge', 'p'), { recursive: true });
    writeFileSync(join(fx.src, 'keep.txt'), '别的内容\n');
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    const e = await stageFolder(
      { docs: fx.docs, facts: [`${fx.src}/deep/knowledge/p/../../../keep.txt`], branch: 'c2', message: 'm' },
      noLint, fx.opts,
    ).catch((x: unknown) => x);
    expect(isFailure(e)).toBe(true);
    expect(String((e as Error).message)).toMatch(/knowledge\//);
    expect(readFileSync(outside, 'utf8')).toBe('原样\n');
    expectNothingHappened(fx, before, ['keep.txt']);
  }, 30_000);

  it('事实档不能落到 docs/ 下，也不能替换 knowledge/ 之外已入库的文件', async () => {
    const fx = fixture();
    mkdirSync(join(fx.src, 'k', 'knowledge', 'p'), { recursive: true });
    mkdirSync(join(fx.src, 'k', 'docs'), { recursive: true });
    writeFileSync(join(fx.src, 'k', 'knowledge', 'p', 'FACTS.md'), '| `p-001` | x |\n');
    writeFileSync(join(fx.src, 'k', 'docs', 'approved.md'), '换过的文字\n');
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    const e = await stageFolder(
      {
        docs: fx.docs,
        facts: [`${fx.src}/k/knowledge/p/FACTS.md`, `${fx.src}/k/knowledge/p/../../docs/approved.md`],
        branch: 'c3',
        message: 'm',
      },
      noLint, fx.opts,
    ).catch((x: unknown) => x);
    expect(isFailure(e)).toBe(true);
    expect(String((e as Error).message)).toMatch(/knowledge\//);
    expectNothingHappened(fx, before);
    expect(git(fx.origin, ['show', 'main:docs/approved.md'])).toBe('已入库的文字');
  }, 30_000);

  it('先全部验完再拷：最后一条不合规，前面合规的也一个都不落', async () => {
    const fx = fixture();
    mkdirSync(join(fx.src, 'assets'), { recursive: true });
    mkdirSync(join(fx.src, 'knowledge', 'p'), { recursive: true });
    writeFileSync(join(fx.src, 'assets', 'chart.png'), 'png');
    writeFileSync(join(fx.src, 'knowledge', 'p', 'FACTS.md'), '| `p-001` | x |\n');
    writeFileSync(join(fx.src, 'knowledge', 'other.md'), 'x\n');
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    let linted = false;
    const e = await stageFolder(
      {
        docs: fx.docs,
        assets: [join(fx.src, 'assets', 'chart.png')],
        facts: [join(fx.src, 'knowledge', 'p', 'FACTS.md'), `${fx.src}/knowledge/p/../other.md`],
        branch: 'c4',
        message: 'm',
      },
      async () => { linted = true; },
      fx.opts,
    ).catch((x: unknown) => x);
    expect(isFailure(e)).toBe(true);
    expect(linted).toBe(false);
    expectNothingHappened(fx, before);
  }, 30_000);

  it('相对路径的附件 / 事实档拒收（与 docs 同一条规矩），哪怕那个相对路径读得到', async () => {
    const fx = fixture();
    mkdirSync(join(fx.src, 'assets'), { recursive: true });
    mkdirSync(join(fx.src, 'knowledge', 'p'), { recursive: true });
    writeFileSync(join(fx.src, 'assets', 'chart.png'), 'png');
    writeFileSync(join(fx.src, 'knowledge', 'p', 'FACTS.md'), '| `p-001` | x |\n');
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    const relAsset = relative(process.cwd(), join(fx.src, 'assets', 'chart.png'));
    const relFacts = relative(process.cwd(), join(fx.src, 'knowledge', 'p', 'FACTS.md'));
    expect(existsSync(relAsset) && existsSync(relFacts)).toBe(true);
    await expect(stageFolder({ docs: fx.docs, assets: [relAsset], branch: 'c5', message: 'm' }, noLint, fx.opts))
      .rejects.toThrow(/assets 得是本机绝对路径/);
    await expect(stageFolder({ docs: fx.docs, facts: [relFacts], branch: 'c5', message: 'm' }, noLint, fx.opts))
      .rejects.toThrow(/facts 得是本机绝对路径/);
    expectNothingHappened(fx, before);
  }, 30_000);

  it('落点不许经过符号链接：仓里已有的链接不能把附件带出 worktree', async () => {
    const fx = fixture();
    const elsewhere = join(fx.scratch, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(join(fx.repo, 'docs', 'assets'), { recursive: true });
    symlinkSync(elsewhere, join(fx.repo, 'docs', 'assets', 'out'));
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-q', '-m', 'link']);
    git(fx.repo, ['push', '-q', 'origin', 'main']);
    mkdirSync(join(fx.src, 'assets', 'out'), { recursive: true });
    writeFileSync(join(fx.src, 'assets', 'out', 'x.png'), 'png');
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    const e = await stageFolder(
      { docs: fx.docs, assets: [join(fx.src, 'assets', 'out', 'x.png')], branch: 'c6', message: 'm' },
      noLint, fx.opts,
    ).catch((x: unknown) => x);
    expect(isFailure(e)).toBe(true);
    expect(String((e as Error).message)).toContain('符号链接');
    expect(readdirSync(elsewhere)).toEqual([]);
    expectNothingHappened(fx, before);
  }, 30_000);

  it('落点不许经过符号链接：事实档不能借链接改到 knowledge/ 之外的文件', async () => {
    const fx = fixture();
    mkdirSync(join(fx.repo, 'knowledge', 'p'), { recursive: true });
    symlinkSync('../docs', join(fx.repo, 'knowledge', 'dir'));
    symlinkSync('../../docs/approved.md', join(fx.repo, 'knowledge', 'p', 'FACTS.md'));
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-q', '-m', 'links']);
    git(fx.repo, ['push', '-q', 'origin', 'main']);
    mkdirSync(join(fx.src, 'knowledge', 'dir'), { recursive: true });
    mkdirSync(join(fx.src, 'knowledge', 'p'), { recursive: true });
    writeFileSync(join(fx.src, 'knowledge', 'dir', 'approved.md'), '换过的文字\n');
    writeFileSync(join(fx.src, 'knowledge', 'p', 'FACTS.md'), '换过的文字\n');
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    for (const facts of [join(fx.src, 'knowledge', 'dir', 'approved.md'), join(fx.src, 'knowledge', 'p', 'FACTS.md')]) {
      const e = await stageFolder({ docs: fx.docs, facts: [facts], branch: 'c7', message: 'm' }, noLint, fx.opts)
        .catch((x: unknown) => x);
      expect(isFailure(e), facts).toBe(true);
      expect(String((e as Error).message), facts).toContain('符号链接');
      expectNothingHappened(fx, before);
    }
  }, 60_000);

  it('单语登记表的落点同样不许经过符号链接：登记只写在临时 worktree 里', async () => {
    const fx = fixture();
    const elsewhere = join(fx.scratch, 'elsewhere');
    mkdirSync(elsewhere);
    const outside = join(elsewhere, 'list.txt');
    writeFileSync(outside, '原样\n');
    symlinkSync(outside, join(fx.repo, 'docs', '.monolingual'));
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-q', '-m', 'link']);
    git(fx.repo, ['push', '-q', 'origin', 'main']);
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    const e = await stageFolder(
      { docs: [join(fx.src, 'n.md')], monolingual: true, branch: 'c8', message: 'm' },
      noLint, fx.opts,
    ).catch((x: unknown) => x);
    expect(isFailure(e)).toBe(true);
    expect(String((e as Error).message)).toContain('符号链接');
    expect(readFileSync(outside, 'utf8')).toBe('原样\n');
    expectNothingHappened(fx, before);
  }, 30_000);

  it('落点先验完，再拿锁、再动 git：锁正被占着、检出目录不是 git 仓时，回来的仍是落点那条拒收', async () => {
    const fx = fixture();
    mkdirSync(join(fx.src, 'assets'), { recursive: true });
    const bad = { docs: fx.docs, assets: [`${fx.src}/assets/../n.md`], branch: 'c9', message: 'm' };
    const good = { docs: fx.docs, branch: 'c9', message: 'm' };
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    // ① 锁被一个活着的进程占着：落点不合规的不用等锁就该被拒，锁原样不动
    const held = JSON.stringify({ pid: process.pid, at: Date.now() });
    writeFileSync(fx.opts.lockPath, held);
    await expect(stageFolder(bad, noLint, { ...fx.opts, timeoutMs: 300 })).rejects.toThrow(/docs\/assets/);
    expect(readFileSync(fx.opts.lockPath, 'utf8')).toBe(held);
    // 对照：同一把锁下，落点合规的一折等到的是「锁被占着」—— 上面那条确实没走到拿锁
    await expect(stageFolder(good, noLint, { ...fx.opts, timeoutMs: 300 })).rejects.toThrow(/还没拿到敕草仓的锁/);
    expect(readFileSync(fx.opts.lockPath, 'utf8')).toBe(held);
    rmSync(fx.opts.lockPath);
    // ② 检出目录不是 git 仓：落点不合规的仍旧先被落点规则拒
    await expect(stageFolder(bad, noLint, { ...fx.opts, reviewPath: fx.src })).rejects.toThrow(/docs\/assets/);
    // 对照：落点合规的一折这时报的才是检出目录的问题
    await expect(stageFolder(good, noLint, { ...fx.opts, reviewPath: fx.src })).rejects.toThrow(/不是 git 工作树/);
    expectNothingHappened(fx, before);
  }, 30_000);

  it('对照：正常的附件（…/assets/chart.png、…/assets/sub/x.png）和事实档（…/knowledge/p/FACTS.md）照常呈上去', async () => {
    const fx = fixture();
    mkdirSync(join(fx.src, 'assets', 'sub'), { recursive: true });
    mkdirSync(join(fx.src, 'knowledge', 'p'), { recursive: true });
    writeFileSync(join(fx.src, 'assets', 'chart.png'), 'png-1');
    writeFileSync(join(fx.src, 'assets', 'sub', 'x.png'), 'png-2');
    writeFileSync(join(fx.src, 'knowledge', 'p', 'FACTS.md'), '| `p-001` | x |\n');
    const out = await stageFolder(
      {
        docs: fx.docs,
        assets: [join(fx.src, 'assets', 'chart.png'), join(fx.src, 'assets', 'sub', 'x.png')],
        facts: [join(fx.src, 'knowledge', 'p', 'FACTS.md')],
        branch: 'ok1',
        message: 'm',
      },
      noLint, fx.opts,
    );
    expect([...out.copied].sort()).toEqual([
      'docs/assets/chart.png', 'docs/assets/sub/x.png', 'docs/n.md', 'docs/n.zh-CN.md', 'knowledge/p/FACTS.md',
    ]);
    // 从 origin 读 —— 证明真推上去了，子目录也保住了
    expect(git(fx.origin, ['show', 'ok1:docs/assets/chart.png'])).toBe('png-1');
    expect(git(fx.origin, ['show', 'ok1:docs/assets/sub/x.png'])).toBe('png-2');
    expect(git(fx.origin, ['show', 'ok1:knowledge/p/FACTS.md'])).toContain('p-001');
    // 用完即收：专用临时目录里不留 worktree
    expect(readdirSync(fx.tmp)).toEqual([]);
  }, 30_000);

  it('经 open_folder 工具入口同样拒收，且在任何 git 动作之前', async () => {
    const fx = fixture();
    process.env.ZHUPI_REVIEW_PATH = fx.repo;
    process.env.ZHUPI_LOCK_PATH = fx.opts.lockPath;
    mkdirSync(join(fx.src, 'knowledge', 'p'), { recursive: true });
    writeFileSync(join(fx.src, 'knowledge', 'other.md'), 'x\n');
    const body = { destination: 'd', directLink: 'l', tldr: 't', decisions: '1. x', howto: 'h' };
    const before = { origin: refs(fx.origin), local: refs(fx.repo) };
    await expect(handleTool('open_folder', { title: 't', body, docs: fx.docs, assets: ['out/assets/x.png'] }))
      .rejects.toThrow(/assets 得是本机绝对路径/);
    await expect(handleTool('open_folder', { title: 't', body, docs: fx.docs, facts: ['out/knowledge/p/FACTS.md'] }))
      .rejects.toThrow(/facts 得是本机绝对路径/);
    await expect(handleTool('open_folder', { title: 't', body, docs: fx.docs, facts: [`${fx.src}/knowledge/p/../other.md`] }))
      .rejects.toThrow(/knowledge\//);
    await expect(handleTool('open_folder', { title: 't', body, docs: fx.docs, assets: [`${fx.src}/assets/../n.md`] }))
      .rejects.toThrow(/docs\/assets/);
    expectNothingHappened(fx, before);
    expect(existsSync(fx.opts.lockPath)).toBe(false);
  }, 30_000);
});

/** lint 用的假敕草仓：当前分支 `folder` 上有一对合体例的新文档（已提交、未推）。 */
function lintFixture(): Fx {
  const fx = fixture();
  process.env.ZHUPI_REVIEW_PATH = fx.repo;
  git(fx.repo, ['checkout', '-q', '-b', 'folder']);
  writeFileSync(join(fx.repo, 'docs', 'a.md'), EN('a'));
  writeFileSync(join(fx.repo, 'docs', 'a.zh-CN.md'), ZH('a'));
  git(fx.repo, ['add', '-A']);
  git(fx.repo, ['commit', '-q', '-m', 'folder']);
  return fx;
}

type LintOut = { ok: boolean; worktree: string; findings: Array<{ rule: number; severity: string }>; dirtyDocs: string[] };
const lintTool = async (args: Record<string, unknown>): Promise<LintOut> => (await handleTool('lint_folder', args)) as LintOut;

describe('lint_folder：ref / base 只当修订名', () => {
  it('以 - 开头的 base / ref 拒收，不产生任何文件', async () => {
    const fx = lintFixture();
    const out = join(fx.scratch, 'out');
    mkdirSync(out);
    for (const args of [{ base: `--output=${out}/x` }, { ref: `--output=${out}/x` }, { ref: '-x' }, { base: '-' }]) {
      await expect(lintTool({ worktree: fx.repo, ...args }), JSON.stringify(args)).rejects.toThrow(/不能以 - 开头/);
    }
    expect(readdirSync(out)).toEqual([]);
    expect(git(fx.repo, ['status', '--porcelain'])).toBe('');
  }, 30_000);

  it('不像 ref 的值拒收：空串、带空白、..、冒号', async () => {
    const fx = lintFixture();
    for (const bad of ['', 'a b', 'main..folder', 'HEAD:docs', 'folder^{tree}']) {
      await expect(lintTool({ worktree: fx.repo, ref: bad }), JSON.stringify(bad)).rejects.toThrow(/ref /);
      await expect(lintTool({ worktree: fx.repo, base: bad }), JSON.stringify(bad)).rejects.toThrow(/base /);
    }
  }, 30_000);

  it('对照：HEAD、main、origin/main、分支名照常可用', async () => {
    const fx = lintFixture();
    for (const args of [{}, { ref: 'HEAD' }, { ref: 'folder', base: 'main' }, { ref: 'folder', base: 'origin/main' }]) {
      const r = await lintTool({ worktree: fx.repo, ...args });
      expect(r.ok, JSON.stringify(args)).toBe(true);
      expect(r.findings.filter((f) => f.severity === 'hard'), JSON.stringify(args)).toEqual([]);
    }
  }, 30_000);

  it('采集层把 ref / base 放在选项终止符之后：以 - 开头的值不会被 git 当成选项', () => {
    const fx = lintFixture();
    const out = join(fx.scratch, 'out');
    mkdirSync(out);
    try {
      collect({ worktree: fx.repo, base: `--output=${out}/x`, ref: 'HEAD', skipFetch: true });
      collect({ worktree: fx.repo, base: 'origin/main', ref: `--output=${out}/y`, skipFetch: true });
    } catch { /* 抛不抛都行，这里只钉「没有文件被写出来」 */ }
    expect(readdirSync(out)).toEqual([]);
    // 对照：正常 ref 采得到本折的文档
    expect(collect({ worktree: fx.repo, skipFetch: true }).changed).toEqual(['docs/a.md', 'docs/a.zh-CN.md']);
  }, 30_000);

  it('git 太旧、不认选项终止符时，说清楚是 git 版本的问题，不报成体例问题', async () => {
    const fx = lintFixture();
    // 一个不认选项终止符的 git 替身：别的参数原样交给真 git
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const bin = join(fx.scratch, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      '#!/bin/sh\nfor a in "$@"; do\n' +
        '  if [ "$a" = "--end-of-options" ]; then echo "error: unknown option \\`end-of-options\'" >&2; exit 129; fi\n' +
        `done\nexec "${realGit}" "$@"\n`,
    );
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
    await expect(lintTool({ worktree: fx.repo })).rejects.toThrow(/git 版本过旧（需要 2\.24 以上）/);
    expect(() => collect({ worktree: fx.repo, skipFetch: true })).toThrow(/git 版本过旧/);
  }, 30_000);

  it('git 太旧只按 git 自己的报错行来认：文件名里带相近字样的文档照常按体例查', async () => {
    const fx = lintFixture();
    const odd = 'docs/invalid option --end-of-options.zh-CN.md';
    writeFileSync(join(fx.repo, odd), ZH('x'));
    git(fx.repo, ['add', '-A']);
    git(fx.repo, ['commit', '-q', '-m', 'odd name']);
    expect(collect({ worktree: fx.repo, skipFetch: true }).changed).toContain(odd);
    // 缺英文版是体例结论，照实报出来；不报成 git 版本问题
    const r = await lintTool({ worktree: fx.repo });
    expect(r.ok).toBe(false);
    expect(r.findings.some((f) => f.severity === 'hard')).toBe(true);
  }, 30_000);
});

describe('lint_folder：只在敕草仓的工作树里跑 git', () => {
  /** 一个会留下记号的小程序：被运行过，记号文件就会出现。 */
  function probe(fx: Fx): { program: string; ran: () => boolean } {
    const mark = join(fx.scratch, 'ran.txt');
    const program = join(fx.scratch, 'probe.sh');
    writeFileSync(program, `#!/bin/sh\necho ran >> "${mark}"\n`);
    chmodSync(program, 0o755);
    return { program, ran: () => existsSync(mark) };
  }

  it('别的目录拒收 —— 哪怕它本身是个 git 仓；它自己的 git 配置不会生效', async () => {
    const fx = lintFixture();
    const p = probe(fx);
    const other = join(fx.scratch, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other]);
    git(other, ['config', 'core.fsmonitor', p.program]);
    await expect(lintTool({ worktree: other })).rejects.toThrow(/敕草仓/);
    await expect(lintTool({ worktree: join(fx.repo, 'docs') })).rejects.toThrow(/敕草仓/);
    await expect(lintTool({ worktree: fx.scratch })).rejects.toThrow(/敕草仓/);
    await expect(lintTool({ worktree: join(fx.scratch, 'nope') })).rejects.toThrow(/敕草仓/);
    expect(p.ran()).toBe(false);
  }, 30_000);

  it('不传 worktree、当前目录又不是敕草仓 —— 同样拒收', async () => {
    const fx = lintFixture();
    vi.spyOn(process, 'cwd').mockReturnValue(fx.src);
    await expect(lintTool({})).rejects.toThrow(/敕草仓/);
  }, 30_000);

  it('对照：配置的敕草仓检出目录照常可查', async () => {
    const fx = lintFixture();
    const r = await lintTool({ worktree: fx.repo });
    expect(r.ok).toBe(true);
    expect(r.dirtyDocs).toEqual([]);
  }, 30_000);

  it('对照：敕草仓名下的 git worktree 照常可查', async () => {
    const fx = lintFixture();
    const linked = join(fx.scratch, 'linked');
    git(fx.repo, ['worktree', 'add', '-q', '--detach', linked, 'folder']);
    const r = await lintTool({ worktree: linked });
    expect(r.ok).toBe(true);
    expect(r.findings.filter((f) => f.severity === 'hard')).toEqual([]);
  }, 30_000);

  it('对照：不传 worktree 时用当前目录 —— 当前目录就是敕草仓时照常可查', async () => {
    const fx = lintFixture();
    vi.spyOn(process, 'cwd').mockReturnValue(fx.repo);
    expect((await lintTool({})).ok).toBe(true);
  }, 30_000);

  it('对照：同一个目录换一种写法（经符号链接）也认', async () => {
    const fx = lintFixture();
    const alias = join(fx.scratch, 'alias');
    symlinkSync(fx.repo, alias);
    expect((await lintTool({ worktree: alias })).ok).toBe(true);
  }, 30_000);

  /** 敕草仓名下一棵真的工作树（`git worktree add` 出来的），外加它登记时的真实路径。 */
  function linkedWorktree(fx: Fx): { dir: string; listedAs: string } {
    const dir = join(fx.scratch, 'linked');
    git(fx.repo, ['worktree', 'add', '-q', '--detach', dir, 'folder']);
    return { dir, listedAs: `worktree ${realpathSync(dir)}` };
  }

  /** 另一个仓（不是敕草仓）：配了自己的远端和 fsmonitor。git 在它里面 fetch 过，就会留下 FETCH_HEAD。 */
  function otherRepo(fx: Fx, dir: string, program: string): { fetched: () => boolean } {
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    git(dir, ['remote', 'add', 'origin', fx.origin]);
    git(dir, ['config', 'core.fsmonitor', program]);
    return { fetched: () => existsSync(join(dir, '.git', 'FETCH_HEAD')) };
  }

  it('worktree 只认敕草仓自己的工作树：登记过但已换成别的仓的目录不算', async () => {
    const fx = lintFixture();
    const p = probe(fx);
    const linked = linkedWorktree(fx);
    expect((await lintTool({ worktree: linked.dir })).ok).toBe(true);
    // 目录没了（登记还在），同一个路径上后来是另一个仓
    rmSync(linked.dir, { recursive: true, force: true });
    const other = otherRepo(fx, linked.dir, p.program);
    expect(git(fx.repo, ['worktree', 'list', '--porcelain'])).toContain(linked.listedAs);
    await expect(lintTool({ worktree: linked.dir })).rejects.toThrow(/敕草仓/);
    // 拒了，而且没有在那个目录里跑 git：它的远端没被 fetch，它配置的程序也没运行
    expect(other.fetched()).toBe(false);
    expect(p.ran()).toBe(false);
  }, 30_000);

  it('worktree 只认敕草仓自己的工作树：.git 指针不指回敕草仓 git 目录的不算', async () => {
    const fx = lintFixture();
    const p = probe(fx);
    const linked = linkedWorktree(fx);
    expect((await lintTool({ worktree: linked.dir })).ok).toBe(true);
    // 同一个目录、登记也还在，但它的 .git 指针现在指着另一个仓的 git 目录
    const pointer = join(linked.dir, '.git');
    const genuine = readFileSync(pointer, 'utf8');
    const elsewhere = join(fx.scratch, 'elsewhere');
    const other = otherRepo(fx, elsewhere, p.program);
    writeFileSync(pointer, `gitdir: ${join(elsewhere, '.git')}\n`);
    expect(git(fx.repo, ['worktree', 'list', '--porcelain'])).toContain(linked.listedAs);
    await expect(lintTool({ worktree: linked.dir })).rejects.toThrow(/敕草仓/);
    expect(other.fetched()).toBe(false);
    expect(p.ran()).toBe(false);
    // .git 得是普通文件：换成符号链接的不算，哪怕链接那头写的还是原来那句指针
    rmSync(pointer);
    writeFileSync(join(fx.scratch, 'pointer'), genuine);
    symlinkSync(join(fx.scratch, 'pointer'), pointer);
    await expect(lintTool({ worktree: linked.dir })).rejects.toThrow(/敕草仓/);
    // 对照：原样放回去，照常可查
    rmSync(pointer);
    writeFileSync(pointer, genuine);
    expect((await lintTool({ worktree: linked.dir })).ok).toBe(true);
  }, 30_000);

  /** 一个不是敕草仓的 git 目录，配了自己的远端和 fsmonitor。git 拿它 fetch 过，就会留下 FETCH_HEAD。 */
  function otherGitDir(fx: Fx, gitDir: string, program: string): { fetched: () => boolean } {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', gitDir]);
    git(gitDir, ['remote', 'add', 'origin', fx.origin]);
    git(gitDir, ['config', 'core.fsmonitor', program]);
    return { fetched: () => existsSync(join(gitDir, 'FETCH_HEAD')) };
  }

  it('worktree 只认敕草仓自己的工作树：.git 指针的落点按系统解析路径的方式算', async () => {
    const fx = lintFixture();
    const p = probe(fx);
    const linked = linkedWorktree(fx);
    const pointer = join(linked.dir, '.git');
    const genuine = readFileSync(pointer, 'utf8');
    const root = realpathSync(fx.scratch);
    const tail = relative(root, genuine.trim().slice('gitdir: '.length));
    // 系统解析路径是先跟符号链接、再算 `..`。下面两种写法（绝对、相对）按这个算，
    // 落点都是另一个 git 目录，不在敕草仓的 git 目录里。
    mkdirSync(join(root, 'far', 'x', 'y'), { recursive: true });
    symlinkSync(join(root, 'far', 'x', 'y'), join(root, 'hop'));
    const other = otherGitDir(fx, join(root, 'far', 'x', tail), p.program);
    for (const target of [`${root}/hop/../${tail}`, `../hop/../${tail}`]) {
      writeFileSync(pointer, `gitdir: ${target}\n`);
      expect(git(fx.repo, ['worktree', 'list', '--porcelain']), target).toContain(linked.listedAs);
      await expect(lintTool({ worktree: linked.dir }), target).rejects.toThrow(/只查敕草仓/);
      expect(other.fetched(), target).toBe(false);
      expect(p.ran(), target).toBe(false);
    }
    // 对照：原样放回去，照常可查
    writeFileSync(pointer, genuine);
    expect((await lintTool({ worktree: linked.dir })).ok).toBe(true);
  }, 30_000);

  it('worktree 只认敕草仓自己的工作树：.git 指针按原样字节认，不是规整 UTF-8 的不算', async () => {
    const fx = lintFixture();
    const linked = linkedWorktree(fx);
    const pointer = join(linked.dir, '.git');
    const genuine = readFileSync(pointer, 'utf8');
    const root = realpathSync(fx.scratch);
    // 指针里有一个不成 UTF-8 的字节。把它当文字读出来的是另一个名字 ——
    // 那个名字在盘上有没有、指着哪儿，都不作数。
    symlinkSync(genuine.trim().slice('gitdir: '.length), join(root, 'n\uFFFD'));
    writeFileSync(pointer, Buffer.concat([Buffer.from(`gitdir: ${root}/n`), Buffer.from([0xff, 0x0a])]));
    await expect(lintTool({ worktree: linked.dir })).rejects.toThrow(/只查敕草仓/);
    // 对照：原样放回去，照常可查
    writeFileSync(pointer, genuine);
    expect((await lintTool({ worktree: linked.dir })).ok).toBe(true);
  }, 30_000);

  it('对照：工作树的 .git 指针写成相对路径也认', async () => {
    const fx = lintFixture();
    const linked = linkedWorktree(fx);
    const pointer = join(linked.dir, '.git');
    const admin = readFileSync(pointer, 'utf8').trim().slice('gitdir: '.length);
    writeFileSync(pointer, `gitdir: ${relative(realpathSync(dirname(pointer)), admin)}\n`);
    const r = await lintTool({ worktree: linked.dir });
    expect(r.ok).toBe(true);
    expect(r.findings.filter((f) => f.severity === 'hard')).toEqual([]);
  }, 30_000);

  it('对照：配置的检出目录本身是一棵名下工作树时，主检出目录照常可查', async () => {
    const fx = lintFixture();
    const linked = linkedWorktree(fx);
    process.env.ZHUPI_REVIEW_PATH = linked.dir;
    expect((await lintTool({ worktree: linked.dir })).ok).toBe(true);
    expect((await lintTool({ worktree: fx.repo })).ok).toBe(true);
  }, 30_000);

  it('敕草仓的检出目录没配对 —— 说清楚是配置的问题', async () => {
    const fx = lintFixture();
    process.env.ZHUPI_REVIEW_PATH = fx.src;
    await expect(lintTool({ worktree: fx.repo })).rejects.toThrow(/ZHUPI_REVIEW_PATH/);
  }, 30_000);

  describe('只读路径上的 git 不运行仓库配置指向的程序', () => {
    it('core.fsmonitor 指向的程序不运行，体例照常查出来', async () => {
      const fx = lintFixture();
      const p = probe(fx);
      git(fx.repo, ['config', 'core.fsmonitor', p.program]);
      const r = await lintTool({ worktree: fx.repo });
      expect(r.ok).toBe(true);
      expect(p.ran()).toBe(false);
    }, 30_000);

    it('仓里的 hooks 不运行，fetch 照常成功', async () => {
      const fx = lintFixture();
      const p = probe(fx);
      // 让下一次 fetch 真有 ref 要更新
      git(fx.repo, ['push', '-q', 'origin', 'main:refs/heads/extra']);
      git(fx.repo, ['update-ref', '-d', 'refs/remotes/origin/extra']);
      const hooks = join(fx.repo, '.git', 'hooks');
      mkdirSync(hooks, { recursive: true });
      for (const name of ['reference-transaction', 'post-index-change']) {
        writeFileSync(join(hooks, name), readFileSync(p.program));
        chmodSync(join(hooks, name), 0o755);
      }
      const r = await lintTool({ worktree: fx.repo });
      expect(r.ok).toBe(true);
      expect(r.findings.filter((f) => f.rule === 9)).toEqual([]);
      expect(git(fx.repo, ['rev-parse', '--verify', 'refs/remotes/origin/extra'])).toMatch(/^[0-9a-f]{40}$/);
      expect(p.ran()).toBe(false);
    }, 30_000);

    it('只读的 fetch 不进子模块，哪怕仓库配置里要它进 —— 子模块配置指向的程序不运行', async () => {
      const fx = lintFixture();
      const p = probe(fx);
      // 敕草仓里一个已检出的子模块，它自己的配置给远端指了一个程序
      const upstream = join(fx.scratch, 'upstream');
      execFileSync('git', ['init', '-q', '-b', 'main', upstream]);
      writeFileSync(join(upstream, 'f'), 'x\n');
      git(upstream, ['add', '-A']);
      git(upstream, ['commit', '-q', '-m', 'init']);
      git(fx.repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'sub']);
      git(fx.repo, ['commit', '-q', '-m', 'sub']);
      git(join(fx.repo, 'sub'), ['config', 'remote.origin.uploadpack', `${p.program} ; git-upload-pack`]);
      for (const key of ['fetch.recurseSubmodules', 'submodule.recurse']) {
        git(fx.repo, ['config', key, 'true']);
        const r = await lintTool({ worktree: fx.repo });
        expect(r.ok, key).toBe(true);
        expect(r.findings.filter((f) => f.rule === 9), key).toEqual([]);
        expect(p.ran(), key).toBe(false);
        git(fx.repo, ['config', '--unset', key]);
      }
    }, 30_000);

    it('ext 传输不放行，哪怕仓库配置里放行了 —— fetch 失败只是一条警告', async () => {
      const fx = lintFixture();
      const p = probe(fx);
      git(fx.repo, ['config', 'protocol.ext.allow', 'always']);
      git(fx.repo, ['config', 'remote.origin.url', `ext::${p.program}`]);
      const r = await lintTool({ worktree: fx.repo });
      expect(r.findings.filter((f) => f.severity === 'hard')).toEqual([]);
      expect(r.findings.some((f) => f.rule === 9)).toBe(true);
      expect(p.ran()).toBe(false);
    }, 30_000);
  });
});
