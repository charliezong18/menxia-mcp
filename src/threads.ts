// 纯逻辑：原始 GitHub payload → 批注串 + 作者判定 + answered。
// 无 IO、无网络 import。这是 Phase 1 唯一「写错了不报错、只是答案悄悄不对」的模块。
//
// 作者判定的依据见 design §3.0：
//   menxia 提交批注走 POST /pulls/{n}/reviews，review body 固定为「门下 · N 条」；
//   agent 回话走 /comments/{id}/replies，GitHub 为它自动建一个 body 为空的 review。
//   而 menxia 没有任何发 reply 的代码路径。
// 所以 pull_request_review_id 回查 review body 即可判作者，且追溯有效。

// 新旧两种都认，**永久**：2026-07-31 阅读台把这串从「御笔朱批 · N 条」改成「门下 · N 条」，
// 而 #1–#52 那批历史折的 review body 里躺的仍是旧串，且永远不会被重写。
// 只认一种 = 要么认不出新批注，要么认不出历史批注（fromDesk 静默变 false，他的话就没人当他的了）。
export const DESK_MARK = /^(门下|御笔朱批)/;

/**
 * menxia 的降级路径（menxia/src/ui.js:545-553）：草稿写于旧版本（`stale = d.ref !== ref`）
 * 或行号锚不到可批注行时，那些涂归**不进 inline，被塞进 review body**，前缀是这一句。
 *
 * 两个后果，都严重且静默：
 *   ① 只要有一条降级，整个 review body 就不再是「门下 · N 条」——
 *      这一批里**成功锚上的**批注会被判成非门下 → answered=true → 看不见；
 *   ② 若全部降级，review 里零条 comment，他写的东西只存在于 body 里 → 工具直接说「这折没事」。
 * 而「隔夜草稿 + agent 推过改版」正是最常见的形态。
 */
// 同上，新旧并存：旧串是「以下朱批锚定不到可批注行」。
export const DESK_FALLBACK_MARK = /^以下(涂归|朱批)锚定不到可批注行/;

export const isDeskBody = (body: string): boolean => DESK_MARK.test(body) || DESK_FALLBACK_MARK.test(body);

/**
 * 续读位置标记（menxia M2 离线包）。阅读台每折存一条会话区 comment 记「读到哪」，
 * 正文以这个 HTML 注释打头（`<!-- menxia-readstate {json} -->`），PATCH 编辑同一条、零 commit。
 *
 * 它**不是判**，是机器状态。不滤掉的后果与 OUR_REPLY_MARK 同族但更糟：它由阅读台
 * 自动写、且会被反复 PATCH（updated_at 一直刷新），于是每次 read_comments 都把它算成
 * 一条崭新的 pending 判 —— 一条**清不掉的假待办**（mark_handled 记的水位一 PATCH 就失效）。
 * 所以在 classifyConversation 入口就把它剔掉，counts/attention 是它的下游、随之干净。
 *
 * 认得**宽松**：注释前可能有前导空白/BOM；只要一条 comment 以这个注释打头就算状态标记。
 */
export const READSTATE_MARK = /^\s*<!--\s*menxia-readstate\b/;
export const isReadStateBody = (body: string): boolean => READSTATE_MARK.test(body ?? '');

// —— 原始形状（只声明真正用到的字段，故意不引 Octokit 类型，保持本模块可脱离网络测试）——

export interface RawReview {
  id: number;
  body?: string | null;
  submitted_at?: string | null;
  /** `PENDING` = 还没提交的草稿；其余状态都是提交过的 */
  state?: string | null;
  user?: { login?: string } | null;
}

export interface RawInlineComment {
  id: number;
  pull_request_review_id?: number | null;
  /** 根批注**没有这个 key**（实测 #17 四条里两条缺失），不是 null。用 == null 兜住两者。 */
  in_reply_to_id?: number | null;
  path: string;
  line?: number | null;
  original_line?: number | null;
  start_line?: number | null;
  original_start_line?: number | null;
  diff_hunk?: string | null;
  /** LEFT = 批注锚在被删除的那一行上；RIGHT/缺省 = 锚在新文件上 */
  side?: string | null;
  original_side?: string | null;
  body: string;
  created_at: string;
  commit_id?: string | null;
}

