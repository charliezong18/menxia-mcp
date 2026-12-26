// **唯一碰敕草仓的模块**（SPEC §4.2）。它拿锁、开临时 worktree、拷文档、commit、push，
// 用完即收。agent 全程不碰 `~/Developer/review` —— 互踩才真的堵死（CLAUDE.md 的
// 「并行别互踩」记着 2026-07-27 的事故：多个 session 同时动那个仓，切走了对方的分支、
// 把暂存文件卷进了别人的 commit）。
//
// 这也是 `guard.ts` 里 fs 写 + git 写两张白名单**唯一**的共同成员。
//
// ── 锁为什么不是 flock ──
//
// SPEC §4.2 写的是 flock，任务书原本也照抄了 `O_EXLOCK | O_NONBLOCK`。**实测在这台机器上
// 行不通**：Node v25.2.1 的 `fs.constants` 里根本没有 `O_EXLOCK`（`O_*` 只有
// RDONLY/WRONLY/RDWR/CREAT/EXCL/NOCTTY/TRUNC/APPEND/DIRECTORY/NOFOLLOW/SYNC/DSYNC/
// SYMLINK/NONBLOCK）。照写的话 `O_CREAT | O_RDWR | undefined | O_NONBLOCK` 里的
// `undefined` 在按位或里当 0 —— **锁标志静默消失，得到一把永远锁不上的锁**，
// 而且全部测试照绿。macOS 也没有 `flock(1)` 可以 shell 出去。
//
// 改成：`O_EXCL` 原子创建锁文件 + 里面记 pid/时间 + 三条判活。
// 崩溃后不死锁靠的是判活，不是靠内核放锁 —— 这一条必须有测试真 kill 一个进程来证。
//
// 残留竞态（写下来，不假装没有）：有两个微秒级子窗，都靠同一条兜底收口 ——
//   ① 抢锁侧：A 读到陈旧锁 → C 抢先拿到新锁 → A 把 C 的新锁挪走。A 与 C 都会在拿锁后
//     **回读确认锁里是自己的 pid**，被挪走的一方会重新排队。
//   ② 释放侧：A 持锁过龄被 B 判陈旧、抢走并建了新锁；A 的 release 在「回读确认锁是自己的」
//     与「rmSync 删掉它」之间被调度走，醒来时把 **B 的新锁**删掉。前提是 A 已经过龄
//     （没过龄 B 根本不会来抢），所以把陈旧阈值抬到远超合法持锁（见 `staleMs()`）本身
//     就把这个窗口压到近乎不可达；剩下的残留与 ① 同口径接受。
// 两者最坏结果都一样：两个 git 操作撞上，git 自己的 index/ref 锁会明着报错，不是静默串仓。

import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { reviewPath } from './config.js';
import { fail, isFailure } from './errors.js';
import { tryGit as readGit } from './snapshot.js';

/**
 * 锁文件放**仓外**（SPEC §4.2）—— 放仓里会被 `git clean` 和 worktree 操作牵连。
 * `ZHUPI_LOCK_PATH` 是测试接缝：集成测试要并发跑，不能去抢真机上的那把锁。
 * 每次读 env 而不是模块加载时算一次，否则测试改了 env 也不生效。
 */
export const lockPathDefault = (): string =>
  process.env.ZHUPI_LOCK_PATH ?? `${process.env.HOME ?? tmpdir()}/.zhupi-mcp/review.lock`;
/**
 * 每次 git 子调用的超时预算（毫秒）。env 可覆盖是测试接缝（真正用它的地方见 `git()`）。
 * 单拎成函数是因为**陈旧阈值 `staleMs()` 要从它推导** —— 两个数各写各的迟早漂移。
 */
export const gitTimeoutMs = (): number => Number(process.env.ZHUPI_GIT_TIMEOUT_MS) || 180_000;

/**
 * 超过这个岁数的锁才当陈旧、可抢。**这是从 git 超时预算推出来的下界，不是拍脑袋的五分钟。**
 *
 * 上一版写死 `5 * 60_000`，注释还说「临界区是秒级的」—— 那句话错了：`stageFolder`
 * 全程持锁跨 fetch → commit → push，每个 git 子调用各自可阻塞到 `gitTimeoutMs()`
 * （默认 180s，慢网络的 push 真能吃满）。一次合法持锁里最坏 ≈ 3× 单次超时 ≈ 540s，
 * **已经越过旧的 300s**。后果正是这把锁存在的意义所反的：一个正在慢 push 的活会话
 * 被判陈旧、锁被别人抢走 —— 两个 git 操作同时进临界区，恰好在最需要锁的时候。
 *
 * 所以阈值 = 3×（单次 git 超时）+ 60s 余量，且不低于 600s 硬底
 * （3× 是因为一次持锁里真能吃满超时的 git 调用就 fetch / commit / push 这三步；
 * 硬底防的是有人把 `ZHUPI_GIT_TIMEOUT_MS` 调得极小，短超时不该让锁变得好抢）。
 * **必须在判定时现算**（line 135 调 `staleMs()`，不是模块常量）：超时预算一旦调大，
 * 陈旧阈值要跟着涨，否则调大超时就把这个洞又开回来了。
 */
export const staleMs = (): number => Math.max(600_000, gitTimeoutMs() * 3 + 60_000);

/**
 * @deprecated 判定一律用 `staleMs()`（现算）。这个常量保留只为测试造「够老的锁」时有个
 * 稳定的岁数基准；默认超时预算下它 === `staleMs()`。别在判活逻辑里用它。
 */
export const STALE_MS = staleMs();
const POLL_MS = 120;
export const DEFAULT_TIMEOUT_MS = 60_000;

interface LockInfo { pid: number; at: number }

