import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZhupiFailure } from '../src/errors.js';
import { save } from '../src/processed.js';

// folders.ts 在第一轮代码评审时是**零测试**，而 404 消歧与「一折坏不能拖垮全仓」
// 都是关键路径。这里用 mock 掉 github.ts 的方式补上。

const get = vi.fn();
const repoReadable = vi.fn();
vi.mock('../src/github.js', () => ({
  get: (...a: unknown[]) => get(...a),
  repoReadable: (...a: unknown[]) => repoReadable(...a),
}));

const { readFolder, readAll, summarize, isFolderError } = await import('../src/folders.js');
const REF = { owner: 'o', repo: 'r', slug: 'o/r' };

const pull = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n, title: `折 ${n}`, head: { ref: `b${n}`, sha: `sha${n}` }, merged_at: null, ...extra,
});

/** 按 route 派发的 mock。 */
function routeMock(handlers: Record<string, unknown | (() => unknown)>) {
  get.mockImplementation(async (route: string, params: Record<string, unknown>) => {
    for (const [frag, val] of Object.entries(handlers)) {
      if (route.includes(frag)) {
        const v = typeof val === 'function' ? (val as () => unknown)() : val;
        if (v instanceof Error) throw v;
        return typeof v === 'object' && v !== null && '__byPr' in v
          ? (v as Record<string, unknown>)[String(params.pull_number ?? params.issue_number)] ?? []
          : v;
      }
    }
    return [];
  });
}

beforeEach(() => {
  get.mockReset();
  repoReadable.mockReset();
});