export interface RawIssueComment {
  id: number;
  body: string;
  created_at: string;
  /** 服务端最后修改时间。**必须取**：他原地编辑判时 id 不变，只有这个字段会动。 */
  updated_at?: string | null;
  user?: { login?: string } | null;
}

// —— 输出形状 ——

export interface InlineReply {
  id: number;
  body: string;
  createdAt: string;
  /** 这句是不是他从门下说的（true = 他的反驳/追问，不是我方回话） */
  fromDesk: boolean;
  /** true = 确定是我方回的（盖了 `**回话**` 前缀） */
  ours?: boolean;
}

export interface InlineThread {
  id: number;
  path: string;
  /** 批注后若推了改版，GitHub 对 outdated 批注返回 line: null，此时回退 original_line */
  line: number | null;
  startLine: number | null;
  /** 是不是从门下呈上来的（= 他的批注）。false 表示这条根批注是我方自己发的。 */
  fromDesk: boolean;
  outdated: boolean;
  quote: string;
  body: string;
  createdAt: string;
  replies: InlineReply[];
  /** 它的根批注不在结果里（被删或被截断）。形状怪，但总比整条消失强。 */
  orphan?: boolean;
  answered: boolean;
}

/**
 * `handled` = 我方记过「已处理」（本地记录，见 processed.ts）
 * `pending` = 没记过 → 要处理
 *
 * v3 之前这里是 `inferred | unknown` 的位置推断（`i < len-1 → inferred`）。
 * 那个推断成立的前提是「会话区是双方 channel」——agent 不再发折级小结之后
 * 它变成单方收件箱，「后面还有话」只意味着 Charlie 又说了一句，
 * 于是**他连发两条判，前一条会被静默判成已答**（漏报）。所以换成本地记录，不再猜。
 */
export type ConversationVerdict = 'handled' | 'pending';

export interface ConversationItem {
  id: number;
  body: string;
  author: string | null;
  createdAt: string;
  /** true = 确定是他发的（menxia 降级并入判的涂归） */
  fromDesk?: boolean;
  /** true = 这条是 GitHub 网页上提交 review 时写的小结（`id` 是 review 的 id），不是会话区的 comment */
  fromReview?: boolean;
  /** handled = 我方记过已处理；pending = 要处理。不再是推断。 */
  answered: ConversationVerdict;
  /** 服务端最后修改时间，`mark_handled` 要拿它记水位 */
  updatedAt: string;
  /**
   * true = body 只给了开头（只会出现在**已处理过**的超长判上；pending 和 fromDesk 的永远是全文）。
   * 要全文：`read_comments` 加 `full: true`
   */
  bodyTruncated?: boolean;
  /** 原始长度，配 bodyTruncated 一起给 */
  bodyLength?: number;
}

export interface Counts {
  /**
   * 要处理：他发的、没有我方回话的 inline 批注 + 没记过已处理的判。
   *
   * **判那一半会多报**：共用同一个 GitHub 账号，agent 历史上发的判也算在里面，
   * API 分不出来。别写「确定」——第一轮评审指出描述这么写会让模型跳过判断。
   * 多报只是让人多看几条（attention 带正文预览），比漏报便宜得多。
   */
  needsReply: number;
  /** 判不了：inline 串里最后一句的作者判不出（他可能从 GitHub 网页回的） */
  unclear: number;
}

/**
 * 需要人看一眼的东西，带正文预览。
 *
 * 存在的理由（第二轮可用性评审）：光给数字答不了「哪些折在等我」。
 * 实测 #9 的 counts 是 0/1/0，而那条 unknown 的正文是「文档是不是有点旧了。」——
 * 他发的、没人回过的真问题。数字全 0，模型看到就跳过了。
 * 把预览带上，一眼就能判，不用再调一次 read_comments。
 */
export interface AttentionItem {
  kind: 'inline' | 'conversation';
  id: number;
  preview: string;
  createdAt: string;
  why: 'no-reply' | 'last-word-unclear' | 'reply-author-unclear';
}