export interface LockOpts {
  lockPath?: string;
  timeoutMs?: number;
  /** 测试用：让 kill(pid,0) 可替换。 */
  isAlive?: (pid: number) => boolean;
  /**
   * 测试接缝：在「建好锁」与「回读确认」之间插一手。
   *
   * 为它开一个口子是因为**没有它那句回读就是零覆盖的** —— 变异战役里
   * 「拿到后不回读确认」原样存活。而回读防的是文件头写的那个残留竞态
   * （A 读到陈旧锁 → C 抢先拿锁 → A 把 C 的新锁挪走），微秒级窗口靠并发跑是撞不出来的。
   * 一句没有测试的防御等于一句注释。
   */
  onCreated?: () => void;
  /**
   * 测试接缝：判定「这把锁陈旧、我要抢」之后、真去 rename 之前插一手。
   *
   * 与 onCreated 同一个理由 —— 变异战役里「抢锁不核对挪到手的是哪一个」原样存活。
   * 那条防御要的时序是「判陈旧 → 被调度走 → 别人拿到了有效锁 → 我才动手抢」，
   * 靠并发跑撞不出来。
   */
  onBeforeSteal?: () => void;
  /**
   * 测试接缝：release 里「回读确认锁是自己的」与「rmSync 删掉它」之间插一手。
   *
   * 开这个口子是为了让文件头描述的**释放侧残留子窗**能被一条测试钉住 —— 那个窗口
   * 微秒级，靠并发跑撞不出来。时序：我持锁过龄 → 回读时锁还是我的 → 被调度走 →
   * B 判我陈旧、抢走、建了自己的新锁 → 我醒来 rmSync **删掉 B 的新锁**。
   * 与文件头的接受口径一致（残留子窗，git 自己的 ref 锁会明着报错兜底），
   * 这条测试记录的是**当前行为**，不是断言它被消除了。
   */
  onBeforeRelease?: () => void;
}

const liveByKill = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程在，只是我们没权限发信号 —— 当成活的。
    // 判成死的会去抢一把有效的锁，方向比误等严重得多。
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

function readLock(p: string): LockInfo | null {
  try {
    const j = JSON.parse(readFileSync(p, 'utf8')) as Partial<LockInfo>;
    return typeof j.pid === 'number' && typeof j.at === 'number' ? { pid: j.pid, at: j.at } : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/**
 * 拿锁。拿到返回一个 release 函数，拿不到抛 `locked`。
 *
 * 三条判活，任一成立就当陈旧可抢：内容读不出来（写了一半就崩）、pid 已死、超过 `staleMs()`。
 */
export async function acquireLock(opts: LockOpts = {}): Promise<() => void> {
  const path = opts.lockPath ?? lockPathDefault();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const alive = opts.isAlive ?? liveByKill;
  const dir = path.slice(0, path.lastIndexOf('/'));
  if (dir) mkdirSync(dir, { recursive: true });

  const started = Date.now();
  let lastHolder: number | undefined;

  for (;;) {
    try {
      // 'wx' = O_CREAT | O_EXCL | O_WRONLY，原子。
      const fd = openSync(path, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() } satisfies LockInfo));
      closeSync(fd);
      opts.onCreated?.();
      // **回读确认是自己的。** 这一句关掉上面注释里那个残留竞态的另一半：
      // 如果有人在这两步之间把我的锁挪走了，我要重新排队，而不是揣着一把不存在的锁往下走。
      if (readLock(path)?.pid === process.pid) {
        // **释放前先确认锁还是自己的。**（第二轮评审 2026-07-30）
        // 上一版是无脑 `rmSync`。真实场景：我持锁超过 STALE_MS（比如一次特别慢的 push），
        // B 判我陈旧、抢走了锁并进了临界区；我这时候收工，一句 rmSync **把 B 的有效锁删掉** ——
        // 于是 C 进来，和 B 同时在临界区里。锁越是「快到期」越容易出这事，
        // 而慢 push 恰恰是最需要锁的时候。
        return () => {
          try {
            // 回读与删除之间是个 check-then-act 残留子窗（见文件头）：过龄被 B 抢走后，
            // 若 B 恰在这两步之间完成抢锁并建了新锁，下面这句会把 **B 的新锁**删掉。
            // 窗口微秒级，且只在「本会话已经过龄到被判陈旧」时才成立；兜底同抢锁侧 ——
            // 真串了仓，git 自己的 index/ref 锁会明着报错，不是静默。onBeforeRelease 把
            // 这个窗口暴露给测试钉住当前行为。
            const mine = readLock(path)?.pid === process.pid;
            opts.onBeforeRelease?.();
            if (mine) rmSync(path, { force: true });
          } catch { /* 已经没了就算了 */ }
        };
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const held = readLock(path);
      lastHolder = held?.pid;
      const stale = held === null || !alive(held.pid) || Date.now() - held.at > staleMs();
      if (stale) {
        // 挪走再删，不直接 unlink：rename 的源只有一个，两个进程同时抢时只有一个能成，
        // 另一个拿到 ENOENT 会回去继续排队。直接 unlink 的话两个都「成功」。
        //
        // **挪走之后要核对挪到手的确实是刚才判陈旧的那一个。**（第二轮评审 2026-07-30）
        // 上一版少了这一步，于是这条时序能让两个进程同时进临界区：
        //   B 判定陈旧 → B 被调度走 → A 判定陈旧、抢锁、建新锁、回读确认，进临界区
        //   → B 醒来执行 renameSync，**挪走的是 A 刚建的有效锁**（rename 成功）→ B 也进去了
        // 现在挪错了就原样挪回去，继续排队。挪回去与失主的回读之间还有个亚微秒窗口，
        // 但那时失主的回读会失败、它自己回去重排 —— 方向是安全的（多等一轮，不是同时进）。
        const aside = `${path}.stale-${process.pid}`;
        opts.onBeforeSteal?.();
        try {
          renameSync(path, aside);
          const got = readLock(aside);
          const sameOne = (got === null && held === null) || (got !== null && held !== null && got.pid === held.pid && got.at === held.at);
          if (sameOne) rmSync(aside, { force: true });
          else renameSync(aside, path); // 抢错了 —— 那是别人刚建的有效锁，还回去
        } catch { /* 被别人抢先了，下一轮重来 */ }
        continue;
      }
    }
    if (Date.now() - started >= timeoutMs) {
      return fail({ kind: 'locked', waitedMs: Date.now() - started, ...(lastHolder ? { heldBy: lastHolder } : {}) });
    }
    await sleep(POLL_MS);
  }
}

export async function withReviewLock<T>(fn: () => Promise<T>, opts: LockOpts = {}): Promise<T> {
  const release = await acquireLock(opts);
  try {
    return await fn();
  } finally {
    release();
  }
}

// ── git ──

/**
 * `-c core.quotePath=false` 与 snapshot.ts 同一个理由：git 默认把非 ASCII 路径
 * 转义成八进制加引号，中文名文档（#31 那折 22 篇）会全线错位。
 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // **必须有超时。**（第二轮评审 2026-07-30）测试用的是 /tmp 里现造的干净仓，
    // 它照不出真机上的两件事：全局 `commit.gpgsign=true` 会让 git 等 pinentry 弹窗，
    // 仓里的 pre-commit / pre-push 钩子也可能等输入。没有超时的话 server 就**永远挂在那儿**，
    // 而且锁还在手上 —— 别的会话跟着一起卡死。三分钟给慢网络的 push 留足了余量。
    // env 可覆盖是测试接缝（同 snapshot.ts 的 ZHUPI_GIT_MAXBUFFER）：
    // 不开这个口子，「有超时」这句话就只能靠等三分钟去证，也就是不会有人证。
    timeout: Number(process.env.ZHUPI_GIT_TIMEOUT_MS) || 180_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

const refExists = (repo: string, ref: string): boolean =>
  tryGit(repo, ['rev-parse', '--verify', '--quiet', ref]) !== null;

/** 临时 worktree 的目录名前缀。认「这是呈折自己留下的」也靠它。 */
const WT_PREFIX = 'zhupi-wt-';

/** 哪个工作树正检出着这条分支（路径是 git 自己报的）；没有就是 null。 */
function holderOf(repo: string, branch: string): string | null {
  let cur: string | null = null;
  for (const l of (tryGit(repo, ['worktree', 'list', '--porcelain']) ?? '').split('\n')) {
    if (l.startsWith('worktree ')) cur = l.slice('worktree '.length);
    else if (l === `branch refs/heads/${branch}`) return cur;
  }
  return null;
}

/**
 * 这条本地分支是不是**这个工具推上去过的**。凭据是 git 自己记的上游：呈折用 `push -u origin <分支>`，
 * 推成功了 git 才把上游记成 origin 上的同名分支；刚从基线切出来、还没推的分支，上游记的是基线。
 * 认的只是这条上游记录：手工 `git checkout` 一条远端分支、手工 `push -u` 也会记成一样的，
 * 所以分支上可能有这个工具没推过的提交 —— 换掉它之前旧提交一律先另存（`keepOldTip()`）。
 */
const pushedBefore = (repo: string, branch: string): boolean =>
  tryGit(repo, ['config', '--get', `branch.${branch}.remote`]) === 'origin' &&
  tryGit(repo, ['config', '--get', `branch.${branch}.merge`]) === `refs/heads/${branch}`;

/** 提示里的命令是让人原样粘去跑的：路径、分支名里有空格、& 之类的字符就加单引号。 */
const sh = (p: string): string => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/** 换掉旧的本地分支之前，它指着的提交另存在这个前缀下：`<前缀><分支>/<提交>`。只存不删。 */
const REPLACED_PREFIX = 'refs/menxia/replaced/';

/**
 * 把旧的本地分支此刻指着的提交另存到一个专门的引用下，返回那个提交；读不到、存不下返回 null。
 *
 * 为什么要存：那条分支上可能有别处都没有的提交 —— 呈完之后手上又提交过没推；或者上游记录
 * 是别的途径记下的（手工 `git checkout` 远端分支、手工 `push -u`），分支上的东西这个工具并不知道。
 * 换掉之后旧提交就只挂在这个引用上了，所以必须先存成、再换。
 */
function keepOldTip(repo: string, branch: string): string | null {
  const sha = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  if (sha === null || sha === '') return null;
  return tryGit(repo, ['update-ref', `${REPLACED_PREFIX}${branch}/${sha}`, sha]) === null ? null : sha;
}

/**
 * 没换成（或换了之后没推上去）：分支名指回旧提交，上游记录也写回原样 —— 下次照旧认得它是呈过的那条。
 * 上游记录里被 `-B` 改掉的只有 merge 那一项（改成了基线那条分支；remote 仍是 origin），写回它就够了。
 *
 * 指回去只在分支名还指着**这次自己指过去的那个提交**（`setTip`）时才做（带旧值的 `update-ref`，
 * 对不上 git 就不动）：这期间别处把它指到了别的提交的话，那是别人的东西，不盖掉。
 * 返回分支名现在是不是指着旧提交。
 */
function putBack(repo: string, branch: string, sha: string, setTip: string | null): boolean {
  if (setTip !== null) tryGit(repo, ['update-ref', `refs/heads/${branch}`, sha, setTip]);
  tryGit(repo, ['config', `branch.${branch}.merge`, `refs/heads/${branch}`]);
  return tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) === sha;
}