describe('404 消歧（design §6）', () => {
  it('仓读得到 → 归为「折号不存在」，指向 list_folders', async () => {
    get.mockRejectedValue(new ZhupiFailure({ kind: 'notFound', repo: 'o/r', pr: 999 }));
    repoReadable.mockResolvedValue(true);
    await expect(readFolder(999, REF)).rejects.toThrow(/没有 #999/);
    await expect(readFolder(999, REF)).rejects.not.toThrow(/权限/);
  });

  it('仓读不到 → 归为「仓读不到」，提到权限与环境变量', async () => {
    get.mockRejectedValue(new ZhupiFailure({ kind: 'notFound', repo: 'o/r', pr: 999 }));
    repoReadable.mockResolvedValue(false);
    await expect(readFolder(999, REF)).rejects.toThrow(/读不到 o\/r/);
  });

  it('探仓这一步自己抛（网络断了）→ 原样抛出，不误报成权限问题', async () => {
    // v1 的 repoReadable 裸 catch 吞掉一切返回 false，网络抖动会被报成「确认仓名对、有权限」。
    get.mockRejectedValue(new ZhupiFailure({ kind: 'notFound', repo: 'o/r', pr: 5 }));
    repoReadable.mockRejectedValue(new ZhupiFailure({ kind: 'network', reason: 'ENOTFOUND' }));
    await expect(readFolder(5, REF)).rejects.toThrow(/连不上 github\.com/);
  });

  it('非 404 的错误不进消歧，原样冒泡', async () => {
    get.mockRejectedValue(new ZhupiFailure({ kind: 'auth', why: 'noGh' }));
    await expect(readFolder(1, REF)).rejects.toThrow(/装 GitHub CLI/);
    expect(repoReadable).not.toHaveBeenCalled();
  });
});

describe('一折坏不能拖垮全仓（评审的高危）', () => {
  it('一折的 comments 抛错 → 那折降级成 error 占位，其余照常返回', async () => {
    const pulls = [pull(1), pull(2), pull(3)];
    get.mockImplementation(async (route: string, params: Record<string, unknown>) => {
      if (route.endsWith('/pulls')) return pulls;
      if (String(params.pull_number ?? params.issue_number) === '2' && route.includes('/comments')) {
        throw new ZhupiFailure({ kind: 'tooManyComments', repo: 'o/r', pr: 2 });
      }
      return [];
    });
    const out = await readAll('open', REF);
    expect(out).toHaveLength(3);
    const broken = out.filter(isFolderError);
    expect(broken).toHaveLength(1);
    expect(broken[0]!.number).toBe(2);
    expect(broken[0]!.error).toMatch(/超过一页/);
    // 关键：另外两折仍然可用
    expect(out.filter((f) => !isFolderError(f))).toHaveLength(2);
  });

  it('坏折在 summarize 之后仍然可辨认', async () => {
    const bad = { ok: false as const, number: 9, title: 't', headRefName: 'b', error: '炸了' };
    expect(isFolderError(summarize(bad))).toBe(true);
  });
});

describe('attention 与排序（第二轮可用性评审的产物）', () => {
  it('按 updatedAt 倒序——「哪些折在等我」隐含的是「按最近动过排」', async () => {
    const a = { ...pull(1), updated_at: '2026-07-01T00:00:00Z' };
    const b = { ...pull(2), updated_at: '2026-07-29T00:00:00Z' };
    const c = { ...pull(3), updated_at: '2026-07-15T00:00:00Z' };
    get.mockImplementation(async (route: string) => (route.endsWith('/pulls') ? [a, b, c] : []));
    expect((await readAll('open', REF)).map((f) => f.number)).toEqual([2, 3, 1]);
  });

  it('坏折带 ok:false 判别字段，模型能分辨形状', async () => {
    get.mockImplementation(async (route: string, params: Record<string, unknown>) => {
      if (route.endsWith('/pulls')) return [pull(1)];
      if (route.includes('/comments')) throw new ZhupiFailure({ kind: 'tooManyComments', repo: 'o/r', pr: 1 });
      return [];
    });
    const out = await readAll('open', REF);
    expect(out[0]!.ok).toBe(false);
    expect((out[0] as { counts?: unknown }).counts).toBeUndefined();
  });
});

describe('state=merged 的过滤（评审：#10 是打回关闭不是画可）', () => {
  it('取 closed 之后按 merged_at 过滤', async () => {
    const closed = [pull(10, { merged_at: null }), pull(19, { merged_at: '2026-07-29T00:00:00Z' })];
    get.mockImplementation(async (route: string) => (route.endsWith('/pulls') ? closed : []));
    const out = await readAll('merged', REF);
    expect(out.map((f) => f.number)).toEqual([19]);
  });

  it('open 不做过滤', async () => {
    get.mockImplementation(async (route: string) => (route.endsWith('/pulls') ? [pull(1), pull(2)] : []));
    expect((await readAll('open', REF)).map((f) => f.number)).toEqual([1, 2]);
  });

  it('一条折都没有 → 空列表不报错', async () => {
    routeMock({ '/pulls': [] });
    expect(await readAll('open', REF)).toEqual([]);
  });
});

describe('每次取数都带页护栏（评审：v1 漏了 reviews，而它是作者判定的唯一来源）', () => {
  it('comments / reviews / issue-comments 三次调用全部传了 pageGuard', async () => {
    get.mockImplementation(async (route: string) => (route.endsWith('/pulls') ? [pull(1)] : []));
    await readAll('open', REF);
    const calls = get.mock.calls.filter(([r]) => /comments|reviews/.test(String(r)));
    expect(calls.length).toBe(3);
    for (const [route, , opts] of calls) {
      expect((opts as { pageGuard?: unknown })?.pageGuard, `${route} 没传 pageGuard`).toBeTruthy();
    }
  });
});

describe('read_comments：主人写的整段话读得全', () => {
  // 一段分两点的长话，要紧的那句在后半段——只给开头的话，读的人照着办就会办错。
  const LONG = `第一点：${'结构要改。'.repeat(150)}\n\n第二点：${'先别对外发。'.repeat(100)}\n\n（全文完）`;
  const AT = '2026-12-25T02:00:00Z';
  const issue = (id: number, body: string) => ({ id, body, created_at: AT, updated_at: AT, user: { login: 'o' } });
  // 阅读台把锚不到行的几条批注并成**一条**判：五条批注共用一个 id。
  const NOTES = [1, 2, 3, 4, 5].map((i) => `> ${'被引用的原文'.repeat(12)}\n\n第 ${i} 条意见：${'这里需要改，理由如下。'.repeat(8)}`);
  const DESK_REVIEW = { id: 9001, submitted_at: AT, body: `以下涂归锚定不到可批注行（或写于旧版本），并入判：\n\n${NOTES.join('\n\n---\n\n')}` };
  /** 顺序有讲究：routeMock 按 includes 匹配，单折那条 route 是其余几条的前缀，得放最后。 */
  const serve = (issueComments: unknown[], reviews: unknown[] = []) => routeMock({
    '/issues/': issueComments,
    '/reviews': reviews,
    '/pulls/{pull_number}/comments': [],
    '/pulls/{pull_number}': pull(7),
    '/pulls': [pull(7)],
  });
  const handled = (...ids: number[]) => ({ '7': Object.fromEntries(ids.map((id) => [String(id), AT])) });

  it('还没处理的判：给全文，不带截断标记', async () => {
    serve([issue(11, LONG)]);
    const c = (await readFolder(7, REF, {})).conversation[0]!;
    expect(c.answered).toBe('pending');
    expect(c.body).toBe(LONG);
    expect(c.bodyTruncated).toBeUndefined();
  });

  it('阅读台并成一条的几条批注（fromDesk）：一条不少', async () => {
    serve([], [DESK_REVIEW]);
    const c = (await readFolder(7, REF, {})).conversation[0]!;
    expect(c.fromDesk).toBe(true);
    for (let i = 1; i <= 5; i += 1) expect(c.body, `第 ${i} 条`).toContain(`第 ${i} 条意见`);
    expect(c.bodyTruncated).toBeUndefined();
  });

  it('fromDesk 的判确定是他写的：记过已处理也照样给全文', async () => {
    serve([], [DESK_REVIEW]);
    const c = (await readFolder(7, REF, handled(9001))).conversation[0]!;
    expect(c.answered).toBe('handled');
    for (let i = 1; i <= 5; i += 1) expect(c.body, `第 ${i} 条`).toContain(`第 ${i} 条意见`);
    expect(c.bodyTruncated).toBeUndefined();
  });

  it('已处理的长判默认只给开头——但凡截了就明着标：bodyTruncated + 原文字数 bodyLength', async () => {
    serve([issue(11, LONG)]);
    const c = (await readFolder(7, REF, handled(11))).conversation[0]!;
    expect(c.answered).toBe('handled');
    expect(c.body.length).toBeLessThan(LONG.length);
    expect(c.bodyTruncated).toBe(true);
    expect(c.bodyLength).toBe(LONG.length);
  });

  it('full: true → 已处理的长判也给全文，一个字不少', async () => {
    serve([issue(11, LONG)]);
    const c = (await readFolder(7, REF, handled(11), { full: true })).conversation[0]!;
    expect(c.answered).toBe('handled');
    expect(c.body).toBe(LONG);
    expect(c.bodyTruncated).toBeUndefined();
  });

  it('短判不受影响：处理没处理过都原样给', async () => {
    serve([issue(11, '可'), issue(12, '第三节再想想。')]);
    const out = (await readFolder(7, REF, handled(11))).conversation;
    expect(out.map((c) => [c.body, c.bodyTruncated === true])).toEqual([['可', false], ['第三节再想想。', false]]);
  });

  // 他在 GitHub 网页上提交 review 时写的小结（不是从门下发出的）也是要照着办的话：
  // 和会话区的判走同一套规矩 —— 没处理的给全文，处理过的超长才截、截了明着标。
  const webReview = (id: number, body: string) => ({ id, body, submitted_at: AT, state: 'COMMENTED', user: { login: 'o' } });

  it('GitHub 网页上提交 review 时写的小结：读得到，没处理的给全文', async () => {
    serve([], [webReview(9100, LONG)]);
    const d = await readFolder(7, REF, {});
    expect(d.conversation).toHaveLength(1);
    const c = d.conversation[0]!;
    expect(c).toMatchObject({ id: 9100, answered: 'pending', fromReview: true });
    expect(c.body).toBe(LONG);
    expect(c.bodyTruncated).toBeUndefined();
    expect(d.counts.needsReply).toBe(1);
    expect(d.attention.map((a) => [a.kind, a.id])).toEqual([['conversation', 9100]]);
  });

  it('小结记过已处理：超长的默认只给开头并明着标；full: true 给全文', async () => {
    serve([], [webReview(9100, LONG)]);
    const c = (await readFolder(7, REF, handled(9100))).conversation[0]!;
    expect(c.answered).toBe('handled');
    expect(c.bodyTruncated).toBe(true);
    expect(c.bodyLength).toBe(LONG.length);
    serve([], [webReview(9100, LONG)]);
    const full = (await readFolder(7, REF, handled(9100), { full: true })).conversation[0]!;
    expect(full.body).toBe(LONG);
    expect(full.bodyTruncated).toBeUndefined();
  });

  it('不带他的话的 review（空正文、阅读台的固定正文）不变成判', async () => {
    serve([], [webReview(1, ''), webReview(2, '门下 · 3 条')]);
    const d = await readFolder(7, REF, {});
    expect(d.conversation).toEqual([]);
    expect(d.counts.needsReply).toBe(0);
  });

  describe('扫全部折（不传 pr）走同一套规则', () => {
    // readAll 自己读状态文件（不能注入），所以给它一份临时的，不碰真实的那份。
    let dir: string, prev: string | undefined;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'zhupi-folders-'));
      prev = process.env.ZHUPI_STATE_FILE;
      process.env.ZHUPI_STATE_FILE = join(dir, 'p.json');
    });
    afterEach(() => {
      if (prev === undefined) delete process.env.ZHUPI_STATE_FILE; else process.env.ZHUPI_STATE_FILE = prev;
      rmSync(dir, { recursive: true, force: true });
    });
    const conv = (out: Awaited<ReturnType<typeof readAll>>) => {
      const f = out[0]!;
      if (isFolderError(f)) throw new Error(f.error);
      return f.conversation;
    };

    it('还没处理的给全文；已处理的默认截并标出；full: true 全给', async () => {
      save(handled(11), process.env.ZHUPI_STATE_FILE!);
      serve([issue(11, LONG), issue(12, LONG)]);
      const byDefault = conv(await readAll('open', REF));
      expect(byDefault.map((c) => [c.id, c.answered, c.body === LONG, c.bodyTruncated === true]))
        .toEqual([[11, 'handled', false, true], [12, 'pending', true, false]]);
      const full = conv(await readAll('open', REF, { full: true }));
      expect(full.map((c) => [c.id, c.body === LONG, c.bodyTruncated === true])).toEqual([[11, true, false], [12, true, false]]);
    });
  });
});
