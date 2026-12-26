import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { acquireLock, stageFolder, factsTarget, factIds, STALE_MS } from '../src/worktree.js';
import { isFailure } from '../src/errors.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();

/** 造一个假敕草仓：bare 当 origin，clone 当本地 checkout，main 上有一篇旧文档。 */
function fakeReviewRepo(): { repo: string; origin: string; scratch: string } {
  const scratch = mkdtempSync(join(tmpdir(), 'zhupi-test-'));
  const origin = join(scratch, 'origin.git');
  const repo = join(scratch, 'review');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo]);
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'docs', 'already-here.md'), '旧的\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  return { repo, origin, scratch };
}

const scratches: string[] = [];
const mkScratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'zhupi-src-'));
  scratches.push(d);
  return d;
};
afterEach(() => {
  for (const d of scratches.splice(0)) rmSync(d, { recursive: true, force: true });
});

const lockPath = (): string => join(mkScratch(), 'review.lock');

describe('锁：崩溃后不能死锁（O_EXLOCK 在 Node 25 上不存在，这条是替代方案的命脉）', () => {
  beforeAll(() => {
    // 子进程要 import 编译产物；`npm test` 里 tsc 先跑，单跑这个文件时补一次。
    execFileSync('npx', ['tsc'], { cwd: root, stdio: 'ignore' });
  });

  it('持锁进程被 SIGKILL 之后，下一次拿锁**不超时**（真 kill 一个子进程）', async () => {
    const path = lockPath();
    const script = `
      import { acquireLock } from '${join(root, 'dist/worktree.js')}';
      await acquireLock({ lockPath: ${JSON.stringify(path)} });
      process.stdout.write('held\\n');
      setInterval(() => {}, 1000);   // 抓着锁不放，等着被 kill
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((r) => { child.stdout.on('data', (b: Buffer) => { if (String(b).includes('held')) r(); }); });
    expect(existsSync(path)).toBe(true);
    const held = JSON.parse(readFileSync(path, 'utf8')) as { pid: number };
    expect(held.pid).toBe(child.pid);

    child.kill('SIGKILL');
    await new Promise<void>((r) => { child.on('exit', () => r()); });
    // 锁文件**还在**（SIGKILL 没有 finally），所以这条走的是判活那条路，不是「文件没了」。
    expect(existsSync(path)).toBe(true);

    const t0 = Date.now();
    const release = await acquireLock({ lockPath: path, timeoutMs: 5_000 });
    expect(Date.now() - t0).toBeLessThan(3_000);
    release();
    expect(existsSync(path)).toBe(false);
  }, 30_000);

  it('持锁进程还活着 —— 等到超时，报「另一个会话在呈折」，不是挂死', async () => {
    const path = lockPath();
    const release = await acquireLock({ lockPath: path, isAlive: () => true });
    try {
      const t0 = Date.now();
      await expect(acquireLock({ lockPath: path, timeoutMs: 600, isAlive: () => true }))
        .rejects.toThrow(/另一个会话/);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(500);
    } finally {
      release();
    }
  });

  it('锁文件写了一半就崩（内容读不出来）—— 当陈旧，可抢', async () => {
    const path = lockPath();
    writeFileSync(path, '{"pid":');
    const release = await acquireLock({ lockPath: path, timeoutMs: 2_000 });
    release();
  });

  it('锁太老（超过 STALE_MS）—— 当陈旧，即便 pid 还活着', async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: process.pid, at: Date.now() - STALE_MS - 1_000 }));
    const release = await acquireLock({ lockPath: path, timeoutMs: 2_000, isAlive: () => true });
    release();
  });

  // 陈旧阈值必须**从 git 超时预算推导、判定时现算**，不能是写死的 5 分钟。
  // 反例（旧实现，STALE_MS = 300_000）：一次慢 push 合法持锁能到 ~540s（fetch/commit/push
  // 各自可吃满超时），却在 300s 就被判陈旧、锁被抢走 —— 正是这把锁该防的事。
  // 这条把 ZHUPI_GIT_TIMEOUT_MS 调大，断言一把「按旧 5 分钟早就算老」的活锁**不被抢**：
  //   阈值 = max(600s, 3×gitTimeout + 60s)，gitTimeout=5min 时 = 960s，350s 的锁还很新。
  it('陈旧阈值随 ZHUPI_GIT_TIMEOUT_MS 涨 —— 超时调大后，按旧 300s 早该算老的活锁不被抢', async () => {
    const path = lockPath();
    const prev = process.env.ZHUPI_GIT_TIMEOUT_MS;
    process.env.ZHUPI_GIT_TIMEOUT_MS = String(5 * 60_000); // 单次 git 超时 5 分钟 → 阈值 960s
    // 锁的岁数 = 350s：越过旧的 300s，但远没到新阈值 960s。pid 还活着。
    writeFileSync(path, JSON.stringify({ pid: process.pid, at: Date.now() - 350_000 }));
    try {
      // 抢不到就会等到超时报「另一个会话」—— 那正是「没被判陈旧」的证据。
      await expect(acquireLock({ lockPath: path, timeoutMs: 500, isAlive: () => true }))
        .rejects.toThrow(/另一个会话/);
      // 锁原样还在，pid 没被换（没发生 rename-aside 抢锁）。
      expect((JSON.parse(readFileSync(path, 'utf8')) as { pid: number }).pid).toBe(process.pid);
    } finally {
      if (prev === undefined) delete process.env.ZHUPI_GIT_TIMEOUT_MS;
      else process.env.ZHUPI_GIT_TIMEOUT_MS = prev;
    }
  });

  // 变异战役（2026-07-30）里「拿到后不回读确认」**原样存活** —— 那句防御当时是零覆盖的。
  // 它防的是文件头写的残留竞态：A 读到陈旧锁 → C 抢先拿锁 → A 把 C 的新锁挪走。
  // 微秒级窗口靠并发跑撞不出来，所以开了 onCreated 这个接缝，直接把那一手插进去。
  it('建好锁之后被人挪走 —— 回读发现不是自己的，重新排队而不是揣着假锁往下走', async () => {
    const path = lockPath();
    let stolen = 0;
    const release = await acquireLock({
      lockPath: path,
      timeoutMs: 5_000,
      onCreated: () => {
        // 只偷第一次：第二轮让它正常拿到，否则测试会一直转到超时。
        if (stolen === 0) {
          stolen += 1;
          writeFileSync(path, JSON.stringify({ pid: 999_999, at: Date.now() }));
        }
      },
      // 偷锁那一手写的是个不存在的 pid，判活说它死了 —— 于是第二轮能抢回来。
      isAlive: (pid) => pid === process.pid,
    });
    expect(stolen).toBe(1);
    // 关键断言：最终握在手里的锁**确实是自己的**。
    expect((JSON.parse(readFileSync(path, 'utf8')) as { pid: number }).pid).toBe(process.pid);
    release();
  }, 20_000);

  it('两个真进程同时抢 —— 持锁窗口不重叠（这才叫锁生效）', async () => {
    const path = lockPath();
    const one = (tag: string): Promise<string> => {
      const script = `
        import { acquireLock } from '${join(root, 'dist/worktree.js')}';
        const rel = await acquireLock({ lockPath: ${JSON.stringify(path)}, timeoutMs: 20000 });
        const t0 = Date.now();
        await new Promise((r) => setTimeout(r, 400));
        rel();
        process.stdout.write(JSON.stringify({ tag: '${tag}', t0, t1: Date.now() }));
      `;
      return new Promise((res, rej) => {
        const c = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        c.stdout.on('data', (b: Buffer) => { out += String(b); });
        c.stderr.on('data', (b: Buffer) => { err += String(b); });
        c.on('exit', (code) => (code === 0 ? res(out) : rej(new Error(err))));
      });
    };
    const [a, b] = (await Promise.all([one('a'), one('b')])).map((s) => JSON.parse(s) as { t0: number; t1: number });
    const overlap = Math.min(a!.t1, b!.t1) - Math.max(a!.t0, b!.t0);
    expect(overlap).toBeLessThanOrEqual(0);
  }, 40_000);
});

describe('stageFolder：端到端', () => {
  const noLint = async (): Promise<void> => {};

  it('推上去了，远端真多一个分支，内容逐字节相等', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'demo.md'), '# English\n\n正文里有中文\n');
    writeFileSync(join(src, 'demo.zh-CN.md'), '# 中文\n');
    mkdirSync(join(src, 'img'));
    writeFileSync(join(src, 'img', 'p.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]));
    try {
      const out = await stageFolder(
        {
          docs: [join(src, 'demo.md'), join(src, 'demo.zh-CN.md')],
          assets: [join(src, 'img', 'p.png')],
          branch: 'demo-folder',
          message: '读物：demo',
        },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      expect(out.copied.sort()).toEqual(['docs/assets/p.png', 'docs/demo.md', 'docs/demo.zh-CN.md']);

      // 从 **origin**（bare）读，不是从本地读 —— 证明真推上去了
      expect(git(origin, ['rev-parse', '--verify', 'demo-folder'])).toBe(out.headSha);
      expect(git(origin, ['show', 'demo-folder:docs/demo.md'])).toBe('# English\n\n正文里有中文');
      const png = execFileSync('git', ['show', 'demo-folder:docs/assets/p.png'], { cwd: origin, maxBuffer: 1 << 20 });
      expect(Buffer.compare(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]))).toBe(0);

      // worktree 收干净了
      expect(git(repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');
      expect(existsSync(out.worktree)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // MILESTONES 判据：不合格时远端零变化、本地零残留。
  // 老脚本做不到这一点 —— 它跑的时候分支早被人手推上去了。
  it('lint 不合格 —— 远端零变化，本地无残留 worktree、无残留分支', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'bad.md'), 'x\n');
    const before = git(origin, ['for-each-ref', '--format=%(refname)']);
    try {
      await expect(stageFolder(
        { docs: [join(src, 'bad.md')], branch: 'bad-folder', message: 'm' },
        async () => { throw new Error('体例不合格：缺中文对子'); },
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      )).rejects.toThrow(/体例不合格/);

      expect(git(origin, ['for-each-ref', '--format=%(refname)'])).toBe(before);
      expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).not.toContain('bad-folder');
      expect(git(repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 分支已存在一律拦。**「本地有」和「远端有」是两件事，提示不同** ——
  // 逐条断言在下面「崩溃残留要说人话」那一组里。这里只钉「一定拦得住」。
  it('分支已存在 —— 明着报，不覆盖（重复呈折是真事故）', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'a.md'), 'x\n');
    git(repo, ['branch', 'taken']);
    try {
      await expect(stageFolder(
        { docs: [join(src, 'a.md')], branch: 'taken', message: 'm' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      )).rejects.toThrow(/分支 taken/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('文件名撞上 main 里已有的 —— 明着报，不静默覆盖', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'already-here.md'), '新的\n');
    try {
      await expect(stageFolder(
        { docs: [join(src, 'already-here.md')], branch: 'clash', message: 'm' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      )).rejects.toThrow(/已经在 main 上/);
      expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).not.toContain('clash');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 2026-08-18 实撞（olympic v2 / #148）：史馆按体例要跨折累积，
  // 但 FACTS.md 一旦随某折进了 main，后面每一折都改不动它——8 条新查的事实进不去。
  // 判据不是「随便覆盖」而是**只进不出**：id 不许丢，改内容/标失效/重排全放行。
  it('事实档同名 —— 允许更新（史馆跨折累积），旧 id 一条不丢就放行', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    // main 上先有一份（模拟前一折已合）
    mkdirSync(join(repo, 'knowledge', 'olympic-trip'), { recursive: true });
    writeFileSync(join(repo, 'knowledge', 'olympic-trip', 'FACTS.md'),
      '| `olympic-001` | 旧 claim | — |\n| `olympic-002` | 另一条 | — |\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'facts v1']);
    git(repo, ['push', '-q', 'origin', 'main']);

    mkdirSync(join(src, 'knowledge', 'olympic-trip'), { recursive: true });
    writeFileSync(join(src, 'knowledge', 'olympic-trip', 'FACTS.md'),
      // 001 改了内容、002 标失效、011 是新增 —— 三种都该放行
      '| `olympic-001` | 改过的 claim | — |\n| `olympic-002` | ~~另一条~~ ❌已失效 | — |\n| `olympic-011` | 新查的 | — |\n');
    writeFileSync(join(src, 'v2.md'), '# en\n');
    writeFileSync(join(src, 'v2.zh-CN.md'), '# 中\n');
    try {
      const out = await stageFolder(
        {
          docs: [join(src, 'v2.md'), join(src, 'v2.zh-CN.md')],
          facts: [join(src, 'knowledge', 'olympic-trip', 'FACTS.md')],
          branch: 'facts-update', message: 'm',
        },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      expect(out.copied).toContain('knowledge/olympic-trip/FACTS.md');
      const pushed = git(origin, ['show', 'facts-update:knowledge/olympic-trip/FACTS.md']);
      expect(pushed).toContain('olympic-011');       // 新增落上了
      expect(pushed).toContain('❌已失效');           // 失效标记落上了
      expect(pushed).toContain('改过的 claim');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('事实档更新丢了旧 id —— 拦住，并报出丢的是哪几条', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    mkdirSync(join(repo, 'knowledge', 'olympic-trip'), { recursive: true });
    writeFileSync(join(repo, 'knowledge', 'olympic-trip', 'FACTS.md'),
      '| `olympic-001` | a | — |\n| `olympic-002` | b | — |\n| `olympic-003` | c | — |\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'facts v1']);
    git(repo, ['push', '-q', 'origin', 'main']);
    const before = git(origin, ['for-each-ref', '--format=%(refname)']);

    mkdirSync(join(src, 'knowledge', 'olympic-trip'), { recursive: true });
    writeFileSync(join(src, 'knowledge', 'olympic-trip', 'FACTS.md'),
      '| `olympic-001` | a | — |\n');   // 002 / 003 整段删了
    writeFileSync(join(src, 'v3.md'), '# en\n');
    try {
      const e = await stageFolder(
        {
          docs: [join(src, 'v3.md')],
          facts: [join(src, 'knowledge', 'olympic-trip', 'FACTS.md')],
          branch: 'facts-lossy', message: 'm',
        },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((err: unknown) => err);
      expect(isFailure(e)).toBe(true);
      const msg = String((e as Error).message);
      expect(msg).toContain('olympic-002');
      expect(msg).toContain('olympic-003');
      expect(msg).not.toContain('olympic-001');    // 没丢的不该出现在名单里
      // 远端零变化、本地无残留分支
      expect(git(origin, ['for-each-ref', '--format=%(refname)'])).toBe(before);
      expect(git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])).not.toContain('facts-lossy');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('源文件不存在 —— 报出是哪一个，不是 ENOENT stack', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    try {
      const e = await stageFolder(
        { docs: [join(src, 'nope.md')], branch: 'x', message: 'm' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((err: unknown) => err);
      expect(isFailure(e)).toBe(true);
      expect(String((e as Error).message)).toContain('nope.md');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('两份文档重名 —— 拷进去会互相覆盖，先拦下来', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    mkdirSync(join(src, 'a')); mkdirSync(join(src, 'b'));
    writeFileSync(join(src, 'a', 'same.md'), '1\n');
    writeFileSync(join(src, 'b', 'same.md'), '2\n');
    try {
      await expect(stageFolder(
        { docs: [join(src, 'a', 'same.md'), join(src, 'b', 'same.md')], branch: 'dup', message: 'm' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      )).rejects.toThrow(/重名/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 中文名文件是 #31 那折 22 篇踩过的坑（git 默认转义非 ASCII 路径）。
  it('中文名文档照样推得上去（core.quotePath=false）', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, '官制-第一章.md'), '# 一\n');
    try {
      const out = await stageFolder(
        { docs: [join(src, '官制-第一章.md')], branch: 'zh-name', message: 'm' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      expect(out.copied).toEqual(['docs/官制-第一章.md']);
      expect(git(origin, ['show', 'zh-name:docs/官制-第一章.md'])).toBe('# 一');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

// ── 第二轮评审（2026-07-30）之后补的：两条会让两个进程同时进临界区的时序 ──

describe('锁的两条竞态（评审推演出来的，不是撞出来的）', () => {
  // A 持锁超过 STALE_MS（一次特别慢的 push），B 判它陈旧抢走并进了临界区；
  // A 这时候收工，一句 rmSync 把 B 的有效锁删掉 —— 于是 C 能和 B 同时进去。
  it('持锁超时被人抢走后，自己 release **不能**删掉别人的锁', async () => {
    const path = lockPath();
    const release = await acquireLock({ lockPath: path, timeoutMs: 2_000 });
    // 模拟「B 抢走了」：锁文件现在记着别人的 pid
    writeFileSync(path, JSON.stringify({ pid: 424242, at: Date.now() }));
    release();
    expect(existsSync(path), '别人的锁被我删了').toBe(true);
    expect((JSON.parse(readFileSync(path, 'utf8')) as { pid: number }).pid).toBe(424242);
  });

  // 释放侧的 check-then-act 残留子窗（文件头 ② / SPEC「释放前确认锁还是自己的」那行）。
  // 上一条覆盖的是「回读时锁已经是别人的」—— 那种情况能挡住。但抢锁若恰好落在
  // 「回读确认是自己的」与「rmSync」**之间**，就挡不住了。这条用 onBeforeRelease
  // 把 B 的抢锁精确插进那道缝里，钉住**当前行为**（记录而非断言已消除）：
  // 此刻 B 的新锁会被删掉。文件头把这个亚微秒窗口列为接受残留 —— 前提是本会话已经
  // 过龄到被判陈旧（`staleMs()` 把阈值抬到远超合法持锁，正是为了让这一步近乎不可达），
  // 且真撞了仓 git 的 ref 锁会明着报错兜底。这条测试是那份契约的存证。
  it('回读之后、删除之前被抢 —— 当前行为是删掉抢方的新锁（文件头 ② 记录在案的残留）', async () => {
    const path = lockPath();
    const release = await acquireLock({
      lockPath: path,
      timeoutMs: 2_000,
      // 精确落在回读（已确认是自己的）与 rmSync 之间：B 此刻完成抢锁并建了自己的新锁。
      onBeforeRelease: () => {
        writeFileSync(path, JSON.stringify({ pid: 424242, at: Date.now() }));
      },
    });
    release();
    // 当前行为：B 的新锁被删。若哪天把释放侧也改成 rename-aside 收口，这条会翻红，
    // 提醒同步改文件头 ② 与 SPEC 那行 —— 那正是它存在的意义。
    expect(existsSync(path), 'onBeforeRelease 注入的抢方新锁在删除窗口内被删掉').toBe(false);
  });

  // B 判定陈旧 → B 被调度走 → A 判定陈旧、抢锁、建新锁、回读确认，进临界区
  // → B 醒来 renameSync，挪走的是 A 刚建的**有效**锁（rename 成功）→ B 也进去了。
  it('抢锁时挪到手的不是刚才判陈旧的那一个 —— 原样还回去，继续排队', async () => {
    const path = lockPath();
    // 摆一个陈旧锁（pid 已死）
    writeFileSync(path, JSON.stringify({ pid: 999_998, at: Date.now() - STALE_MS - 1_000 }));
    let swapped = false;
    const release = await acquireLock({
      lockPath: path,
      timeoutMs: 5_000,
      isAlive: (pid) => pid !== 999_998, // 只有那个陈旧 pid 算死的
      onCreated: () => {
        // 第一次建好锁之后立刻替换成「别人的有效锁」，模拟 A 抢先拿到 ——
        // 回读会发现不是自己的，于是重排；重排时看到的是有效锁，等它。
        if (!swapped) {
          swapped = true;
          writeFileSync(path, JSON.stringify({ pid: 999_998, at: Date.now() - STALE_MS - 1_000 }));
        }
      },
    });
    // 最终握在手里的必须是自己的
    expect((JSON.parse(readFileSync(path, 'utf8')) as { pid: number }).pid).toBe(process.pid);
    release();
  }, 20_000);
});

describe('崩溃残留要说人话（第二轮评审）', () => {
  it('本地有分支、远端没有 —— 说是崩溃残留并给清理命令，不是「换个 slug」', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'crashed.md'), 'x\n');
    git(repo, ['branch', 'crashed']); // 模拟上次崩在 push 之前
    try {
      const e = await stageFolder(
        { docs: [join(src, 'crashed.md')], branch: 'crashed', message: 'm' },
        async () => {},
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('崩在中途');
      expect(msg).toContain('branch -D crashed');
      expect(msg).not.toContain('换个 slug');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('远端也有 —— 那是重复呈折，提示不一样', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'dupe.md'), 'x\n');
    git(repo, ['branch', 'dupe']);
    git(repo, ['push', '-q', 'origin', 'dupe']);
    git(repo, ['fetch', '-q', 'origin']);
    try {
      const e = await stageFolder(
        { docs: [join(src, 'dupe.md')], branch: 'dupe', message: 'm' },
        async () => {},
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((x: unknown) => x);
      expect(String((e as Error).message)).toContain('远端已经存在');
      expect(String((e as Error).message)).toContain('list_folders');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 2026-08-03 实战踩到：#74 关折时带 --delete-branch 把远端分支删了，
  // 同名重呈却被判「远端已经存在」。远端 ls-remote 干净、API 404，
  // 挡路的是本地 clone 里过期的 refs/remotes/origin/<branch>——
  // 因为 `git fetch` **不删**已消失的追踪引用，只有 `--prune` 会。
  // 判据必须反映远端真实状态，否则一次正常的关折+重呈会被永久锁死。
  it('远端分支已删、本地只剩过期的 origin/ 追踪引用 —— 该放行，不是重复呈折', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'revived.md'), 'x\n');
    // 呈过一次：建分支、推上去、把追踪引用拉下来
    git(repo, ['branch', 'revived']);
    git(repo, ['push', '-q', 'origin', 'revived']);
    git(repo, ['fetch', '-q', 'origin']);
    git(repo, ['branch', '-D', 'revived']);
    // 折关掉、分支在 GitHub 那侧被删 —— 本地 clone 完全不知情
    git(origin, ['branch', '-D', 'revived']);
    expect(git(repo, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/revived'])).toBeTruthy();

    try {
      const r = await stageFolder(
        { docs: [join(src, 'revived.md')], branch: 'revived', message: 'm' },
        async () => {},
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((x: unknown) => x);
      if (r instanceof Error) throw new Error(`不该失败，却报：${r.message}`);
      expect((r as { headSha: string }).headSha).toBeTruthy();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

// 「本地有这条分支、远端没有」有三种来路，要分开认。说的状态要是真的，给的命令照着跑要管用，
// 不是这个工具推上去过的分支一条都不动。
describe('本地有分支、远端没有：来路分开认，说的话和给的命令都得是真的', () => {
  const noLint = async (): Promise<void> => {};
  const heads = (repo: string): string[] => git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']).split('\n');

  it('呈过的折关掉、远端分支删掉之后 —— 同名重呈照常推上去', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts);
      // 折关掉，分支在远端那一侧被删
      git(origin, ['branch', '-D', 'plan']);

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      const again = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts);
      expect(again.resumed).toBe(false);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(again.headSha);
      expect(git(origin, ['show', 'plan:docs/plan.md'])).toBe('v2');
      expect(git(repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('上一次停在中途、临时 worktree 还占着分支 —— 给的清理命令照着跑能清掉，再呈就通', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    // 停在「开了临时 worktree、还没推」时留下的现场
    const left = mkdtempSync(join(tmpdir(), 'zhupi-wt-'));
    scratches.push(left);
    git(repo, ['worktree', 'add', left, '-b', 'plan', 'origin/main']);
    try {
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts)
        .catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('停在中途');
      expect(msg).not.toContain('换个 slug');
      const cmd = /清掉再来：(.*)$/m.exec(msg)?.[1];
      expect(cmd, `提示里没有清理命令：${msg}`).toBeTruthy();
      // 命令原样执行，必须成功
      execFileSync('sh', ['-c', cmd!], { stdio: ['ignore', 'pipe', 'pipe'] });
      expect(heads(repo)).not.toContain('plan');

      const out = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(out.headSha);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('分支正被别的工作树检出着 —— 说出在哪儿，不给删除命令，那个工作树原样', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'held.md'), 'x\n');
    const hand = join(scratch, 'hand');
    git(repo, ['worktree', 'add', hand, '-b', 'held', 'origin/main']);
    writeFileSync(join(hand, 'wip.txt'), '还没提交的东西\n');
    try {
      const e = await stageFolder(
        { docs: [join(src, 'held.md')], branch: 'held', message: 'm' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('分支 held');
      expect(msg).toContain(git(hand, ['rev-parse', '--show-toplevel']));
      expect(msg).not.toContain('branch -D');
      expect(msg).not.toContain('worktree remove');
      expect(heads(repo)).toContain('held');
      expect(readFileSync(join(hand, 'wip.txt'), 'utf8')).toBe('还没提交的东西\n');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('不是这个工具推上去过的本地分支 —— 不动它（上面的提交还在），照旧报并给命令', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'mine.md'), 'x\n');
    git(repo, ['checkout', '-q', '-b', 'mine']);
    writeFileSync(join(repo, 'docs', 'note.md'), '手上的稿子\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'wip']);
    const tip = git(repo, ['rev-parse', 'mine']);
    git(repo, ['checkout', '-q', 'main']);
    try {
      const e = await stageFolder(
        { docs: [join(src, 'mine.md')], branch: 'mine', message: 'm' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('分支 mine');
      expect(msg).toContain('branch -D mine');
      expect(git(repo, ['rev-parse', 'mine'])).toBe(tip);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('这次 fetch 没成功 —— 核实不了远端，就不替换以前呈过的本地分支', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts);
      const tip = git(repo, ['rev-parse', 'plan']);
      git(origin, ['branch', '-D', 'plan']);
      git(repo, ['fetch', '-q', '--prune', 'origin']);
      // 之后断网：远端现在什么样，问不到
      git(repo, ['remote', 'set-url', 'origin', join(scratch, 'unreachable.git')]);

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts)
        .catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('分支 plan');
      expect(msg).toContain('fetch');
      expect(git(repo, ['rev-parse', 'plan'])).toBe(tip);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('push 没成功 —— 提示与实际一致：本地分支没有留下，原样重试能成', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    // 只让 push 不通，fetch 照常
    git(repo, ['remote', 'set-url', '--push', 'origin', join(scratch, 'unreachable.git')]);
    try {
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts)
        .catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('git push 失败');
      expect(heads(repo)).not.toContain('plan');
      expect(msg).not.toContain('留着');
      expect(msg).not.toContain('手推');
      expect(msg).toContain('原样重试');

      git(repo, ['remote', 'set-url', '--push', 'origin', origin]);
      const out = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(out.headSha);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 换掉以前呈过的本地分支（上面第一条）之前，那条分支上的东西得先有个着落：
  // 呈完之后手上又提交过的话，那些提交别处都没有。
  const refsHolding = (repo: string, sha: string): string[] =>
    git(repo, ['for-each-ref', '--contains', sha, '--format=%(refname)']).split('\n').filter(Boolean);
  /** 呈一次 → 在那条本地分支上手工再提交一笔（不推）→ 远端分支删掉。返回那笔手工提交。 */
  async function pushedThenHandCommit(repo: string, origin: string, scratch: string, src: string, opts: { reviewPath: string; lockPath: string }): Promise<string> {
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts);
    const side = join(scratch, 'side');
    git(repo, ['worktree', 'add', '-q', side, 'plan']);
    writeFileSync(join(side, 'docs', 'plan.md'), 'v1，手上又改了一版，没推\n');
    git(side, ['commit', '-q', '-am', '手上的修订']);
    const tip = git(side, ['rev-parse', 'HEAD']);
    git(repo, ['worktree', 'remove', '--force', side]);
    git(origin, ['branch', '-D', 'plan']);
    return tip;
  }

  it('换掉旧的本地分支之前先把它另存 —— 重呈成功后旧提交仍挂在引用上，结果里说得出在哪儿', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      const handTip = await pushedThenHandCommit(repo, origin, scratch, src, opts);

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      const again = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(again.headSha);
      expect(git(repo, ['rev-parse', 'plan'])).toBe(again.headSha);
      expect(refsHolding(repo, handTip)).toContain(`refs/menxia/replaced/plan/${handTip}`);
      // 说得出在哪儿，给的查看命令照着跑看得到那个提交
      expect(again.replacedNote).toContain('refs/menxia/replaced/plan/');
      const cmd = /查看：(.*)$/m.exec(again.replacedNote ?? '')?.[1];
      expect(cmd, `没有查看命令：${again.replacedNote}`).toBeTruthy();
      expect(execFileSync('sh', ['-c', cmd!], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toContain(handTip);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('旧的本地分支已经整个在远端主干里 —— 照常换，不用多说那句话', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    writeFileSync(join(src, 'plan-2.md'), '下一篇\n');
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      const first = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v1' }, noLint, opts);
      // 那一折原样并进了主干，分支随后删掉
      git(origin, ['update-ref', 'refs/heads/main', first.headSha]);
      git(origin, ['branch', '-D', 'plan']);

      const again = await stageFolder({ docs: [join(src, 'plan-2.md')], branch: 'plan', message: 'v2' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(again.headSha);
      expect(again.replacedNote).toBeUndefined();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('换了之后这次体例没过 —— 旧提交仍挂在引用上，本地分支放回原样，改好原样再来能成', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      const handTip = await pushedThenHandCommit(repo, origin, scratch, src, opts);

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, async () => { throw new Error('体例不合格'); }, opts)
        .catch((x: unknown) => x);
      expect(String((e as Error).message)).toContain('体例不合格');
      expect(refsHolding(repo, handTip)).toContain(`refs/menxia/replaced/plan/${handTip}`);
      expect(git(repo, ['rev-parse', 'plan'])).toBe(handTip);
      expect(git(repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');
      expect(() => git(origin, ['rev-parse', '--verify', 'plan'])).toThrow();

      const out = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(out.headSha);
      expect(refsHolding(repo, handTip)).toContain(`refs/menxia/replaced/plan/${handTip}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('换了之后 push 没成功 —— 本地分支放回原样，提示与实际一致，通了原样重试能成', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      const handTip = await pushedThenHandCommit(repo, origin, scratch, src, opts);
      git(repo, ['remote', 'set-url', '--push', 'origin', join(scratch, 'unreachable.git')]);

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts)
        .catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('git push 失败');
      expect(msg).not.toContain('什么都没留下');
      expect(msg).toContain('原样重试');
      expect(git(repo, ['rev-parse', 'plan'])).toBe(handTip);

      git(repo, ['remote', 'set-url', '--push', 'origin', origin]);
      const out = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(out.headSha);
      expect(refsHolding(repo, handTip)).toContain(`refs/menxia/replaced/plan/${handTip}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('换分支那一步本身没成 —— 原来的本地分支原样留着，毛病去掉后原样再来能成', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      const handTip = await pushedThenHandCommit(repo, origin, scratch, src, opts);
      // 让开 worktree 那一步报失败：仓里一个返回非零的 post-checkout 钩子
      const hook = join(git(repo, ['rev-parse', '--absolute-git-dir']), 'hooks', 'post-checkout');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts)
        .catch((x: unknown) => x);
      expect(String((e as Error).message)).toContain('git worktree add 失败');
      expect(git(repo, ['rev-parse', 'plan'])).toBe(handTip);
      expect(git(repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');

      rmSync(hook);
      const out = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'plan'])).toBe(out.headSha);
      expect(refsHolding(repo, handTip)).toContain(`refs/menxia/replaced/plan/${handTip}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('没推上去、而分支在这期间被别处改过 —— 不把它指回去，别处写进来的提交还在，照实报', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      const handTip = await pushedThenHandCommit(repo, origin, scratch, src, opts);

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      // 这次呈到一半（提交之后、推之前），别处把这条分支指到了另一个提交
      let moved = '';
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, async () => {
        moved = git(repo, ['commit-tree', `${handTip}^{tree}`, '-p', handTip, '-m', '别处写进来的一笔']);
        git(repo, ['update-ref', 'refs/heads/plan', moved]);
        throw new Error('体例不合格');
      }, opts).catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(moved).not.toBe('');
      expect(git(repo, ['rev-parse', 'plan'])).toBe(moved);
      expect(msg).toContain('分支 plan');
      expect(msg).not.toContain('放回了');
      expect(msg).toContain('refs/menxia/replaced/plan/');
      expect(refsHolding(repo, handTip)).toContain(`refs/menxia/replaced/plan/${handTip}`);
      expect(git(repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');
      expect(() => git(origin, ['rev-parse', '--verify', 'plan'])).toThrow();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('旧版本另存不下来 —— 不换，本地分支原样，照实报', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    try {
      const handTip = await pushedThenHandCommit(repo, origin, scratch, src, opts);
      // 另存要用的位置被一个同名引用占着，写不进去
      git(repo, ['update-ref', 'refs/menxia/replaced/plan', handTip]);

      writeFileSync(join(src, 'plan.md'), 'v2\n');
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'plan', message: 'v2' }, noLint, opts)
        .catch((x: unknown) => x);
      const msg = String((e as Error).message);
      expect(msg).toContain('分支 plan');
      expect(msg).toContain('本地分支没有动');
      expect(git(repo, ['rev-parse', 'plan'])).toBe(handTip);
      expect(() => git(origin, ['rev-parse', '--verify', 'plan'])).toThrow();
      expect(git(repo, ['worktree', 'list'])).not.toContain('zhupi-wt-');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 提示里的命令是给人原样粘去跑的：分支名同路径一样，带 shell 另作解释的字符时要加引号。
  it('打印出来的命令照着粘贴就能用：分支名带 & —— 停在中途、临时 worktree 还占着', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    const opts = { reviewPath: repo, lockPath: join(src, 'l.lock') };
    const left = mkdtempSync(join(tmpdir(), 'zhupi-wt-'));
    scratches.push(left);
    git(repo, ['worktree', 'add', left, '-b', 'q&a', 'origin/main']);
    try {
      const e = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'q&a', message: 'v1' }, noLint, opts)
        .catch((x: unknown) => x);
      const cmd = /清掉再来：(.*)$/m.exec(String((e as Error).message))?.[1];
      expect(cmd, `提示里没有清理命令：${String((e as Error).message)}`).toBeTruthy();
      execFileSync('sh', ['-c', cmd!], { cwd: src, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(heads(repo)).not.toContain('q&a');

      const out = await stageFolder({ docs: [join(src, 'plan.md')], branch: 'q&a', message: 'v1' }, noLint, opts);
      expect(git(origin, ['rev-parse', '--verify', 'q&a'])).toBe(out.headSha);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('打印出来的命令照着粘贴就能用：分支名带 & —— 不是这个工具推上去过的本地分支', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plan.md'), 'v1\n');
    git(repo, ['branch', 'q&a', 'origin/main']);
    try {
      const e = await stageFolder(
        { docs: [join(src, 'plan.md')], branch: 'q&a', message: 'v1' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      ).catch((x: unknown) => x);
      const cmd = /清掉再来：(.*)$/m.exec(String((e as Error).message))?.[1];
      expect(cmd, `提示里没有清理命令：${String((e as Error).message)}`).toBeTruthy();
      execFileSync('sh', ['-c', cmd!], { cwd: src, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(heads(repo)).not.toContain('q&a');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('两条只能靠接缝证的防御（变异战役里原样存活过）', () => {
  // 时序：B 判陈旧 → B 被调度走 → A 抢锁成功并进临界区 → B 才动手 rename，
  // 挪走的是 A 刚建的**有效**锁。不核对的话 B 顺手就把它删了，两个人同时在里面。
  it('抢锁前有人拿到了有效锁 —— 挪错了要原样还回去，不是删掉', async () => {
    const path = lockPath();
    const stale = { pid: 999_997, at: Date.now() - STALE_MS - 1_000 };
    writeFileSync(path, JSON.stringify(stale));
    const other = { pid: 424_243, at: Date.now() };
    let swapped = false;
    // 只等一小会儿就放弃 —— 我们要的是「它没删掉别人的锁」，不是「它拿到了锁」。
    await expect(acquireLock({
      lockPath: path,
      timeoutMs: 700,
      isAlive: (pid) => pid !== 999_997,
      onBeforeSteal: () => {
        // 判完陈旧、动手之前，别人拿到了有效锁
        if (!swapped) { swapped = true; writeFileSync(path, JSON.stringify(other)); }
      },
    })).rejects.toThrow(/另一个会话/);
    expect(swapped).toBe(true);
    // 关键：别人的有效锁必须还在
    expect(existsSync(path), '别人的有效锁被抢锁流程删了').toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(other);
  }, 20_000);

  // 真机上 `commit.gpgsign=true` 会等 pinentry，仓里的钩子也可能等输入。
  // 没有超时 = server 永远挂着**而且锁还在手上**，别的会话跟着一起死。
  it('git 卡住（pre-commit 钩子不返回）—— 超时失败，不是永远挂着', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'hang.md'), 'x\n');
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nsleep 60\n');
    execFileSync('chmod', ['+x', hook]);
    const prev = process.env.ZHUPI_GIT_TIMEOUT_MS;
    process.env.ZHUPI_GIT_TIMEOUT_MS = '1500';
    const t0 = Date.now();
    try {
      await expect(stageFolder(
        { docs: [join(src, 'hang.md')], branch: 'hangs', message: 'm' },
        async () => {},
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      )).rejects.toThrow(/commit/);
      expect(Date.now() - t0).toBeLessThan(20_000);
    } finally {
      if (prev === undefined) delete process.env.ZHUPI_GIT_TIMEOUT_MS;
      else process.env.ZHUPI_GIT_TIMEOUT_MS = prev;
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
});

// ── 单语读物登记（2026-07-31 补）──
//
// `docs/.monolingual` 是 D9 给「不需要译本的读物」留的豁免，但它从加上起**一次都没能用上**：
// 那是个仓内文件，而 open_folder 只会把 docs 拷成 `docs/<basename>`，
// 没有任何路径能创建或追加它。后果不是理论上的 —— #31（22 章官制史）长期在巡检里
// 报 22 条假硬伤，而**一个开始报假红的检查，人就学会忽略它**。
describe('单语读物登记（docs/.monolingual）', () => {
  const noLint = async (): Promise<void> => {};

  it('第一次登记 —— 建出文件，内容是本折的文档路径', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'reading.md'), '# 只有中文的读物\n');
    try {
      const out = await stageFolder(
        { docs: [join(src, 'reading.md')], branch: 'mono-1', message: 'm', monolingual: true },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      expect(out.copied).toContain('docs/.monolingual');
      expect(git(origin, ['show', 'mono-1:docs/.monolingual'])).toBe('docs/reading.md');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 这一条是命脉：main 上已有的条目（前几折登记过的）一条都不能丢 ——
  // 丢了那几折下次就又被规则 1 判死，而且没人会立刻发现。
  it('已有条目**追加不覆盖**，且不重复', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    // main 上先有一份登记（模拟前几折留下的）
    writeFileSync(join(repo, 'docs', '.monolingual'), 'docs/older.md\ndocs/reading.md\n');
    git(repo, ['add', '-A']); git(repo, ['commit', '-q', '-m', 'seed registry']); git(repo, ['push', '-q', 'origin', 'main']);
    writeFileSync(join(src, 'reading.md'), '# 又一篇\n');
    writeFileSync(join(src, 'fresh.md'), '# 新的\n');
    try {
      await stageFolder(
        { docs: [join(src, 'reading.md'), join(src, 'fresh.md')], branch: 'mono-2', message: 'm', monolingual: true },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      const got = git(origin, ['show', 'mono-2:docs/.monolingual']).split('\n');
      expect(got).toEqual(['docs/older.md', 'docs/reading.md', 'docs/fresh.md']);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('不给这个开关就一个字都不写', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plain.md'), 'x\n');
    try {
      const out = await stageFolder(
        { docs: [join(src, 'plain.md')], branch: 'mono-3', message: 'm' },
        noLint, { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      expect(out.copied).not.toContain('docs/.monolingual');
      expect(() => git(origin, ['show', 'mono-3:docs/.monolingual'])).toThrow();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 登记的路径必须与 lint 的匹配方式一致：`lint.ts:190` 比的是**整行仓内路径**
  // （`snap.monolingual.includes(en)`），不是 slug。写错形式 = 豁免静默失效。
  it('写进去的是整行仓内路径，规则 1 真的认', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'zh-only.md'), '# 中文读物\n');
    try {
      await stageFolder(
        { docs: [join(src, 'zh-only.md')], branch: 'mono-4', message: 'm', monolingual: true },
        noLint, { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      const reg = git(origin, ['show', 'mono-4:docs/.monolingual']);
      expect(reg).toBe('docs/zh-only.md');
      // lint 侧真跑一遍：登记了就不该再报规则 1
      const { collect } = await import('../src/snapshot.js');
      const { lint } = await import('../src/lint.js');
      const findings = lint(collect({ worktree: repo, ref: 'origin/mono-4', base: 'origin/main', skipFetch: false }));
      expect(findings.filter((f) => f.rule === 1)).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('事实档（史馆 / knowledge layer）', () => {
  const noLint = async (): Promise<void> => {};

  describe('factsTarget：项目名从路径读，不猜', () => {
    it('保留 /knowledge/ 之后的整段', () => {
      expect(factsTarget('/Users/c/op/outputs/menxia-knowledge-layer/knowledge/glacier-np-2026/FACTS.md'))
        .toBe('knowledge/glacier-np-2026/FACTS.md');
      expect(factsTarget('/tmp/knowledge/glacier-np-2026/refs/nps-shuttle.md'))
        .toBe('knowledge/glacier-np-2026/refs/nps-shuttle.md');
    });

    it('取最后一个 /knowledge/ —— 路径里套了两层也不会截错', () => {
      expect(factsTarget('/home/knowledge/tmp/knowledge/proj-a/FACTS.md'))
        .toBe('knowledge/proj-a/FACTS.md');
    });

    // 这条是与 assetTarget 的**刻意分歧**：图拍平顶多断一张图，
    // 事实档拍平是把两个项目的 FACTS.md 撞成一个，而 id 是全局引用锚。
    it('路径里没有 /knowledge/ —— 报错，不用 basename 兜底', () => {
      try {
        factsTarget('/tmp/somewhere/FACTS.md');
        expect.unreachable('应该抛错');
      } catch (e) {
        expect(isFailure(e)).toBe(true);
        expect(String(e)).toContain('/knowledge/');
      }
    });

    it('knowledge/FACTS.md 缺项目名 —— 也报错', () => {
      try {
        factsTarget('/tmp/knowledge/FACTS.md');
        expect.unreachable('应该抛错');
      } catch (e) {
        expect(isFailure(e)).toBe(true);
        expect(String(e)).toContain('项目名');
      }
    });
  });

  // 只用来判「有没有丢」，所以宽进：认不出的跳过，不当体例硬伤
  // （史馆字段名 2026-08-06 #97 才改过一轮，判合法性会把在改的体例变成红灯）。
  describe('factIds：从正文抠 fact id', () => {
    it('认表格第一列的行内 code', () => {
      expect([...factIds('| `olympic-011` | x | — |\n| `glacier-003` | y |')])
        .toEqual(['olympic-011', 'glacier-003']);
    });

    it('失效行照样算——加了删除线和 ❌ 也不影响 id 还在', () => {
      expect(factIds('| `glacier-090` | ~~旧结论~~ | `deprecated` |').has('glacier-090')).toBe(true);
    });

    it('正文里引用 id 也算（同一个 id 出现多次只记一次）', () => {
      expect([...factIds('见 `olympic-005`，另见 `olympic-005` 与 `olympic-009`')])
        .toEqual(['olympic-005', 'olympic-009']);
    });

    it('不认没有数字尾巴的普通行内 code —— 否则满篇 `docs/foo.md` 都成了 id', () => {
      const ids = factIds('用 `npm run build`，路径 `knowledge/README.zh-CN.md`，变量 `foo-bar`');
      expect([...ids]).toEqual([]);
    });
  });

  // 这条测的是 `git add` 的 pathspec。写死 `docs` 时文件会被拷进 worktree、
  // 也会出现在 `copied` 里，但**永远进不了 commit** —— 调用方收到一个「成功」的折，
  // 里面没有事实档。只有从 origin 读才证得了，从本地 worktree 读会假通过。
  it('facts 真的进了远端的 commit（不是只拷进 worktree）', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'doc.md'), '# English\n');
    writeFileSync(join(src, 'doc.zh-CN.md'), '# 中文\n');
    mkdirSync(join(src, 'knowledge', 'glacier-np-2026', 'refs'), { recursive: true });
    writeFileSync(join(src, 'knowledge', 'glacier-np-2026', 'FACTS.md'), '| id | claim |\n|---|---|\n| `glacier-001` | 摆渡票 $1/人/天 |\n');
    writeFileSync(join(src, 'knowledge', 'glacier-np-2026', 'refs', 'nps-shuttle.md'), '抓取 2026-08-01\n');
    try {
      const out = await stageFolder(
        {
          docs: [join(src, 'doc.md'), join(src, 'doc.zh-CN.md')],
          facts: [
            join(src, 'knowledge', 'glacier-np-2026', 'FACTS.md'),
            join(src, 'knowledge', 'glacier-np-2026', 'refs', 'nps-shuttle.md'),
          ],
          branch: 'facts-folder',
          message: '带事实档的折',
        },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      expect(out.copied.sort()).toEqual([
        'docs/doc.md',
        'docs/doc.zh-CN.md',
        'knowledge/glacier-np-2026/FACTS.md',
        'knowledge/glacier-np-2026/refs/nps-shuttle.md',
      ]);

      // 从 origin 读 —— 证明真 commit 且真 push 了，子目录结构也保住了
      expect(git(origin, ['show', 'facts-folder:knowledge/glacier-np-2026/FACTS.md']))
        .toContain('glacier-001');
      expect(git(origin, ['show', 'facts-folder:knowledge/glacier-np-2026/refs/nps-shuttle.md']))
        .toContain('2026-08-01');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  // 对称的一半：pathspec 是按 copied 拼的，不给 facts 时不能把 `knowledge`
  // 塞进 `git add`（那个 pathspec 不匹配任何文件，git 会直接报错，
  // 于是每一个不带事实档的普通折都推不上去）。
  it('不给 facts 的普通折照常推得上去，且 knowledge/ 一个字都不写', async () => {
    const { repo, origin, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'plain.md'), '# English\n');
    writeFileSync(join(src, 'plain.zh-CN.md'), '# 中文\n');
    try {
      const out = await stageFolder(
        { docs: [join(src, 'plain.md'), join(src, 'plain.zh-CN.md')], branch: 'plain-folder', message: '普通折' },
        noLint,
        { reviewPath: repo, lockPath: join(src, 'l.lock') },
      );
      expect(out.copied.sort()).toEqual(['docs/plain.md', 'docs/plain.zh-CN.md']);
      expect(git(origin, ['ls-tree', '-r', '--name-only', 'plain-folder'])).not.toContain('knowledge/');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);

  it('两份事实档撞同一个仓内路径 —— 先拦下来，不静默覆盖', async () => {
    const { repo, scratch } = fakeReviewRepo();
    const src = mkScratch();
    writeFileSync(join(src, 'doc.md'), '# English\n');
    writeFileSync(join(src, 'doc.zh-CN.md'), '# 中文\n');
    mkdirSync(join(src, 'a', 'knowledge', 'proj-x'), { recursive: true });
    mkdirSync(join(src, 'b', 'knowledge', 'proj-x'), { recursive: true });
    writeFileSync(join(src, 'a', 'knowledge', 'proj-x', 'FACTS.md'), 'A\n');
    writeFileSync(join(src, 'b', 'knowledge', 'proj-x', 'FACTS.md'), 'B\n');
    try {
      await expect(
        stageFolder(
          {
            docs: [join(src, 'doc.md'), join(src, 'doc.zh-CN.md')],
            facts: [join(src, 'a', 'knowledge', 'proj-x', 'FACTS.md'), join(src, 'b', 'knowledge', 'proj-x', 'FACTS.md')],
            branch: 'dup-facts',
            message: '撞路径',
          },
          noLint,
          { reviewPath: repo, lockPath: join(src, 'l.lock') },
        ),
      ).rejects.toThrow(/撞路径/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