export interface StageRequest {
  /** 本机绝对路径，双语一对都要给。 */
  docs: string[];
  /** 本机绝对路径，正文引用的图。 */
  assets?: string[];
  /** 本机绝对路径，落 `knowledge/<proj>/` 的事实档。路径里必须含 `/knowledge/`。 */
  facts?: string[];
  /** 分支名。 */
  branch: string;
  message: string;
  /**
   * 这一折是**单语读物**，免双语对（D9）。
   *
   * 为什么要有这个开关：豁免机制 `docs/.monolingual` 从 2026-07-30 加上起
   * **一次都没能用上** —— 那是个仓内文件，而 `open_folder` 只会把 `docs` 里的东西
   * 拷成 `docs/<basename>`，没有任何路径能创建或追加它。第三轮跨系统评审把这个
   * 记成「登记表文件够不着」，当时归成理论问题；实际后果是 #31（22 章官制史）
   * 长期在巡检里报 22 条假硬伤，而**一个开始报假红的检查，人就学会忽略它**。
   *
   * 落在**折自己的分支**上，随折 merge 进 main —— 之后从 main 切的折自动继承。
   * 这与 `.payload` 同一个模型。
   */
  monolingual?: boolean;
}

export interface Staged {
  /** 临时 worktree 的绝对路径。lint 对着它跑。 */
  worktree: string;
  branch: string;
  /** 仓内相对路径，如 `docs/foo.md` / `docs/assets/p.png`。 */
  copied: string[];
  /**
   * lint 要对着哪个 ref 跑。缺省 = `HEAD`（新开的临时 worktree）。
   * 续推（`resumed`）时没有临时 worktree，lint 对着 `origin/<branch>` 跑。
   */
  ref?: string;
}

export interface StageResult extends Staged {
  headSha: string;
  fetchFailed: boolean;
  /**
   * **续上了上一次推到一半的呈折**（HARDENING F4）：远端分支已经在，且内容与这次要推的
   * 逐字节相同 —— 什么都没再推，直接交给调用方去建折 / 认领已有的折。
   */
  resumed: boolean;
  /**
   * 这次把以前呈过的旧本地分支换掉了，而旧分支上的提交不在远端主干里：一句给人看的话，
   * 说旧版本另存在哪儿、怎么看。没换、或者旧提交本来就在主干里，就没有这个字段。
   */
  replacedNote?: string;
}

