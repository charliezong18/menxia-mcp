import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  LEGACY_OUR_REPLIES,
  conversationEntriesOf,
  isOurReply,
  buildInlineThreads,
  classifyConversation,
  countsOf,
  isRoot,
  isFromDesk,
  reviewBodyById,
  quoteFromHunk,
  attentionOf,
  deskFallbackNotes,
  reviewSummaryNotes,
  preview,
  type RawInlineComment,
  type RawIssueComment,
  type RawReview, isDeskBody, isReadStateBody } from '../src/threads.js';

const here = dirname(fileURLToPath(import.meta.url));
const fx = <T>(name: string): T => JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf8')) as T;

// fixture 一律是真实 API dump，不许手写：根批注的 in_reply_to_id 是 key 缺失而非 null，
// 手编 fixture 会写成 null，实现写 === null 就能过测试而线上全错。
const pr17Comments = fx<RawInlineComment[]>('pr17-comments.json');
const pr17Reviews = fx<RawReview[]>('pr17-reviews.json');
const pr18Conv = fx<RawIssueComment[]>('pr18-issue-comments.json');

describe('fixture 本身的形状（这些断言在保护后面全部测试的前提）', () => {
  it('#17 是 4 条批注 3 个 review', () => {
    expect(pr17Comments).toHaveLength(4);
    expect(pr17Reviews).toHaveLength(3);
  });

  it('根批注的 in_reply_to_id 是 key 缺失，不是 null', () => {
    const roots = pr17Comments.filter((c) => !('in_reply_to_id' in c));
    expect(roots).toHaveLength(2);
  });

  it('line 实测全为 null，真值在 original_line', () => {
    expect(pr17Comments.every((c) => c.line == null)).toBe(true);
    expect(pr17Comments.every((c) => typeof c.original_line === 'number')).toBe(true);
  });
});

describe('作者判定：靠 review body，不靠 user.login', () => {
  it('门下呈上来的 review body 带「御笔朱批」', () => {
    const bodies = reviewBodyById(pr17Reviews);
    const desk = pr17Comments.filter((c) => isFromDesk(c, bodies));
    expect(desk).toHaveLength(2);
    expect(desk.every(isRoot)).toBe(true);
  });

  it('我方回话所属的 review body 是空的', () => {
    const bodies = reviewBodyById(pr17Reviews);
    const ours = pr17Comments.filter((c) => !isFromDesk(c, bodies));
    expect(ours).toHaveLength(2);
    expect(ours.every((c) => !isRoot(c))).toBe(true);
  });

  it('把作者字段全抹成同一个值，判定结果不变（证明没读 user.login）', () => {
    const wiped = JSON.parse(JSON.stringify(pr17Comments)) as (RawInlineComment & { user?: unknown })[];
    for (const c of wiped) c.user = { login: 'same-account' };
    const a = buildInlineThreads(pr17Comments, pr17Reviews);
    const b = buildInlineThreads(wiped, pr17Reviews);
    expect(b).toEqual(a);
  });

  it('review id 查不到时保守判为「非门下」', () => {
    const bodies = reviewBodyById(pr17Reviews);
    expect(isFromDesk({ ...pr17Comments[0]!, pull_request_review_id: 999999 }, bodies)).toBe(false);
    expect(isFromDesk({ ...pr17Comments[0]!, pull_request_review_id: null }, bodies)).toBe(false);
  });
});