const PREVIEW_LEN = 80;
export const preview = (s: string): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_LEN ? `${flat.slice(0, PREVIEW_LEN)}…` : flat;
};

// —— 作者判定 ——

export function reviewBodyById(reviews: RawReview[]): Map<number, string> {
  const m = new Map<number, string>();
  for (const r of reviews) m.set(r.id, r.body ?? '');
  return m;
}

/** 这条 inline comment 是不是从门下呈上来的（= Charlie 的批注）。 */
export function isFromDesk(c: RawInlineComment, bodies: Map<number, string>): boolean {
  const rid = c.pull_request_review_id;
  if (rid == null) return false;
  return isDeskBody(bodies.get(rid) ?? '');
}

/**
 * 被 menxia 降级塞进 review body 的涂归。menxia 自己的说法就是「并入判」，
 * 所以按判处理——而且这类**确定是他发的**（带 menxia 的前缀），作者不用猜。
 */
export function deskFallbackNotes(reviews: RawReview[]): RawIssueComment[] {
  return reviews
    .filter((r) => DESK_FALLBACK_MARK.test(r.body ?? ''))
    .map((r) => ({
      id: r.id,
      // 整条模板都剥掉，不只是开头那截。第三轮评审实测残留的
      // 「（或写于旧版本），并入判：」占 preview 前 80 字的 41%，
      // 而 preview 是 seed 决策唯一的依据面。
      body: (r.body ?? '')
        .replace(/^以下(?:涂归|朱批)锚定不到可批注行（或写于旧版本）[，,]\s*并入(?:判|总批)[：:]\s*/, '（涂归锚不到行，menxia 并入判）\n\n')
        .replace(DESK_FALLBACK_MARK, '（涂归锚不到行，menxia 并入判）'),
      created_at: r.submitted_at ?? '',
      user: null,
    }));
}

/** 阅读台给一批 inline 批注配的固定正文：整条只有这一句（新旧两种写法），里面没有他的话。 */
export const DESK_COUNT_BODY = /^\s*(?:门下|御笔朱批)\s*·\s*\d+\s*条\s*$/;

/**
 * 他在 GitHub 网页上提交 review 时写的小结（「Review changes」那一栏，不是从门下发出的）。
 * 这段话只存在于 review 的正文里 —— inline 批注和会话区两个接口都不带它，
 * 所以和降级涂归一样从 reviews 里捞出来，按判处理：原话一字不改。
 *
 * 不带他的话的 review 不算：正文为空（GitHub 给每次回话自动建的）、阅读台的固定正文
 * （`DESK_COUNT_BODY`）、还没提交的草稿（`PENDING`）。降级涂归归 `deskFallbackNotes`，这里不重复取。
 * 正文只是以「门下」开头、但不是那句固定正文的，是他的话，照取。
 * 作者判不了（与会话区的判同理，共用账号），所以不标 fromDesk。
 */
export function reviewSummaryNotes(reviews: RawReview[]): RawIssueComment[] {
  return reviews
    .filter((r) => {
      const body = r.body ?? '';
      return body.trim() !== '' && r.state !== 'PENDING' && !DESK_FALLBACK_MARK.test(body) && !DESK_COUNT_BODY.test(body);
    })
    .map((r) => ({ id: r.id, body: r.body ?? '', created_at: r.submitted_at ?? '', user: r.user ?? null }));
}

/**
 * 我方 inline 回话的前缀（review-loop skill 硬约定③）。
 *
 * 为什么需要它：我的回话走 `/replies`，GitHub 给它自动建的 review **body 为空**；
 * 他从 GitHub 网页在串里回一句，产生的也是空 body review。**两者在 API 里完全同形**，
 * 于是「这串我回过了」和「他又追了一句」分不开，只能一律扔进 unclear。
 * 盖上这个可见前缀，我方回话就变成**确定**的了。
 *
 * 第一轮评审抓到：我在 skill 里写了「不盖前缀 list_folders 就分不出」，
 * 而当时**没有任何代码读它**——那句因果是编的。这里把它补成真的。
 */
export const OUR_REPLY_MARK = /^\s*\*\*回话\*\*/;