export interface StageOpts extends LockOpts {
  reviewPath?: string;
  base?: string;
}

/** 落一个文件到 worktree 里的相对路径。**已存在就报错，不静默覆盖。** */
function place(src: string, wt: string, rel: string, copied: string[]): void {
  if (!existsSync(src)) {
    return fail({ kind: 'worktree', what: `读不到文件：${src}`, hint: 'docs / assets / facts 都要给本机绝对路径。' });
  }
  const dst = join(wt, rel);
  if (existsSync(dst)) {
    return fail({
      kind: 'worktree',
      what: `${rel} 已经在 main 上了`,
      hint: '同名会静默盖掉别人的稿子。改个文件名，或者这本来就该是同一折的新版本 —— 那就往那折的分支上推，别开新折。',
    });
  }
  mkdirSync(dirOf(dst), { recursive: true });
  copyFileSync(src, dst);
  copied.push(rel);
}

const dirOf = (p: string): string => p.slice(0, p.lastIndexOf('/'));

/**
 * 从事实档正文里抠出 fact id。体例是表格第一列写成行内 code：`` `olympic-011` ``。
 *
 * 宽进：认不出的行跳过。这里**只用来判「有没有丢」**，不用来判合法性——
 * 判合法性会把「体例还没长出来的写法」变成硬伤，而史馆的体例本来就还在改
 * （2026-08-06 #97 刚改过一轮字段名）。
 */
export function factIds(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/`([a-z][a-z0-9-]*-\d+)`/g)) if (m[1]) out.add(m[1]);
  return out;
}

/**
 * 事实档落盘。**与 docs / assets 不同：同名允许更新，但不许把已有的 id 弄丢。**
 *
 * 为什么要单开一条路（2026-08-18 实撞）：`place()` 的「已存在就报错」对 `docs/` 是对的
 * ——两折撞同一篇文档是真事故。但史馆按体例**注定**要跨折累积：
 * `knowledge/README.zh-CN.md` 写死「一行一 claim、已失效的不删、改 ❌已失效 另起一行写
 * 取代关系」。也就是说 `FACTS.md` 第一次随某折进 main 之后，**后面每一折都改不动它了**，
 * 而报错给的两个出口都不通：改文件名会把同一项目的 FACTS 割成两份（`id` 这个全局引用锚
 * 就废了，正是 README 点名要避免的）；「往那折的分支上推」在原折已画可时不成立。
 * 实撞那次（olympic v2 / #148）8 条新查的事实因此进不了史馆，只能把出处散写进正文。
 *
 * 那为什么不干脆放行覆盖：整份覆盖会**静默**抹掉历史 claim——少写几行就没了，
 * 而「这个数曾经是什么、为什么变了」正是史馆要记的东西。所以判据是**只进不出**：
 * 旧文件里出现过的 id，新文件里必须还在。改 claim 内容、标 `❌已失效`、重排表格
 * 全部放行（那些都不动 id）；唯独整段删掉会被拦。
 */
function placeFacts(src: string, wt: string, rel: string, copied: string[]): void {
  if (!existsSync(src)) {
    return fail({ kind: 'worktree', what: `读不到文件：${src}`, hint: 'docs / assets / facts 都要给本机绝对路径。' });
  }
  const dst = join(wt, rel);
  if (existsSync(dst)) {
    const had = factIds(readFileSync(dst, 'utf8'));
    const want = factIds(readFileSync(src, 'utf8'));
    const lost = [...had].filter((id) => !want.has(id));
    if (lost.length > 0) {
      return fail({
        kind: 'worktree',
        what: `${rel} 更新后丢了 ${lost.length} 条已有的 fact id：${lost.slice(0, 8).join(', ')}${lost.length > 8 ? ' …' : ''}`,
        hint: '史馆只进不出——已失效的 claim 改成 `❌已失效` 另起一行写取代关系，别整段删掉。' +
          '「这个数曾经是什么、为什么变了」本身就是要记的。先把 main 上那份读回来当底稿再改。',
      });
    }
  }
  mkdirSync(dirOf(dst), { recursive: true });
  copyFileSync(src, dst);
  copied.push(rel);
}

/**
 * 图落到仓里哪个路径。
 *
 * 上一版一律拍平成 `docs/assets/<basename>`。**那与敕草仓自己的布局对不上**
 * （第三轮跨系统评审 2026-07-30）：main 上真实存在的是
 * `docs/assets/shots/annotate.png` / `dark.png` / `setup.png`，
 * 而 `docs/zhupi-readme.md` 正文引用的是 `assets/shots/setup.png`。
 * menxia 按**文档自身所在目录**解析相对路径（`render.js:27`
 * `const baseDir = docPath.includes('/') ? docPath.slice(0, docPath.lastIndexOf('/') + 1) : ''`），
 * 所以那条引用解析出来就是 `docs/assets/shots/setup.png` —— 拍平之后它变成断图，
 * 而规则 4 会把账算在文档头上，让人去改正文。改完，同一篇在两折里说的话就不一样了。
 *
 * 规则：源路径里出现 `/assets/` 就保留它后面的整段，否则用 basename。
 * **是规则不是推断** —— 不去猜正文引用了什么（那是 BACKLOG B3，不在本阶段）。
 */
export function assetTarget(src: string): string {
  mustBeAbsolute('assets', src);
  const i = src.lastIndexOf('/assets/');
  const tail = i >= 0 ? src.slice(i + '/assets/'.length) : basename(src);
  return contained('docs/assets/', tail, src);
}

/** 源路径必须是本机绝对路径 —— 与 docs 同一条规矩（相对路径会按 server 的 cwd 解析，那不是调用方以为的地方）。 */
function mustBeAbsolute(what: 'assets' | 'facts', src: string): void {
  if (typeof src !== 'string' || !src.startsWith('/')) {
    return fail({ kind: 'worktree', what: `${what} 得是本机绝对路径，收到 ${JSON.stringify(src)}` });
  }
}

/**
 * 落点必须老老实实待在它该在的目录里（附件 = `docs/assets/`，事实档 = `knowledge/`）。
 *
 * 规矩：`/assets/`、`/knowledge/` 之后那一段原样拼进仓内路径，所以那一段的**每个路径段**
 * 都不能是 `..` / `.` / 空（空 = 开头的 `/`、连写的 `//`、结尾的 `/`），也不能叫 `.git`
 * （不分大小写 —— 那是 git 自己的目录名，不是放附件、事实档的地方）。
 * 出现了就拒，不去「规整」—— 规整完落到哪儿，调用方未必想得到。
 * 末尾那句 `normalize` 是同一条规矩的第二道：规整后的结果必须仍以该目录开头。
 */