describe('inline 串还原', () => {
  const threads = buildInlineThreads(pr17Comments, pr17Reviews);

  it('#17 得到 2 条他的根批注，各挂 1 条我方回话，全部已回', () => {
    expect(threads).toHaveLength(2);
    expect(threads.map((t) => t.replies.length)).toEqual([1, 1]);
    expect(threads.every((t) => t.answered)).toBe(true);
    expect(countsOf(threads, []).needsReply).toBe(0);
  });

  it('line 回退到 original_line，并标记 outdated', () => {
    expect(threads.map((t) => t.line)).toEqual([65, 92]);
    expect(threads.every((t) => t.outdated)).toBe(true);
  });

  it('引文剥掉了 diff 前缀', () => {
    for (const t of threads) {
      expect(t.quote.startsWith('+')).toBe(false);
      expect(t.quote.startsWith('-')).toBe(false);
    }
    expect(threads[0]!.quote).toContain('阶段 3');
  });

  it('没有回话的他的批注 → 未回', () => {
    const onlyRoots = pr17Comments.filter(isRoot);
    const t = buildInlineThreads(onlyRoots, pr17Reviews);
    expect(t).toHaveLength(2);
    expect(t.every((x) => !x.answered)).toBe(true);
    expect(countsOf(t, []).needsReply).toBe(2);
  });

  it('我方发的根批注：保留在输出里（防丢数据）但不计入待回', () => {
    const ourRoot: RawInlineComment = {
      ...pr17Comments[0]!,
      id: 111,
      pull_request_review_id: pr17Reviews.find((r) => !r.body)!.id,
    };
    delete (ourRoot as { in_reply_to_id?: unknown }).in_reply_to_id;
    const t = buildInlineThreads([...pr17Comments, ourRoot], pr17Reviews);
    // 第一轮代码评审指出：v1 只保留 desk 根，导致「我方发根批注、他在网页上回一句」时
    // 他那句话在输出里彻底不存在——那是丢数据不是计数错。所以现在保留，只是不计入未回。
    const mine = t.find((x) => x.id === 111)!;
    expect(mine).toBeTruthy();
    expect(mine.fromDesk).toBe(false);
    expect(mine.answered).toBe(true);
    expect(countsOf(t, []).needsReply).toBe(0);
  });

  it('我方根批注下面他的回话不会被丢掉', () => {
    const emptyReviewId = pr17Reviews.find((r) => !r.body)!.id;
    const ourRoot: RawInlineComment = { ...pr17Comments[0]!, id: 444, pull_request_review_id: emptyReviewId };
    delete (ourRoot as { in_reply_to_id?: unknown }).in_reply_to_id;
    const hisReply: RawInlineComment = { ...pr17Comments[2]!, id: 555, in_reply_to_id: 444, body: '这里我不同意' };
    const t = buildInlineThreads([ourRoot, hisReply], pr17Reviews);
    expect(JSON.stringify(t)).toContain('这里我不同意');
  });

  it('串再长也不会因为他在里面反驳就变成已回——他的反驳走的是新根批注', () => {
    // GitHub 把整串 reply 都指向根。若照 v1「有 reply 就算已回」，
    // 他在串里的反驳会让整串显示成已回。v2 靠作者判，反驳若来自门下则是新根。
    const deskReviewId = pr17Reviews.find((r) => /御笔朱批/.test(r.body ?? ''))!.id;
    const hisRebuttal: RawInlineComment = {
      ...pr17Comments[2]!,
      id: 222,
      pull_request_review_id: deskReviewId, // 来自门下
    };
    const t = buildInlineThreads([...pr17Comments, hisRebuttal], pr17Reviews);
    // 断言必须落在**这条反驳真正挂着的那个根**上。
    // 第一轮代码评审抓到：v1 断言在另一条串上，于是把 desk 守卫整行删掉测试依然全绿。
    const root = t.find((x) => x.id === hisRebuttal.in_reply_to_id)!;
    expect(root).toBeTruthy();
    // 他的反驳**保留在串里**（不丢数据），但因为串的最后一句是他说的，这条重新变成待回。
    expect(root.replies.map((r) => r.id)).toContain(222);
    expect(root.replies[root.replies.length - 1]!.fromDesk).toBe(true);
    expect(root.answered).toBe(false);
  });

  it('反向自验：把作者判定去掉，上面那条必然变红', () => {
    // 手工模拟「不看作者、有 reply 就算已回」的旧逻辑，确认它会得出错误答案。
    const deskReviewId = pr17Reviews.find((r) => /御笔朱批/.test(r.body ?? ''))!.id;
    const hisRebuttal: RawInlineComment = { ...pr17Comments[2]!, id: 222, pull_request_review_id: deskReviewId };
    const all = [...pr17Comments, hisRebuttal];
    const naive = all.filter((c) => !isRoot(c) && c.in_reply_to_id === hisRebuttal.in_reply_to_id);
    expect(naive.length).toBeGreaterThan(0); // 旧逻辑：「有 reply 就算已回」→ 判成已回
    const t = buildInlineThreads(all, pr17Reviews);
    const root = t.find((x) => x.id === hisRebuttal.in_reply_to_id)!;
    expect(root.answered).toBe(false); // 新逻辑：最后一句是他说的 → 待回
  });

  it('他反驳之后我方再回一句 → 重新变成已回', () => {
    const deskId = pr17Reviews.find((r) => /御笔朱批/.test(r.body ?? ''))!.id;
    const emptyId = pr17Reviews.find((r) => !r.body)!.id;
    const rootId = pr17Comments[1]!.id;
    const rebuttal: RawInlineComment = { ...pr17Comments[2]!, id: 301, in_reply_to_id: rootId, pull_request_review_id: deskId, created_at: '2026-07-29T10:00:00Z' };
    const ourReply: RawInlineComment = { ...pr17Comments[2]!, id: 302, in_reply_to_id: rootId, pull_request_review_id: emptyId, created_at: '2026-07-29T11:00:00Z' };
    const t = buildInlineThreads([...pr17Comments, rebuttal, ourReply], pr17Reviews);
    expect(t.find((x) => x.id === rootId)!.answered).toBe(true);
  });

  it('outdated 走生产分支（传 headSha）—— 变异测试盲区', () => {
    // 评审用变异测试证明：v1 的测试从不传 headSha，把 commit_id !== headSha 判反或写死常量，
    // 23 条测试全绿，而生产调用永远传 headSha。
    const sha = pr17Comments[0]!.commit_id!;
    const current: RawInlineComment = { ...pr17Comments[0]!, id: 900, line: 65, commit_id: sha };
    const stale: RawInlineComment = { ...pr17Comments[1]!, id: 901, line: null, commit_id: 'deadbeef' };
    const t = buildInlineThreads([current, stale], pr17Reviews, sha);
    expect(t.find((x) => x.id === 900)!.outdated).toBe(false);
    expect(t.find((x) => x.id === 901)!.outdated).toBe(true);
  });

  it('多条回话按时间排序（fixture 每串只有 1 条，是覆盖盲区）', () => {
    const rootId = pr17Comments[0]!.id;
    const empty = pr17Reviews.find((r) => !r.body)!.id;
    const later: RawInlineComment = { ...pr17Comments[2]!, id: 801, in_reply_to_id: rootId, created_at: '2026-07-29T10:00:00Z', pull_request_review_id: empty };
    const earlier: RawInlineComment = { ...pr17Comments[2]!, id: 802, in_reply_to_id: rootId, created_at: '2026-07-29T09:00:00Z', pull_request_review_id: empty };
    const t = buildInlineThreads([...pr17Comments, later, earlier], pr17Reviews);
    const root = t.find((x) => x.id === rootId)!;
    expect(root.replies.map((r) => r.id).slice(-2)).toEqual([802, 801]);
  });

  it('空输入不抛异常', () => {
    expect(buildInlineThreads([], [])).toEqual([]);
    expect(countsOf([], [])).toEqual({ needsReply: 0, unclear: 0 });
  });
});