/**
 * 前缀约定生效前就存在的回话，**逐条核过是 agent 发的**。
 *
 * 为什么要有这张表：这 12 条一条没盖前缀，不认领的话 #17 / #22 这些
 * **早就回完的折**会永久卡在 `unclear` —— 第三轮评审实测 19 条 attention 里
 * 13 条是 agent 自己已交付的回话（68% 噪音）。
 *
 * 为什么是写死的 id、不是「早于某个日期就算我方」：
 * 那条日期规则的**推广范围超出了被核实的范围** —— 他若在那之前从 GitHub 网页
 * 直接在串里回过话，会被静默认成我方 → 漏报，正是本项目最贵的失效。
 * 前一轮评审专门写了一条测试防它，我的日期版把那条测试打破了，这就是信号。
 *
 * 这 12 条怎么核的（2026-07-30）：① menxia 源码里**没有回复 inline 串的 UI**
 * （写口只有 submitReview / createIssueComment / mergePR / markReady）；
 * ② 12 条回话与 12 条空 body review 一一对应，全部出自 agent 的 `/replies` 调用；
 * ③ 时间戳成组聚在 1–2 秒内，是脚本循环的指纹，不是人手打的。
 *
 * 表里没有的一律按前缀判。id 将来失效的后果是那条回到 `unclear`（多报，良性）。
 */
export const LEGACY_OUR_REPLIES: ReadonlySet<number> = new Set([
  3663477742, 3663477853, 3663477960, 3663479857, 3663479949, 3663480028,
  3669695088, 3669696762, 3676795050, 3676795419, 3676795643, 3676795842,
]);

/**
 * 确定是我方回的。两条判据：
 * ① 盖了 `**回话**` 前缀（约定生效后的正路）
 * ② 在上面那张逐条核过的存量表里
 * 都不满足 = **判不了**，不是「他的」。
 */
export const isOurReply = (body: string, id?: number): boolean =>
  OUR_REPLY_MARK.test(body ?? '') || (id != null && LEGACY_OUR_REPLIES.has(id));

/** 根批注：in_reply_to_id 缺失或为 null。**不能写 === null**，实测该 key 会整个缺失。 */
export const isRoot = (c: RawInlineComment): boolean => c.in_reply_to_id == null;

// —— 引文 ——

const NO_NEWLINE = '\\ No newline at end of file';

/**
 * 从 diff_hunk 取被锚定的原文。
 * hunk 每行行首带 diff 标记（' ' / '+' / '-'），必须剥掉，否则引文会以 '+' 开头。
 * span > 1 用于多行划选。
 */
export function quoteFromHunk(hunk: string | null | undefined, span = 1, side: 'LEFT' | 'RIGHT' = 'RIGHT'): string {
  if (!hunk) return '';
  let lines = hunk.split('\n');
  // no-newline 标记要**全部**过滤，不只是末行——它出现在中间时会被当正文混进引文。
  lines = lines.filter((l) => l.trim() !== NO_NEWLINE);
  if (lines[0]?.startsWith('@@')) lines = lines.slice(1);
  // 取哪一侧由 side 决定：
  //   RIGHT（默认）= 锚在新文件上 → 留上下文行与新增行，滤掉 '-'
  //   LEFT          = 锚在**被删除的那一行**上 → 留上下文行与删除行，滤掉 '+'
  // 第二轮评审抓到：v2 无条件滤 '-'，于是「他批的正是那句被删掉的话」时，
  // 引文会变成紧随其后的新增行——引了一句他根本没划的话，而且是静默的。
  const drop = side === 'LEFT' ? '+' : '-';
  const picked = lines.filter((l) => l.length === 0 || l[0] !== drop);
  const pool = picked.length > 0 ? picked : lines;
  if (pool.length === 0) return '';
  const take = Math.max(1, Math.min(span, pool.length));
  return pool
    .slice(pool.length - take)
    .map((l) => (l.length > 0 && (l[0] === '+' || l[0] === '-' || l[0] === ' ') ? l.slice(1) : l))
    .join('\n');
}

// —— 串还原 ——