function contained(root: 'docs/assets/' | 'knowledge/', tail: string, src: string): string {
  const rel = `${root}${tail}`;
  const odd = tail.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg.toLowerCase() === '.git');
  if (odd || !normalize(rel).startsWith(root)) {
    return fail({
      kind: 'worktree',
      what: `这个文件只能落在 ${root} 之内，路径段里不能有 .. / . / 空段，也不能叫 .git：${src}`,
      hint: (root === 'knowledge/'
        ? '仓内路径取的是源路径里 /knowledge/ 之后的那一段'
        : '仓内路径取的是源路径里 /assets/ 之后的那一段（没有 /assets/ 就取文件名）') +
        '，原样拼上去。把源路径写成不带 .. 的绝对路径再来；路径段叫 .git 的换个名字。',
    });
  }
  return rel;
}

/**
 * 事实档（史馆 / knowledge layer）落到仓里哪个路径。
 *
 * 与 `assetTarget` 同构 —— 保留 `/knowledge/` 之后的整段 —— 但**刻意没有 basename 兜底**。
 *
 * 为什么不兜底：图拍平了顶多断一张图，事实档拍平了是把两个项目的 `FACTS.md`
 * 撞成同一个文件。而 `id`（`glacier-003`）是**全局引用锚** —— 敕草正文、回话、
 * 别的 FACTS 都可能引它，撞了之后再也分不开是谁的。所以项目名从路径里**读**，
 * 读不到就报错，绝不猜。这与 `assetTarget` 的取舍不同是有意的。
 */
export function factsTarget(src: string): string {
  mustBeAbsolute('facts', src);
  const i = src.lastIndexOf('/knowledge/');
  if (i < 0) {
    return fail({
      kind: 'worktree',
      what: `facts 路径里没有 /knowledge/：${src}`,
      hint: '事实档要给 .../knowledge/<proj>/FACTS.md 这样的路径 —— 项目名是从路径里读出来的，不猜。',
    });
  }
  const tail = src.slice(i + '/knowledge/'.length);
  if (!tail.includes('/')) {
    return fail({
      kind: 'worktree',
      what: `facts 路径缺项目名：${src}`,
      hint: '要 knowledge/<proj>/FACTS.md，不能直接是 knowledge/FACTS.md —— 事实必须挂在某个项目下。',
    });
  }
  return contained('knowledge/', tail, src);
}

interface Target { src: string; rel: string; facts: boolean }

/**
 * 把这一折每个文件的仓内落点**先全部算出来、验完**，再去拿锁动 git。
 * 有一条不合规（落点越界、相对路径、两个文件撞同一个落点）就整折拒收 ——
 * 此时锁没拿、worktree 没开、一个文件都没拷。
 */
function planTargets(req: Pick<StageRequest, 'docs' | 'assets' | 'facts'>): Target[] {
  const out: Target[] = [];
  const seen = new Set<string>();
  for (const src of req.docs) {
    const rel = `docs/${basename(src)}`;
    if (seen.has(rel)) return fail({ kind: 'worktree', what: `两份文档重名：${basename(src)}`, hint: '拷进仓里之后会互相覆盖。' });
    seen.add(rel);
    out.push({ src, rel, facts: false });
  }
  for (const src of req.assets ?? []) {
    const rel = assetTarget(src);
    if (seen.has(rel)) return fail({ kind: 'worktree', what: `两张图重名：${basename(src)}` });
    seen.add(rel);
    out.push({ src, rel, facts: false });
  }
  for (const src of req.facts ?? []) {
    const rel = factsTarget(src);
    if (seen.has(rel)) return fail({ kind: 'worktree', what: `两份事实档撞路径：${rel}` });
    seen.add(rel);
    out.push({ src, rel, facts: true });   // 同名允许更新（史馆累积），但丢 id 会被拦
  }
  return out;
}

/**
 * 落点在 worktree 里**不许经过符号链接**（中间目录不行，文件本身也不行）。
 *
 * 上面 `contained()` 管的是路径怎么写；这里管的是盘上实际长什么样：落点一路上只能是
 * 普通目录 / 普通文件。从 worktree 根起逐段看：
 * 已经存在的段必须是普通目录 / 普通文件；还不存在的段之后都是这次新建的，不用再看。
 *
 * 源文件那一侧不管：它是调用方点名的本机文件，是不是链接拷到的都是同一份内容。
 */
function refuseLinkedTarget(wt: string, rel: string): void {
  let cur = wt;
  for (const seg of rel.split('/')) {
    cur = join(cur, seg);
    let linked: boolean;
    try {
      linked = lstatSync(cur).isSymbolicLink();
    } catch {
      return;
    }
    if (linked) {
      return fail({
        kind: 'worktree',
        what: `${rel} 的落点经过符号链接（${cur.slice(wt.length + 1)}），没有拷`,
        hint: '文件只往临时 worktree 里的普通目录落。换一个不经过链接的路径 / 文件名。',
      });
    }
  }
}

/**
 * `lint_folder` 的 `worktree` 入参只认两种目录：配置的敕草仓检出目录
 * （`ZHUPI_REVIEW_PATH`），和 git 自己报出来的、它名下的工作树（`git worktree list`）。
 * 别的目录一律拒 —— **在那个目录里一条 git 都不跑**。返回规整后的真实路径，后面的 git 用它。
 *
 * 登记过还不够，**目录此刻得仍然是敕草仓的工作树**（登记是按路径记的，路径上的东西会变）。
 * 判据全靠读盘，问 git 也只在配置的检出目录里问：
 *   · 名下的工作树：`<目录>/.git` 是普通文件（不是链接、不是目录），里面 `gitdir:` 指的地方
 *     取真实路径后落在「敕草仓公共 git 目录」的 `worktrees/` 之下；
 *   · 主检出目录：`<目录>/.git` 是普通目录，而且就是那个公共 git 目录。
 * 配置的检出目录本身照旧直接认。
 * 「真实路径」一律交给系统去解析（先跟符号链接、再算 `..`）：git 顺着指针走到哪儿，这里就得算到哪儿。
 * 指针文件按原样字节认，不是规整 UTF-8 的不认。
 *
 * 为什么放在这里：哪些目录算敕草仓的工作树，是「唯一碰敕草仓的模块」该回答的问题；
 * 而且比的是真实路径（同一个目录经符号链接有两种写法，macOS 的临时目录就是），要读盘。
 */