describe('quoteFromHunk', () => {
  it('剥掉行首的 + - 空格', () => {
    expect(quoteFromHunk('@@ -1 +1 @@\n context\n+added')).toBe('added');
    expect(quoteFromHunk('@@ -1 +1 @@\n-removed')).toBe('removed');
    expect(quoteFromHunk('@@ -1 +1 @@\n plain')).toBe('plain');
  });

  it('末行是 no-newline 标记时取上一行', () => {
    expect(quoteFromHunk('@@ -1 +1 @@\n+real\n\\ No newline at end of file')).toBe('real');
  });

  it('多行划选取末尾 span 行', () => {
    expect(quoteFromHunk('@@ -1 +3 @@\n+a\n+b\n+c', 2)).toBe('b\nc');
  });

  it('多行划选要滤掉删除行 —— span 数的是新文件的行数', () => {
    // 评审实证：v1 直接取 hunk 末尾 span 行，在有删改的文件上会把已删除的旧文算进引文，
    // 同时漏掉真正被划中的首行。
    const hunk = '@@ -10,4 +10,4 @@\n ctx-line\n-old1\n-old2\n+new1\n+new2';
    expect(quoteFromHunk(hunk, 3)).toBe('ctx-line\nnew1\nnew2');
  });

  it('no-newline 标记出现在中间也要滤掉', () => {
    expect(quoteFromHunk('@@ -1,2 +1,2 @@\n-old\n\\ No newline at end of file\n+new', 2)).toBe('new');
  });

  it('span 超过可用行数时不越界', () => {
    expect(quoteFromHunk('@@ -1 +1 @@\n+only', 99)).toBe('only');
  });

  it('缺 hunk 返回空串而不是崩', () => {
    expect(quoteFromHunk(undefined)).toBe('');
    expect(quoteFromHunk(null)).toBe('');
    expect(quoteFromHunk('')).toBe('');
  });
});