export function buildInlineThreads(
  comments: RawInlineComment[],
  reviews: RawReview[],
  headSha?: string | null,
): InlineThread[] {
  const bodies = reviewBodyById(reviews);
  // **所有**根批注都建串，不只是门下来的。
  // v1 只保留 desk 根，导致「我方发了根批注、他在网页/手机上回了一句」时，
  // 他那句话在输出里彻底不存在——那是丢数据，不只是计数错（评审实证）。
  const roots = comments.filter(isRoot);

  const repliesByRoot = new Map<number, RawInlineComment[]>();
  for (const c of comments) {
    if (isRoot(c)) continue;
    const rootId = c.in_reply_to_id;
    if (rootId == null) continue;
    const arr = repliesByRoot.get(rootId) ?? [];
    arr.push(c);
    repliesByRoot.set(rootId, arr);
  }

  // 孤儿回话：in_reply_to_id 指向的根不在本次结果里（根被删、或分页截断）。
  // 静默丢掉就是丢数据——errors.ts 自己写着「回话变孤儿，凭空多出未回」是要防的事。
  const rootIds = new Set(roots.map((r) => r.id));
  const orphans = comments.filter((c) => !isRoot(c) && c.in_reply_to_id != null && !rootIds.has(c.in_reply_to_id));

  const built = roots.map((r) => {
    const line = r.line ?? r.original_line ?? null;
    const startLine = r.start_line ?? r.original_start_line ?? null;
    const span = line != null && startLine != null && line >= startLine ? line - startLine + 1 : 1;
    const replies = (repliesByRoot.get(r.id) ?? [])
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((x) => ({
        id: x.id,
        body: x.body,
        createdAt: x.created_at,
        fromDesk: isFromDesk(x, bodies),
        ours: isOurReply(x.body, x.id),
      }));
    const fromDesk = isFromDesk(r, bodies);
    // 「已回」= 串里**最后一句是我方说的**。
    // 只看「有没有 reply」会被他的反驳骗过去（GitHub 把整串 reply 都指向根，
    // 他在串里再反驳一句，整串就显示成已回，而那恰恰是最要紧的一条）。
    // 只看「有没有我方 reply」同样会：他反驳在后，串仍然算已回。
    const last = replies[replies.length - 1];
    const lastIsOurs = last != null && (last.ours === true || !last.fromDesk);
    return {
      id: r.id,
      path: r.path,
      line,
      startLine,
      fromDesk,
      // 优先信 GitHub 自己的信号：line 非 null 就说明这条还锚在当前 diff 上。
      // commit_id 只作兜底——v1 只有 commit_id 那一支，而测试从不传 headSha，
      // 于是生产走的分支在测试里覆盖率为 0（评审用变异测试实证：判据写反也全绿）。
      outdated: r.line != null ? false : headSha != null && r.commit_id != null ? r.commit_id !== headSha : true,
      quote: quoteFromHunk(r.diff_hunk, span, (r.side ?? r.original_side) === 'LEFT' ? 'LEFT' : 'RIGHT'),
      body: r.body,
      createdAt: r.created_at,
      replies,
      // 我方自己发的根批注不算「待我回」（R4 第三条）
      answered: fromDesk ? lastIsOurs : true,
    };
  });

  // 孤儿挂成独立串，宁可形状怪也不让批注消失。
  const orphanThreads: InlineThread[] = orphans.map((c) => ({
    id: c.id,
    path: c.path,
    line: c.line ?? c.original_line ?? null,
    startLine: c.start_line ?? c.original_start_line ?? null,
    fromDesk: isFromDesk(c, bodies),
    outdated: c.line == null,
    quote: quoteFromHunk(c.diff_hunk, 1, (c.side ?? c.original_side) === 'LEFT' ? 'LEFT' : 'RIGHT'),
    body: c.body,
    createdAt: c.created_at,
    replies: [],
    orphan: true,
    answered: false,
  }));

  return [...built, ...orphanThreads];
}

// —— 判 ——