export function reviewWorktree(dir: string, repo: string = reviewPath()): string {
  const listed = readGit(repo, ['worktree', 'list', '--porcelain']);
  if (listed === null) {
    return fail({ kind: 'badInput', what: `敕草仓的本地 checkout 不是 git 工作树：${repo}`, hint: '用 ZHUPI_REVIEW_PATH 指对地方。' });
  }
  const real = (p: string): string | null => {
    try {
      return realpathSync.native(p);
    } catch {
      return null;
    }
  };
  const want = real(dir);
  const roots = listed.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  if (want !== null) {
    if (real(repo) === want) return want;
    // 判的是调用这一刻盘上的样子。
    if (roots.some((r) => real(r) === want) && stillOfRepo(want, repo, real)) return want;
  }
  return fail({
    kind: 'badInput',
    what: `lint_folder 只查敕草仓：${dir} 不是 git 工作树，或不属于敕草仓`,
    hint: `worktree 传 ${repo}，或它名下 git worktree list 列出的目录（要给工作树的根，不是子目录）。` +
      '查别的分支不用换目录：传 ref: "origin/<分支>"。',
  });
}

/**
 * `dir`（已是真实路径、且在登记里）此刻是否仍是 `repo` 这个仓的工作树。只读盘，不在 `dir` 里跑 git。
 * 公共 git 目录从 `repo`（配置的检出目录）问出来，不从 `dir` 问。
 */
function stillOfRepo(dir: string, repo: string, real: (p: string) => string | null): boolean {
  const said = readGit(repo, ['rev-parse', '--git-common-dir']);
  const common = said === null || said === '' ? null : real(isAbsolute(said) ? said : join(repo, said));
  if (common === null) return false;
  const dotGit = join(dir, '.git');
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory()) return real(dotGit) === common;
    if (!st.isFile()) return false;
    // 指针按原样字节认：读成文字再编回去得一字节不差 —— 这里认的名字得和 git 读到的是同一个。
    const bytes = readFileSync(dotGit);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) return false;
    const target = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(text)?.[1];
    if (!target) return false;
    // 相对指针原样接在目录后面交给系统解析，不先按字面规整。
    const admin = real(isAbsolute(target) ? target : `${dir}/${target}`);
    const home = real(join(common, 'worktrees'));
    return admin !== null && home !== null && admin.startsWith(`${home}/`);
  } catch {
    return false;
  }
}

/**
 * 全流程：拿锁 → fetch → 开 worktree → 拷 → commit → **跑 lint** → push → 收 worktree。
 *
 * **lint 卡在 commit 之后、push 之前**（刻意改进，SPEC §5.4）：
 * `snapshot.ts` 读的是提交过的内容（`git show <ref>:<path>`），不 commit 就没得测；
 * 而在 push 之前停住，不合格时远端一片干净 —— 删掉 worktree 和本地分支就什么都没发生。
 * 老脚本做不到：它跑的时候分支早被人手推上去了。
 *
 * `lint` 抛异常 = 中止。异常原样往外传，调用方负责翻译成人话。
 */