describe('第二轮评审的三处修复', () => {
  it('LEFT 侧批注（锚在被删除的那一行）要引删除行，不能引后面的新增行', () => {
    // 评审实证：v2 无条件滤掉 '-'，于是「他批的正是那句被删掉的话」时，
    // 引文变成紧随其后的新增行——引了一句他根本没划的话，而且是静默的。
    const hunk = '@@ -10,3 +10,2 @@\n ctx\n-这行被删了，他就是在批这一行\n+新行';
    expect(quoteFromHunk(hunk, 1, 'LEFT')).toBe('这行被删了，他就是在批这一行');
    expect(quoteFromHunk(hunk, 1, 'RIGHT')).toBe('新行');
  });

  it('side=LEFT 从 payload 一路传到引文', () => {
    const c: RawInlineComment = {
      ...pr17Comments[0]!,
      id: 700,
      side: 'LEFT',
      diff_hunk: '@@ -1,2 +1,1 @@\n ctx\n-被删的原话\n+替换后的话',
    };
    const t = buildInlineThreads([c], pr17Reviews);
    expect(t[0]!.quote).toBe('被删的原话');
  });

  it('孤儿回话不再被静默丢弃', () => {
    // 根被删或分页截断时，reply 的 in_reply_to_id 指向不存在的 comment。
    // v2 只在 roots.map 里查 repliesByRoot，孤儿在输出里彻底不存在。
    const orphan: RawInlineComment = { ...pr17Comments[2]!, id: 990, in_reply_to_id: 123456789, body: '他的追问' };
    const t = buildInlineThreads([pr17Comments[0]!, orphan], pr17Reviews);
    expect(JSON.stringify(t)).toContain('他的追问');
    expect(t.find((x) => x.id === 990)?.orphan).toBe(true);
  });

  it('attention 带正文预览，且按时间倒序', () => {
    const roots = pr17Comments.filter(isRoot);
    const t = buildInlineThreads(roots, pr17Reviews);
    const a = attentionOf(t, classifyConversation(pr18Conv));
    expect(a.length).toBeGreaterThan(0);
    expect(a.every((x) => x.preview.length > 0)).toBe(true);
    expect(a.every((x, i) => i === 0 || a[i - 1]!.createdAt >= x.createdAt)).toBe(true);
  });

  it('preview 压平空白并截断到 80 字', () => {
    expect(preview('  多余   空白\n换行  ')).toBe('多余 空白 换行');
    expect(preview('x'.repeat(200))).toHaveLength(81);
  });
});

describe('第三轮评审：他不走门下的两条路（明早最可能踩的）', () => {
  const deskId = () => pr17Reviews.find((r) => /御笔朱批/.test(r.body ?? ''))!.id;
  const emptyId = () => pr17Reviews.find((r) => !r.body)!.id;

  it('menxia 降级把涂归塞进 review body —— 不能当没看见', () => {
    // menxia/src/ui.js:551：草稿写于旧版本或行号锚不到时，那些涂归不进 inline，
    // 被塞进 review body。全部降级时 review 里零条 comment，他写的东西只在 body 里。
    const fallback: RawReview = {
      id: 9001,
      body: '以下朱批锚定不到可批注行（或写于旧版本），并入总批：\n\n这段结论我不同意',
      submitted_at: '2026-07-29T10:00:00Z',
    };
    const notes = deskFallbackNotes([fallback, ...pr17Reviews]);
    expect(notes).toHaveLength(1);
    const conv = classifyConversation([], notes);
    expect(conv[0]!.fromDesk).toBe(true);
    expect(conv[0]!.body).toContain('这段结论我不同意');
    // 确定是他发的、没人接话 → 确定要回，不是「判不了」
    expect(countsOf([], conv).needsReply).toBe(1);
    expect(attentionOf([], conv)[0]!.why).toBe('no-reply');
  });

  it('只要有一条降级，整批成功锚上的批注也不能被判成我方', () => {
    // 降级时整个 review body 不再是「御笔朱批 · N 条」，
    // 于是这一批里**成功锚上的**批注会被判成非门下 → answered=true → 看不见。
    const mixed: RawReview = { id: 9002, body: '以下朱批锚定不到可批注行（或写于旧版本），并入总批：\n\nA' };
    const anchored: RawInlineComment = { ...pr17Comments[0]!, id: 9100, pull_request_review_id: 9002 };
    delete (anchored as { in_reply_to_id?: unknown }).in_reply_to_id;
    const t = buildInlineThreads([anchored], [mixed]);
    expect(t[0]!.fromDesk).toBe(true);
    expect(t[0]!.answered).toBe(false);
    expect(countsOf(t, []).needsReply).toBe(1);
  });

  it('他从 GitHub 网页在串里回一句 —— 不能让串变得更安静', () => {
    // 最坏的一种错：他一开口，串反而变成已回，工具比他不说话时更安静。
    // 他的网页回话与我方回话完全同形（都是空 body review），所以只能标「判不了」。
    const root = pr17Comments.filter(isRoot)[0]!;
    const hisWebReply: RawInlineComment = {
      ...pr17Comments[2]!, id: 9200, in_reply_to_id: root.id,
      pull_request_review_id: emptyId(), body: '不对，我说的是第二段',
    };
    const t = buildInlineThreads([root, hisWebReply], pr17Reviews);
    const c = countsOf(t, []);
    expect(c.needsReply + c.unclear).toBeGreaterThan(0); // 绝不能两个都是 0
    const a = attentionOf(t, []);
    expect(a).toHaveLength(1);
    expect(a[0]!.why).toBe('reply-author-unclear');
    // 预览取最后一条回话，让人一眼分辨是我方的「已改」还是他的「不对」
    expect(a[0]!.preview).toContain('不对，我说的是第二段');
  });

  it('#17 真数据：早就回完的折应该**干净**，不是永久挂在 unclear', () => {
    // 上一版这里断言 unclear === 2 —— 那是把旧的多报当成了期望行为。
    // #17 那两条回话在逐条核过的存量表里，所以现在是确定已回。
    const t = buildInlineThreads(pr17Comments, pr17Reviews);
    expect(countsOf(t, [])).toEqual({ needsReply: 0, unclear: 0 });
    expect(attentionOf(t, [])).toEqual([]);
    // 但**批注本身一条都不能少** —— 干净是因为判定确定了，不是因为数据被丢了
    expect(t).toHaveLength(2);
    expect(t.every((x) => x.replies.length === 1 && x.replies[0]!.ours === true)).toBe(true);
  });

  it('降级 review 与普通判按时间混排', () => {
    const note: RawReview = {
      id: 9003, body: '以下朱批锚定不到可批注行（或写于旧版本），并入总批：\n\n晚说的',
      submitted_at: '2026-07-29T23:00:00Z',
    };
    const conv = classifyConversation(pr18Conv, deskFallbackNotes([note]));
    expect(conv[conv.length - 1]!.body).toContain('晚说的');
    expect(conv[conv.length - 1]!.answered).toBe('pending');
  });
});