export function classifyConversation(
  items: RawIssueComment[],
  deskNotes: RawIssueComment[] = [],
  handled: Set<number> = new Set(),
  reviewNotes: RawIssueComment[] = [],
): ConversationItem[] {
  const deskIds = new Set(deskNotes.map((d) => d.id));
  // 续读标记不是判：阅读台自动写、反复 PATCH，不剔掉就变成清不掉的假待办（见 READSTATE_MARK）。
  // deskNotes / reviewNotes 出自 review body，永远不是 readstate（那只走会话区），故只需滤 items。
  const kept = items.filter((c) => !isReadStateBody(c.body ?? ''));
  return [...kept, ...reviewNotes, ...deskNotes]
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((c) => ({
      id: c.id,
      body: c.body,
      author: c.user?.login ?? null,
      createdAt: c.created_at,
      fromDesk: deskIds.has(c.id),
      // GitHub 网页上提交 review 时写的小结（见 reviewSummaryNotes）。只在是的时候带这个字段。
      ...(reviewNotes.includes(c) ? { fromReview: true } : {}),
      updatedAt: c.updated_at ?? c.created_at,
      // **不再看位置。** 记过（且他之后没改过）就是 handled，否则 pending。
      answered: handled.has(c.id) ? 'handled' : 'pending',
    }));
}

/**
 * 判的身份清单：id + **updated_at**（没有就退回 created_at）。
 *
 * 单列成函数是因为这是个接缝：第二轮评审把它改成用 `created_at` 之后
 * 175 条测试全绿，而真数据上「他编辑过的判」立刻被吞回去 —— 原漏报复现。
 */
export function conversationEntriesOf(items: RawIssueComment[]): { id: number; updatedAt: string }[] {
  return items.map((c) => ({ id: c.id, updatedAt: c.updated_at ?? c.created_at }));
}

// —— 计数 ——

export function countsOf(inline: InlineThread[], conversation: ConversationItem[]): Counts {
  return {
    // 判现在是确定的：没记过已处理就是要处理，跟谁发的无关。
    needsReply:
      inline.filter((t) => t.fromDesk && t.replies.length === 0).length +
      conversation.filter((c) => c.answered === 'pending').length,
    // 判不了的只剩两类 inline：① 非门下来源的根批注（他从 GitHub 网页发的，与我方同形）；
    // ② 涂归根批注有回话、**且最后一条没盖 `**回话**` 前缀**——那句到底是我方回的
    //    还是他从网页追的，判不了。第三轮评审指出这一类最坏：他一开口，
    //    串反而变成「已回」，工具比他不说话时更安静。
    //    盖了前缀的确定是我方 → 不再进 unclear（这就是那条约定的兑现处）。
    unclear:
      inline.filter((t) => !t.fromDesk).length +
      inline.filter((t) => t.fromDesk && t.replies.length > 0 && !t.replies[t.replies.length - 1]!.ours).length,
  };
}

/** 把「要人看一眼」的东西连正文预览一起摘出来。 */
export function attentionOf(inline: InlineThread[], conversation: ConversationItem[]): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const t of inline) {
    if (t.fromDesk && t.replies.length === 0) {
      out.push({ kind: 'inline', id: t.id, preview: preview(t.body), createdAt: t.createdAt, why: 'no-reply' });
    } else if (!t.fromDesk) {
      // 非门下来源：他从 GitHub 网页发的批注与我方自己发的完全同形，判不了。
      out.push({ kind: 'inline', id: t.id, preview: preview(t.body), createdAt: t.createdAt, why: 'last-word-unclear' });
    } else if (t.replies.length > 0 && !t.replies[t.replies.length - 1]!.ours) {
      // 涂归根 + 有回话且没盖前缀：最后那句到底是我方回的还是他从网页追的，判不了。
      // 预览取**最后一条回话**——「我方回话：已改」和「不对，我说的是第二段」一眼可分。
      const last = t.replies[t.replies.length - 1]!;
      out.push({ kind: 'inline', id: t.id, preview: preview(last.body), createdAt: last.createdAt, why: 'reply-author-unclear' });
    }
  }
  for (const c of conversation) {
    if (c.answered === 'pending') {
      out.push({ kind: 'conversation', id: c.id, preview: preview(c.body), createdAt: c.createdAt, why: 'no-reply' });
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