export async function stageFolder(
  req: StageRequest,
  lint: (s: Staged) => Promise<void>,
  opts: StageOpts = {},
): Promise<StageResult> {
  const repo = opts.reviewPath ?? reviewPath();
  const base = opts.base ?? 'origin/main';
  // 落点先全部验完 —— 在拿锁、fetch、开 worktree 之前。不合规就什么都不做。
  const targets = planTargets(req);

  return withReviewLock(async () => {
    if (tryGit(repo, ['rev-parse', '--git-dir']) === null) {
      return fail({ kind: 'worktree', what: `敕草仓的本地 checkout 不是 git 工作树：${repo}`, hint: '用 ZHUPI_REVIEW_PATH 指对地方。' });
    }
    // 先清尸体。实测这台机器上 `git worktree list` 挂着 9 个 /private/tmp 的旧条目，
    // 都是并行 session 留下的；目录还在的不动，只清目录已经没了的。
    tryGit(repo, ['worktree', 'prune']);

    // `--prune` 不能省：普通 fetch 只**加**追踪引用，从不删已在远端消失的那些。
    // 关折时带 --delete-branch 删掉远端分支后，本地 refs/remotes/origin/<branch>
    // 会一直留着，于是同名重呈被永久判成「远端已经存在」——而 ls-remote 和 API
    // 都说没有（2026-08-03 #74 实战踩到）。prune 只动本地追踪引用，不写远端，不违反 R8。
    const fetchFailed = tryGit(repo, ['fetch', '-q', '--prune', 'origin']) === null;

    // **本地有 / 远端有，是两件完全不同的事，提示不能一样。**（第二轮评审 2026-07-30）
    // 「本地有、远端没有」有三种来路，各说各的（2026-12 补；上一版把三种都说成「崩溃残留」）：
    //   ① 这条分支以前呈成功过（成功后本地分支是留着的），后来折关了、远端分支删了 ——
    //      同名重呈是正当的（#74）。认它的凭据见 `pushedBefore()`；这次 fetch 成功、确认远端
    //      确实没有了，才把旧的本地分支换掉重来。换之前旧分支指着的提交先另存（`keepOldTip()`），
    //      存不成就不换；换了之后只要没推上去，分支放回原样（`putBack()`）。
    //   ② 上一次呈折停在中途（SIGKILL、OOM、断电），finally 没执行：本地分支留着，
    //      临时 worktree 多半也还在、还检出着这条分支 —— 清理命令得先收那个 worktree。
    //   ③ 别的工作树正检出着它，或者它根本不是这个工具推上去过的 —— 不动它，照实说。
    const localHas = refExists(repo, `refs/heads/${req.branch}`);
    const remoteHas = refExists(repo, `refs/remotes/origin/${req.branch}`);
    if (remoteHas) {
      // **原样重试要能续上。**（HARDENING-2026-11 F4）
      // 最常见的来路：上一次 push 成功、建折那一步撞上断网 / 超时。上一版在这里一律报错，
      // 提示人去手跑 `gh pr create` —— 而那条命令正是 PreToolUse 守卫拦的东西，
      // 于是唯一出口要么被拦、要么绕开全部闸门。现在：远端分支的内容与这次要推的
      // **逐字节一致**（同一批文件、同样的 blob），就判定为「同一次呈折的重试」，
      // 不再推、不换 slug，lint 对着远端分支重跑一遍，交给调用方去建折或认领已有的折。
      // 内容不一致（想出 v2、或撞了别人的同名分支）照旧报错 —— 那不是重试。
      const match = remoteMatches(repo, req, base);
      if (match.ok) {
        const ref = `origin/${req.branch}`;
        await lint({ worktree: repo, branch: req.branch, copied: match.rels, ref });
        return {
          worktree: repo,
          branch: req.branch,
          copied: match.rels,
          ref,
          headSha: git(repo, ['rev-parse', ref]),
          fetchFailed,
          resumed: true,
        };
      }
      return fail({
        kind: 'worktree',
        what: `分支 ${req.branch} 在远端已经存在，且内容与这次要呈的不一样（${match.why}）`,
        hint: '重复呈折是真事故（同一篇被呈两次，他会看到两折）。先用 list_folders 看是不是已经有这一折：' +
          '有就去那条分支上推新版本；没有折只有分支的话，是上次建折失败留下的孤儿，直接对它建折别重推。',
      });
    }
    // 旧的本地分支要不要换掉重来（上面的 ①）。只有全部成立才换，其余一律照实报、不动它。
    let replaceLocal = false;
    if (localHas) {
      // fetch 没成功时「远端没有」只是本地记录的说法，话要照实说。
      const remoteSays = fetchFailed ? '本地记录里远端没有（这次 git fetch 没成功，核实不了）' : '远端没有';
      const holder = holderOf(repo, req.branch);
      if (holder !== null && basename(holder).startsWith(WT_PREFIX)) {
        return fail({
          kind: 'worktree',
          what: `本地有分支 ${req.branch}，${remoteSays} —— 上一次呈折停在中途，留下的临时 worktree 还检出着它`,
          hint: `清掉再来：git -C ${sh(repo)} worktree remove --force ${sh(holder)} && git -C ${sh(repo)} branch -D ${sh(req.branch)}`,
        });
      }
      if (holder !== null) {
        return fail({
          kind: 'worktree',
          what: `本地分支 ${req.branch} 正被另一个工作树检出着：${holder}`,
          hint: '那不是呈折留下的临时 worktree，这个工具不动它。让那个工作树切到别的分支（或者收掉它）再来；要不这一折换一个 branch。',
        });
      }
      if (!pushedBefore(repo, req.branch)) {
        return fail({
          kind: 'worktree',
          what: `本地有分支 ${req.branch}，${remoteSays}，而且它不是这个工具推上去过的 —— 多半是上一次呈折崩在中途留下的残留`,
          hint: `确认上面没有要留的提交，清掉再来：git -C ${sh(repo)} worktree prune && git -C ${sh(repo)} branch -D ${sh(req.branch)}`,
        });
      }
      if (fetchFailed) {
        return fail({
          kind: 'worktree',
          what: `本地有分支 ${req.branch}（以前呈成功过），但这次 git fetch 没成功，核实不了远端那条分支还在不在`,
          hint: '本地分支没有动。网络通了原样重试：远端分支已经删掉的话会照常重呈。',
        });
      }
      replaceLocal = true;
    }
    if (!refExists(repo, base)) {
      return fail({ kind: 'worktree', what: `拿不到基线 ${base}`, hint: '网络断了？分支基点是体例第 4 条，不能瞎切。' });
    }
    // 要换：先存、后换。`oldTip` 是旧分支原先指着的提交（已另存）；不换就是 null。
    // 存不成（读不到旧提交、引用写不进去）就不换。
    const oldTip = replaceLocal ? keepOldTip(repo, req.branch) : null;
    if (replaceLocal && oldTip === null) {
      return fail({
        kind: 'worktree',
        what: `本地有分支 ${req.branch}（上游记的是 origin 上的同名分支），远端没有，但换掉它之前没能把它现在的版本另存下来`,
        hint: `本地分支没有动。另存的位置是 ${REPLACED_PREFIX}${req.branch}/ —— 看看敕草仓的 .git 能不能写，再原样重试；要不这一折换一个 branch。`,
      });
    }

    // mkdtemp 建的是空目录，`git worktree add` 接受空目录。
    const wt = mkdtempSync(join(tmpdir(), WT_PREFIX));
    let pushed = false;
    // 这次把分支名指到了哪个提交：`-B` 先指到基线，提交之后是新提交。没推上去要放回时只认它（`putBack()`）。
    let setTip = oldTip !== null ? tryGit(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) : null;
    try {
      // `-B` 只用在上面判成 ① 的时候：把以前呈过、远端已删的那条本地分支换成这次的。
      const added = tryGit(repo, ['worktree', 'add', wt, oldTip !== null ? '-B' : '-b', req.branch, base]);
      if (added === null) return fail({ kind: 'worktree', what: `git worktree add 失败（${wt}）` });

      const copied: string[] = [];
      // 先把每个落点在盘上看一遍（不许经过符号链接），全部过了才开始拷 —— 不留拷到一半的现场。
      for (const t of targets) refuseLinkedTarget(wt, t.rel);
      if (req.monolingual) refuseLinkedTarget(wt, 'docs/.monolingual');
      for (const t of targets) (t.facts ? placeFacts : place)(t.src, wt, t.rel, copied);
      if (copied.length === 0) return fail({ kind: 'worktree', what: '一个文档都没有', hint: 'docs 至少要给一对（中英各一份）。' });

      // 单语读物登记。**追加不是覆盖** —— 从 main 继承来的条目（前几折登记过的）
      // 一条都不能丢，丢了那几折下次就又被规则 1 判死。
      if (req.monolingual) {
        const reg = join(wt, 'docs', '.monolingual');
        const had = existsSync(reg) ? readFileSync(reg, 'utf8') : '';
        const lines = had.split('\n').map((l) => l.trim()).filter(Boolean);
        const want = copied.filter((p) => p.endsWith('.md'));
        const merged = [...lines];
        for (const p of want) if (!merged.includes(p)) merged.push(p);
        writeFileSync(reg, `${merged.join('\n')}\n`);
        copied.push('docs/.monolingual');
      }

      // pathspec 必须跟着 `copied` 走。**写死 `docs` 会让 facts 静默丢失** ——
      // 文件拷进 worktree 了、`copied` 里也有，但没 stage 就不进 commit，
      // 调用方收到的是一个「成功」的 PR，里面没有事实档。
      // 而 `git add -- knowledge` 在没有 facts 的折上会因 pathspec 不匹配报错，
      // 所以按实际拷了什么来拼，不能两个都写死。
      const addPaths = ['docs'];
      if (copied.some((p) => p.startsWith('knowledge/'))) addPaths.push('knowledge');
      if (tryGit(wt, ['add', '--', ...addPaths]) === null) return fail({ kind: 'worktree', what: 'git add 失败' });
      if (tryGit(wt, ['commit', '-m', req.message]) === null) {
        return fail({ kind: 'worktree', what: 'git commit 失败', hint: '多半是没有可提交的改动，或者 git 身份没配。' });
      }
      if (oldTip !== null) setTip = tryGit(wt, ['rev-parse', '--verify', '--quiet', 'HEAD']) ?? setTip;

      // ── 闸门在这儿。过不去就什么都不推。 ──
      await lint({ worktree: wt, branch: req.branch, copied });

      if (tryGit(wt, ['push', '-u', 'origin', req.branch]) === null) {
        return fail({
          kind: 'worktree',
          what: `git push 失败（分支 ${req.branch}）`,
          hint: oldTip !== null
            ? '网络或权限。临时 worktree 已收掉，本地分支放回了这次动手之前的样子；通了之后原样重试。'
            : '网络或权限。本地分支和临时 worktree 都已收掉，本地什么都没留下；通了之后原样重试。',
        });
      }
      pushed = true;
      // 旧提交不在远端主干里时说一句它另存在哪儿（在主干里的本来就丢不了，不用说）。
      const replacedNote = oldTip !== null && tryGit(repo, ['merge-base', '--is-ancestor', oldTip, base]) === null
        ? `分支 ${req.branch} 换掉之前的本地版本（提交 ${oldTip.slice(0, 12)}）没有丢，另存在 ${REPLACED_PREFIX}${req.branch}/ 下。` +
          `查看：git -C ${sh(repo)} for-each-ref ${sh(`${REPLACED_PREFIX}${req.branch}/`)}`
        : undefined;
      return {
        worktree: wt, branch: req.branch, copied, headSha: git(wt, ['rev-parse', 'HEAD']), fetchFailed, resumed: false,
        ...(replacedNote ? { replacedNote } : {}),
      };
    } finally {
      // worktree 一律收掉。**分支只在没推上去时收** —— 推上去了就是一折真敕草，
      // 本地分支留着，后面出 v2 还要往它上面推。
      // 没推上去：这次新开的分支删掉；换掉旧分支的那条路不删，把旧分支放回原样 ——
      // 不管停在哪一步（换的那一步没成、体例没过、push 没通），原来那条分支都还是原来那条。
      // 唯一不放回的情形：这期间别处改过这条分支（`putBack()` 核对得出来）—— 不盖，照实报。
      tryGit(repo, ['worktree', 'remove', '--force', wt]);
      rmSync(wt, { recursive: true, force: true });
      if (!pushed) {
        if (oldTip === null) tryGit(repo, ['branch', '-D', req.branch]);
        else if (!putBack(repo, req.branch, oldTip, setTip)) {
          // 没放回去就照实说。这句会顶替正在往外传的那个失败 —— 那个原因原样重试时会照常再报。
          fail({
            kind: 'worktree',
            what: `这次没推上去，本地分支 ${req.branch} 也没有放回这次动手之前的样子`,
            hint: `指回去之前核对过：分支名已经不指着这次留下的提交了，多半是这期间别处改过它 —— 那是别处写进来的东西，没有去盖。` +
              `这次动手之前的版本（提交 ${oldTip.slice(0, 12)}）没有丢，另存在 ${REPLACED_PREFIX}${req.branch}/ 下。` +
              `查看：git -C ${sh(repo)} for-each-ref ${sh(`${REPLACED_PREFIX}${req.branch}/`)}\n` +
              '先看看那条分支现在是什么，再原样重试：这次没推上去的原因到时会照常报出来。',
          });
        }
      }
    }
  }, opts);
}