describe('判的 answered 改用本地记录（review#29）', () => {
  const mk = (id: number, body: string, at: string): RawIssueComment => ({ id, body, created_at: at, user: null });
  const three = [
    mk(1, '第一条', '2026-07-29T10:00:00Z'),
    mk(2, '第二条', '2026-07-29T11:00:00Z'),
    mk(3, '第三条', '2026-07-29T12:00:00Z'),
  ];

  it('没记过 → 全部 pending。**他连发三条不会互相清掉**（这是位置推断的漏报洞）', () => {
    const conv = classifyConversation(three);
    expect(conv.map((c) => c.answered)).toEqual(['pending', 'pending', 'pending']);
    expect(countsOf([], conv).needsReply).toBe(3);
  });

  it('位置推断的旧行为已经不存在 —— 非末条不再被判成已答', () => {
    // 旧规则：i < len-1 → inferred（已答）。他连发三条，前两条被静默清掉。
    const conv = classifyConversation(three);
    expect(conv[0]!.answered).not.toBe('handled');
    expect(conv[1]!.answered).not.toBe('handled');
  });

  it('记过的变 handled，且不进 needsReply / attention', () => {
    const conv = classifyConversation(three, [], new Set([1, 2]));
    expect(conv.map((c) => c.answered)).toEqual(['handled', 'handled', 'pending']);
    expect(countsOf([], conv).needsReply).toBe(1);
    expect(attentionOf([], conv).map((a) => a.id)).toEqual([3]);
  });

  it('全记过 → 干净', () => {
    const conv = classifyConversation(three, [], new Set([1, 2, 3]));
    expect(countsOf([], conv).needsReply).toBe(0);
    expect(attentionOf([], conv)).toEqual([]);
  });

  it('answered 只有 handled / pending 两值，不再出现 inferred / unknown', () => {
    for (const h of [new Set<number>(), new Set([2])]) {
      for (const c of classifyConversation(three, [], h)) {
        expect(['handled', 'pending']).toContain(c.answered);
      }
    }
  });

  it('降级并入判的涂归同样受记录管', () => {
    const note: RawReview = { id: 900, body: '以下朱批锚定不到可批注行（或写于旧版本），并入总批：\n\nA', submitted_at: '2026-07-29T13:00:00Z' };
    const notes = deskFallbackNotes([note]);
    expect(classifyConversation([], notes)[0]!.answered).toBe('pending');
    expect(classifyConversation([], notes, new Set([900]))[0]!.answered).toBe('handled');
  });

  it('counts 里已经没有 hasFollowUp（它数的是坏掉的推断的产物）', () => {
    expect(countsOf([], classifyConversation(three))).not.toHaveProperty('hasFollowUp');
  });
});

// 他在 GitHub 网页上提交 review 时写的小结（不是从门下发出的）只存在于 review 的正文里。
// 这段话也是他的话：要进会话区、原话不改、和别的判一样等着处理。
describe('GitHub 网页上提交 review 时写的小结：进会话区，一个字不改', () => {
  const AT = '2026-12-25T09:00:00Z';
  const SUMMARY = '整体可以，但第三节的预算数字不对，改完再给我看。';
  const web = (id: number, body: string, extra: Partial<RawReview> = {}): RawReview =>
    ({ id, body, submitted_at: AT, state: 'COMMENTED', user: { login: 'o' }, ...extra });

  it('小结 → 一条 pending 的判，正文是原话，标 fromReview', () => {
    const notes = reviewSummaryNotes([web(501, SUMMARY)]);
    const conv = classifyConversation([], [], new Set(), notes);
    expect(conv).toHaveLength(1);
    expect(conv[0]).toMatchObject({ id: 501, body: SUMMARY, author: 'o', createdAt: AT, answered: 'pending', fromReview: true, fromDesk: false });
    expect(countsOf([], conv).needsReply).toBe(1);
    expect(attentionOf([], conv)[0]).toMatchObject({ kind: 'conversation', id: 501, why: 'no-reply', preview: SUMMARY });
  });

  it('记过已处理 → handled；会话区原有的判不带 fromReview', () => {
    const notes = reviewSummaryNotes([web(501, SUMMARY)]);
    const issue: RawIssueComment = { id: 7, body: '另一条判', created_at: '2026-12-25T08:00:00Z', user: { login: 'o' } };
    const conv = classifyConversation([issue], [], new Set([501]), notes);
    expect(conv.map((c) => [c.id, c.answered, c.fromReview === true])).toEqual([[7, 'pending', false], [501, 'handled', true]]);
  });

  it('不带他的话的 review 不变成判：空正文、阅读台的固定正文（新旧两种写法）、还没提交的草稿', () => {
    expect(reviewSummaryNotes([
      web(1, ''),
      { id: 2, body: null, submitted_at: AT },
      web(3, '门下 · 3 条'),
      web(4, '御笔朱批 · 2 条'),
      web(5, '写到一半的草稿', { state: 'PENDING', submitted_at: null }),
    ])).toEqual([]);
    // 真实数据：#17 的三条 review（两条空、一条固定正文）一条都不是小结
    expect(reviewSummaryNotes(pr17Reviews)).toEqual([]);
  });

  it('阅读台并入判的降级涂归只走原来那条路，不出现两次', () => {
    const fallback = web(9001, '以下涂归锚定不到可批注行（或写于旧版本），并入判：\n\n这段结论我不同意');
    expect(reviewSummaryNotes([fallback])).toEqual([]);
    expect(deskFallbackNotes([fallback])).toHaveLength(1);
  });

  it('正文只是以「门下」开头、不是那句固定正文 → 是他的话，照样进来', () => {
    const body = '门下这一版的结论我不同意，理由写在第二节旁边了。';
    expect(reviewSummaryNotes([web(502, body)]).map((n) => n.body)).toEqual([body]);
  });
});