/**
 * 远端分支是不是「这一次呈折」推上去的那份。判据（全部成立才算）：
 *   ① 要拷的每个文件，`git hash-object <src>` 与 `origin/<branch>:<rel>` 的 blob 一致；
 *   ② 分支相对基线改动过的文件集合 = 要拷的文件集合（`docs/.monolingual` 除外 ——
 *      登记表是追加出来的，内容随 main 变，不拿它判）。
 * 多一个、少一个、任何一个字节不同，都不是重试。
 */
export function remoteMatches(
  repo: string,
  req: Pick<StageRequest, 'docs' | 'assets' | 'facts' | 'branch'>,
  base = 'origin/main',
): { ok: true; rels: string[] } | { ok: false; why: string } {
  const remote = `origin/${req.branch}`;
  const pairs: Array<[string, string]> = req.docs.map((s): [string, string] => [s, `docs/${basename(s)}`]);
  for (const s of req.assets ?? []) {
    try {
      pairs.push([s, assetTarget(s)]);
    } catch {
      return { ok: false, why: `assets 路径不合规：${s}` };
    }
  }
  for (const s of req.facts ?? []) {
    try {
      pairs.push([s, factsTarget(s)]);
    } catch {
      return { ok: false, why: `facts 路径不合规：${s}` };
    }
  }
  for (const [src, rel] of pairs) {
    if (!existsSync(src)) return { ok: false, why: `读不到 ${src}` };
    const want = tryGit(repo, ['hash-object', '--', src]);
    const have = tryGit(repo, ['rev-parse', '--verify', '--quiet', `${remote}:${rel}`]);
    if (have === null) return { ok: false, why: `远端分支上没有 ${rel}` };
    if (want !== have) return { ok: false, why: `${rel} 的内容不同` };
  }
  const rels = pairs.map(([, r]) => r);
  const diff = tryGit(repo, ['diff', '--name-only', `${base}...${remote}`]);
  if (diff === null) return { ok: false, why: `算不出 ${remote} 相对 ${base} 的改动` };
  const changed = diff.split('\n').map((l) => l.trim()).filter((l) => l && l !== 'docs/.monolingual');
  const extra = changed.filter((f) => !rels.includes(f));
  if (extra.length > 0) return { ok: false, why: `远端分支上还有别的改动：${extra.slice(0, 5).join(', ')}` };
  return { ok: true, rels };
}

/** 中止路径也要能把残骸收掉 —— 给验收脚本和疤痕测试用。 */
export function cleanupBranch(repo: string, branch: string): void {
  tryGit(repo, ['worktree', 'prune']);
  tryGit(repo, ['branch', '-D', branch]);
}

export { isFailure };