describe('`**回话**` 前缀：把「判不了」变成「确定」（第一轮评审）', () => {
  // 我在 skill 里写过「不盖前缀 list_folders 就分不出」——而当时**没有任何代码读它**。
  // 那句因果是编的。这里是它的兑现处。
  // 日期必须晚于 REPLY_MARK_SINCE，否则走回溯判据（那条另有一组测试）
  const root = (id: number): RawInlineComment => ({
    id, path: 'docs/a.md', body: '这段太绕', created_at: '2026-08-01T10:00:00Z',
    line: 3, diff_hunk: '@@ -1,2 +1,2 @@\n 这段太绕', pull_request_review_id: 900,
  });
  const reply = (id: number, body: string, at = '2026-08-01T11:00:00Z'): RawInlineComment => ({
    id, path: 'docs/a.md', body, created_at: at,
    in_reply_to_id: 1, diff_hunk: '', pull_request_review_id: 901,
  });
  // 900 是门下发的（review body 带 marker）；901 是 /replies 自动建的空 body review——
  // 他从 GitHub 网页在串里回话产生的也是空 body，两者完全同形。
  const reviews: RawReview[] = [
    { id: 900, body: '御笔朱批 · 1 条', submitted_at: '2026-08-01T10:00:00Z' },
    { id: 901, body: '', submitted_at: '2026-08-01T11:00:00Z' },
  ];

  it('isOurReply 只认首行的加粗前缀', () => {
    expect(isOurReply('**回话**\n\n改了')).toBe(true);
    expect(isOurReply('**回话** 改了')).toBe(true);   // 同行写法（门下上不重复）
    expect(isOurReply('  **回话** 改了')).toBe(true);
    expect(isOurReply('改了。**回话**')).toBe(false);
    expect(isOurReply('回话：改了')).toBe(false);
    expect(isOurReply('')).toBe(false);
  });

  it('盖了前缀 → 这串**确定**已回，不再进 unclear', () => {
    const t = buildInlineThreads([root(1), reply(2, '**回话**\n\n采纳，已改')], reviews);
    expect(t[0]!.replies[0]!.ours).toBe(true);
    expect(t[0]!.answered).toBe(true);
    expect(countsOf(t, [])).toEqual({ needsReply: 0, unclear: 0 });
    expect(attentionOf(t, [])).toEqual([]);
  });

  it('没盖前缀 → 仍然判不了，照旧进 unclear + attention', () => {
    const t = buildInlineThreads([root(1), reply(2, '采纳，已改')], reviews);
    expect(t[0]!.replies[0]!.ours).toBe(false);
    expect(countsOf(t, [])).toEqual({ needsReply: 0, unclear: 1 });
    expect(attentionOf(t, [])[0]!.why).toBe('reply-author-unclear');
  });

  it('**他在我方回话之后又追一句（没前缀）→ 必须回到 unclear**，不能因为前面盖过就当已回', () => {
    const t = buildInlineThreads(
      [root(1), reply(2, '**回话**\n\n采纳，已改'), reply(3, '不对，我说的是第二段')],
      reviews,
    );
    expect(countsOf(t, []).unclear).toBe(1);
    // 预览取最后一条，好让人一眼看出那不是我方的话
    expect(attentionOf(t, [])[0]!.preview).toContain('我说的是第二段');
  });

  it('判带 updatedAt，供 mark_handled 记水位', () => {
    const c: RawIssueComment = {
      id: 5, body: '看看', created_at: '2026-07-29T10:00:00Z', updated_at: '2026-07-29T18:00:00Z',
    };
    expect(classifyConversation([c])[0]!.updatedAt).toBe('2026-07-29T18:00:00Z');
    // 没有 updated_at 时退回 created_at，不能是 undefined（会让水位比较永远为真）
    expect(classifyConversation([{ ...c, updated_at: undefined }])[0]!.updatedAt).toBe('2026-07-29T10:00:00Z');
  });
});

describe('conversationEntriesOf：水位必须取 updated_at（第二轮评审的接缝）', () => {
  // 这个接缝上一版没有测试：把它改成 created_at 之后 175 条全绿，
  // 而真数据上「他编辑过的判」立刻被吞回 handled —— 原漏报复现。
  it('有 updated_at 就用它', () => {
    expect(conversationEntriesOf([
      { id: 1, body: 'x', created_at: '2026-07-29T10:00:00Z', updated_at: '2026-07-29T20:00:00Z' },
    ])).toEqual([{ id: 1, updatedAt: '2026-07-29T20:00:00Z' }]);
  });

  it('没有就退回 created_at，不能是 undefined（会让水位比较永远为真）', () => {
    for (const at of [undefined, null]) {
      expect(conversationEntriesOf([
        { id: 1, body: 'x', created_at: '2026-07-29T10:00:00Z', updated_at: at },
      ])).toEqual([{ id: 1, updatedAt: '2026-07-29T10:00:00Z' }]);
    }
  });
});

describe('存量回话靠逐条核过的 id 表认领（第三轮评审）', () => {
  // 不认领的话 #17/#22 这些早就回完的折永久卡在 unclear（19 条 attention 里 13 条噪音）。
  // 但**不能用「早于某日期就算我方」** —— 那条规则的推广范围超出了被核实的范围，
  // 他若在那之前从网页在串里回过话就会被静默认成我方（漏报）。
  const LEGACY = [...LEGACY_OUR_REPLIES][0]!;

  it('表里的 id → 认成我方', () => {
    expect(isOurReply('采纳，已改', LEGACY)).toBe(true);
  });

  it('表外的 id 没盖前缀 → 仍然判不了。**认领不能推广**', () => {
    expect(isOurReply('采纳，已改', 9999999999)).toBe(false);
    expect(isOurReply('采纳，已改')).toBe(false);
  });

  it('表是有限集，不是日期区间 —— 同一天的别的 id 不沾光', () => {
    expect(isOurReply('采纳，已改', LEGACY + 1)).toBe(false);
  });

  it('盖了前缀的照旧认，与表无关', () => {
    expect(isOurReply('**回话** 已改', 9999999999)).toBe(true);
  });

  it('串级别：存量回话让 unclear 归零，他后来又追一句就回到 unclear', () => {
    const at = '2026-07-28T07:00:00Z';
    const rt: RawInlineComment = {
      id: 1, path: 'a.md', body: '这段太绕', created_at: at,
      line: 3, diff_hunk: '@@ -1,2 +1,2 @@\n 这段太绕', pull_request_review_id: 900,
    };
    const old: RawInlineComment = { id: LEGACY, path: 'a.md', body: '采纳，已改', created_at: at, in_reply_to_id: 1, diff_hunk: '', pull_request_review_id: 901 };
    const his: RawInlineComment = { id: 777, path: 'a.md', body: '不对，我说的是第二段', created_at: '2026-08-01T10:00:00Z', in_reply_to_id: 1, diff_hunk: '', pull_request_review_id: 902 };
    const revs: RawReview[] = [
      { id: 900, body: '御笔朱批 · 1 条', submitted_at: at },
      { id: 901, body: '', submitted_at: at },
      { id: 902, body: '', submitted_at: '2026-08-01T10:00:00Z' },
    ];
    expect(countsOf(buildInlineThreads([rt, old], revs), [])).toEqual({ needsReply: 0, unclear: 0 });
    expect(countsOf(buildInlineThreads([rt, old, his], revs), []).unclear).toBe(1);
  });
});

describe('台标新旧并存（2026-07-31 改名，历史折永不重写）', () => {
  it('DESK_MARK 认新串「门下 · N 条」', () => {
    expect(isDeskBody('门下 · 4 条')).toBe(true);
  });
  it('DESK_MARK 仍认旧串「御笔朱批 · N 条」—— #1–#52 的 review body 里躺的是它', () => {
    expect(isDeskBody('御笔朱批 · 4 条')).toBe(true);
  });
  it('降级串也新旧都认', () => {
    expect(isDeskBody('以下涂归锚定不到可批注行（或写于旧版本），并入判：')).toBe(true);
    expect(isDeskBody('以下朱批锚定不到可批注行（或写于旧版本），并入总批：')).toBe(true);
  });
  it('不相干的 review body 不算台标', () => {
    expect(isDeskBody('LGTM')).toBe(false);
  });
});

describe('续读标记不是判（menxia M2 离线包）—— 剔在 classifyConversation 入口', () => {
  const mk = (id: number, body: string, at: string): RawIssueComment => ({ id, body, created_at: at, user: null });
  const RS = '<!-- menxia-readstate {"device":"iPhone","docPath":"docs/foo.md","anchor":"h2-三","time":"2026-08-12T00:00:00Z"} -->';

  it('isReadStateBody 认标记，且注释前的前导空白/换行不影响', () => {
    expect(isReadStateBody(RS)).toBe(true);
    expect(isReadStateBody('\n\n' + RS)).toBe(true);
    expect(isReadStateBody('<!--menxia-readstate-->')).toBe(true);
  });

  it('普通判、以及正文中间恰好含该串的判，都不误判成标记', () => {
    expect(isReadStateBody('这段读到一半，menxia-readstate 是个好设计')).toBe(false);
    expect(isReadStateBody('LGTM')).toBe(false);
    expect(isReadStateBody('')).toBe(false);
  });

  it('混在会话区里的续读标记被剔掉：不进 conversation、不计入 needsReply', () => {
    const items = [
      mk(1, '第一条真判', '2026-08-10T10:00:00Z'),
      mk(999, RS, '2026-08-12T10:00:00Z'),
      mk(2, '第二条真判', '2026-08-11T10:00:00Z'),
    ];
    const conv = classifyConversation(items);
    expect(conv.map((c) => c.id).sort()).toEqual([1, 2]);
    expect(conv.find((c) => c.id === 999)).toBeUndefined();
    // 头号回归：标记反复 PATCH 也不该变成清不掉的假待办。
    expect(countsOf([], conv).needsReply).toBe(2);
  });

  it('attention 也不含续读标记（counts/attention 是同一入口的下游）', () => {
    const items = [mk(999, RS, '2026-08-12T10:00:00Z')];
    const conv = classifyConversation(items);
    expect(conv).toEqual([]);
    expect(attentionOf([], conv)).toEqual([]);
  });

  it('降级并入判（deskNotes）永不是续读标记，故不受影响', () => {
    const notes: RawIssueComment[] = [
      { id: 900, body: '以下涂归锚定不到可批注行（或写于旧版本），并入判：真涂归', created_at: '2026-08-12T09:00:00Z', user: null },
    ];
    const conv = classifyConversation([], notes);
    expect(conv.map((c) => c.id)).toEqual([900]);
  });
});
