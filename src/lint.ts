// 敕草体例检查的纯核。吃一份 Snapshot 吐 findings，**无 IO**。
//
// 规则以 `folder-lint.sh` 的**实现**为准，不以 SKILL.md 为准
// （老脚本 2026-07-30 退休，原件存档在本仓 `retired/folder-lint.sh`，行号引用仍可核）
// （需求 R1；SPEC §5.1 查出过三处「文档说 A、代码做 B」）。
//
// 为什么吃「快照」而不是路径：规则一旦能读盘，「每条规则一个必失败用例」就要造 9 个
// git 仓。快照把 git 挡在一层之外，代价是多一个类型。
// 顺带：`snapshot.ts` 走 git 子进程采料，**不 import fs** —— guard.ts 焊死了。

import { stripCode } from './strip.js';

export type Severity = 'hard' | 'warn';

export interface Finding {
  /** 规则编号，与 design §2 的表一一对应 */
  rule: number;
  severity: Severity;
  /** 出问题的对象：slug / 文件路径 / 图片路径。归一化对账要比到这一层 */
  subject: string;
  message: string;
}

export interface Snapshot {
  /** 路径 → 内容。只装本折动过的文档 */
  files: Map<string, string>;
  /** 相对 origin/main 动过的 docs/*.md */
  changed: string[];
  /**
   * 仓里真实存在的文件，**键＝仓根相对**（`docs/assets/p.png` / `assets/guanzhi/p.png`）。
   * 2026-08-08 从「相对 docs/」改过来：剥掉 `docs/` 会让这两个不同文件塌成一个键。
   */
  assets: Set<string>;
  /** docs/.payload 或 .payload 的行 */
  payload: string[];
  /** docs/.monolingual 的行：登记为**单语读物**，免双语对 */
  monolingual: string[];
  /** changed 里已经在 main 上的 */
  onMain: Set<string>;
  base: { behind: number; fetchFailed: boolean };
  /** PR body。呈折时才有；巡检时可不传 */
  body?: string;
}

const EN_HEAD = (slug: string) => `**English** · [中文](${slug}.zh-CN.md)`;
const ZH_HEAD = (slug: string) => `[English](${slug}.md) · **中文**`;

/**
 * 首行里有没有一个**解析后指向兄弟文件**的链接。
 *
 * 为什么不再逐字符比（第三轮评审，读 menxia 源码）：
 * 规则原本的立身理由是「menxia 的语言切页按互链头认对子」—— **那是错的**。
 * `menxia/src/lang.js:6` 只有一条 `/\.zh-CN\.md$/i`，注释自己写着
 * 「检测只认『同 basename + .zh-CN 后缀』这一条规则，不去猜正文语言」。
 * menxia 从头到尾没读过首行。
 *
 * 互链头的真实作用只剩一个：**在 GitHub 原生页面上互相点得到**。
 * 所以判据改成「点得到吗」，分隔符写 `·` 还是 `|`、路径带不带 `./` 一律不管 ——
 * 实测那正是 #12 被拦的全部原因，而它在门下上渲染完全正常。
 * （menxia 的 `link.js` 解析相对链接时也会吃掉 `./`。）
 */
function linksToSibling(firstLine: string, sibling: string): boolean {
  // 百分号转义、尖括号包着的目标、文件名里成对的圆括号，在 GitHub 上都点得到对面，所以都算「点得到」。
  // 放宽的只有这三样，别的照旧逐字比（查询串、锚点都不剥）。
  const same = (target: string): boolean => {
    let r = target.replace(/\\([()])/g, '$1');
    try {
      r = decodeURIComponent(r);
    } catch {
      /* 不是合法转义就按原样 */
    }
    return r.replace(/^\.\//, '') === sibling;
  };
  // 哪儿算一个链接的开头，照旧按原来的认法找：写完整的 `[文字](…)`，一个接一个、互不重叠。
  for (const m of firstLine.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const here = firstLine.slice(m.index ?? 0);
    // 尖括号写法：`<…>` 要成对，后面只能再跟 title，然后就是收尾的 `)`。尖括号里的空白是文件名的一部分，不剥。
    const angle = /^\[[^\]]*\]\([ \t]*<([^<>]*)>(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\)/.exec(here);
    if (angle !== null && same(angle[1]!)) return true;
    // 不带尖括号的：先按原来的认法（到第一个 `)` 为止），再按 `linkTargets` 的认法（圆括号成对的算文件名的
    // 一部分）。title 剥掉；尖括号不剥 —— 只写了半边的 `<`、`>` 留在目标里，自然比不上。
    for (const raw of [m[1]!, ...linkTargets(here, /^\[[^\]]*\]\(/g)]) {
      if (same(raw.replace(/\s+["'].*$/, '').trim())) return true;
    }
  }
  return false;
}

/**
 * 一段文字里每个 `](目标)` 的目标原文（链接和图片是同一个语法；title 还在里面，交给 `cleanRef` 剥）。
 *
 * 按 CommonMark 认目标的边界，不是「到第一个 `)` 为止」：
 *   · `<…>` 包起来的整段是目标（文件名带空格、带括号时的正规写法）；
 *   · 不包的，目标里的圆括号要成对 —— `shot(1).png` 是一个完整的文件名；`\(` `\)` 是字面括号。
 * 同一行里括号配不上对时，退回「到第一个 `)` 为止」（原来的认法，可以跨行）。
 * 目标里允许空格：文件名带空格的图要能认出来（见 `assetRefs` 里的说明）。
 */
function linkTargets(text: string, opener: RegExp = /\]\(/g): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(opener)) {
    let i = (m.index ?? 0) + m[0].length;
    while (text[i] === ' ' || text[i] === '\t') i += 1;
    if (text[i] === '<') {
      const close = text.indexOf('>', i + 1);
      const eol = text.indexOf('\n', i + 1);
      if (close > 0 && (eol < 0 || close < eol)) {
        out.push(text.slice(i, close + 1));
        continue;
      }
    }
    let end = -1;
    let depth = 0;
    for (let k = i; k < text.length && text[k] !== '\n'; k += 1) {
      const c = text[k];
      if (c === '\\' && (text[k + 1] === '(' || text[k + 1] === ')')) k += 1;
      else if (c === '(') depth += 1;
      else if (c === ')') {
        if (depth === 0) {
          end = k;
          break;
        }
        depth -= 1;
      }
    }
    if (end < 0) end = text.indexOf(')', i);
    if (end > i) out.push(text.slice(i, end));
  }
  return out;
}

/** 待发正文的中文版必须有的横幅。 */
const PAYLOAD_BANNER = '不要从本页复制';

/** PR body 五段。缺项**只警告**（需求 R6：SKILL.md 说「也拦」是文档错了）。 */
const BODY_SECTIONS = ['目的地', '直达链', 'TLDR', '待你拍板', '怎么用'];

/** 语言方向的 CJK 占比阈值。2026-07-28 Charlie 拍板 30%。 */
const CJK_RATIO = 0.3;

const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/g;

/**
 * 剥掉代码跨度之后算 CJK 占比。分母是「有意义的字符」——
 * 空白、标点、数字、markdown 记号都不算，否则一篇短中文文档会因为标点多而掉到阈值下。
 */
export function cjkRatio(md: string): number {
  const prose = proseOf(md);
  const meaningful = prose.replace(/[\s\d\p{P}\p{S}]/gu, '');
  if (meaningful.length === 0) return 0;
  return (prose.match(CJK)?.length ?? 0) / meaningful.length;
}

/**
 * 算语言占比用的「正文」：剥代码跨度、**绝对 URL 的链接目标、裸 URL、HTML 标签**（HARDENING L3）。
 *
 * 上一版只剥代码。于是一篇中文版里每条 `[说明](https://github.com/charliezong18/review/pull/61)`
 * 都往分母里塞几十个拉丁字母 —— 链接多的短中文文档（索引页、回顾页）被报成「中文版但中日韩字符
 * 只占 20%」，而读者看到的明明全是中文。链接文字（`[说明]` 那半）保留：那是读者真看得到的。
 * 相对目标（`a.md`、`assets/p.png`）照旧计入 —— 它们短，剥不剥对判定几乎没影响，
 * 而保持原样能让既有的边界样本不漂移。
 */
function proseOf(md: string): string {
  return stripCode(md)
    .replace(/\]\(\s*<?https?:\/\/[^)]*\)/gi, ']')
    .replace(/^\s{0,3}\[[^\]]+\]:\s*<?https?:\/\/.*$/gim, '')
    .replace(/<[^>\n]+>/g, ' ')
    .replace(/\bhttps?:\/\/\S+/gi, ' ');
}

/**
 * 有没有可以判语言的正文（HARDENING L2）。只有图、只有代码的文档判不了 —— 不判，比报一个
 * 「中文版但中日韩字符只占 17%」诚实（那 17% 全来自体例强制的互链头）。
 * 判「有没有」时**不算首行互链头、不算图片语法**（alt 文字和路径都不是正文）；
 * 占比本身照旧按 `cjkRatio` 算，不动既有的边界样本。
 */
export function hasProse(md: string): boolean {
  const lines = md.replace(/^\uFEFF/, '').split('\n');
  const body = /\]\([^)]*\.md\)/.test(lines[0] ?? '') ? lines.slice(1).join('\n') : lines.join('\n');
  return proseOf(body.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/<img\b[^>]*>/gi, ' '))
    .replace(/[\s\d\p{P}\p{S}]/gu, '').length > 0;
}

/**
 * 一段路径是不是「指向 assets 的相对引用」。
 *
 * **`./` 与 `../` 前缀必须认**（2026-08-08 修）。上一版三个正则一律要求字面以
 * `assets/` 开头，于是 `../assets/<proj>/p.png` 这种写法**根本没被提取**，
 * 对规则 4 完全不可见 —— 而仓根 `assets/<proj>/` 那套布局的正文正是这么写的。
 * 实测代价：review #122 呈折时正文引用全错（图落在 `docs/assets/`、正文写
 * `../assets/<slug>/`），lint 的 findings 与 warnings **都是空数组**，
 * 断图一路推到远端，靠人肉回读才发现。这是漏报，正是规则 4 唯一要防的那件事。
 */
const ASSET_REF = /^(?:\.{1,2}\/)*assets\//;

// `assets/` 后面什么都没有的目标，指的是 assets 目录本身，不是哪张图：不取（一直是这样）。
// 看的是目标的原文、收拾之前：`(assets/ )` 这样后面还跟着空格的，照旧取。
// 链接目标和 `<img>` 的 src 各按各原来的认法：`assets/` 后面紧跟着的得是一个算进文件名的字符。
const LINK_DIR_ONLY = /^\s*<?\s*(?:\.{1,2}\/)*assets\/(?:[)>]|$)/;
const SRC_DIR_ONLY = /^\s*(?:\.{1,2}\/)*assets\/(?:["'\s>]|$)/;

/** 正文里引用的 assets 路径。**必须先剥代码跨度**（规则 4 的病历见 strip.ts）。 */
export function assetRefs(md: string): string[] {
  const prose = stripCode(md);
  const out = new Set<string>();
  // markdown 链接/图片语法。用 `[^)]+` 而不是 `[^)\s]+` —— 后者让
  // **文件名带空格的断图静默漏报**（老脚本用 `[^)]+`，能报；第一轮评审实测）。
  // 代价是要自己剥掉 title（`![x](assets/a.png "说明")`）和锚点。
  // `<…>` 包起来的目标（CommonMark 允许，文件名带空格时的正规写法）也要认 ——
  // 上一版要求 `](` 后面紧跟 assets/，`![x](<assets/a b.png>)` 整条不被提取，断图漏报（HARDENING L4）。
  // 目标的边界按 `linkTargets` 认：文件名里成对的圆括号、`<…>` 里的括号和空格都是文件名的一部分，
  // 不在第一个 `)` 处截断 —— 截断了，一张真在仓里的图会被报成断图。
  for (const raw of linkTargets(prose)) {
    if (LINK_DIR_ONLY.test(raw)) continue;
    const r = cleanRef(raw);
    if (ASSET_REF.test(r)) out.add(r);
  }
  // 引用式链接定义：`[p]: assets/a.png`
  // 取到**行尾**再收拾，不用 `\S+` —— 那正是上一条刚修掉的空格文件名 bug，
  // 我在新加的这个分支里又种了一遍（第二轮评审抓到）。
  for (const m of prose.matchAll(/^\s{0,3}\[[^\]]+\]:\s*(.+)$/gm)) {
    const r = cleanRef(m[1]!);
    if (ASSET_REF.test(r)) out.add(r);
  }
  // HTML <img src>（**刻意改进**：老脚本只认 markdown 语法，SPEC §5.2 记为改进 #4）
  for (const src of imgSrcs(prose)) {
    if (SRC_DIR_ONLY.test(src)) continue;
    const r = cleanRef(src);
    if (ASSET_REF.test(r)) out.add(r);
  }
  return [...out];
}

// `src=值`。带引号的取到配对的引号为止（文件名可以带空格）；不带引号的取到空白或 `>`
// （只有开头的引号、后面再没有配对的，也按不带引号取）。
// 认的是 `src` 这一个属性：它前面可以是空白、`/`、上一个属性收尾的引号（属性之间不留空白也还是 src），
// 但不能是属性名的一部分 —— `data-src` 之类的不算。
const SRC_ATTR = String.raw`(?<![\w:.-])src\s*=\s*(?:"([^"]*)"|'([^']*)'|["']?([^"'\s>]+))`;
// 走到 src 之前，别的属性的引号值整段跳过（里面出现 `src=` 字样不算）。每个字符只有一种走法，不回头重试。
// （`y`：只从指定的那个 `<img` 起头认，认不出不往后找 —— 没有 src 的标签不能认到后面别的标签上去。）
const ATTRS_BEFORE = String.raw`(?:[^>"']|"[^">]*"|'[^'>]*')*?`;
const IMG_SRC = new RegExp(String.raw`<img\b` + ATTRS_BEFORE + `(${SRC_ATTR})`, 'iy');
// 上面那样认不出 src 的标签（引号在标签里配不上对，或者 `src=` 只出现在引号值里），
// 退回原来的认法：`>` 之前第一处 `src=`。
const IMG_SRC_LOOSE = new RegExp(String.raw`<img\b[^>]*?(${SRC_ATTR})`, 'iy');
// 接着往后找下一个 src 属性（不紧跟在 `=` 后面的），从上一处的值之后起头。
const SRC_AFTER = new RegExp(ATTRS_BEFORE + `(?<!=)(${SRC_ATTR})`, 'iy');

/** 一段文字里每个 `<img>` 标签的 src 值（原文，未收拾）。 */
function imgSrcs(text: string): string[] {
  const out: string[] = [];
  for (const tag of text.matchAll(/<img\b/gi)) {
    for (const re of [IMG_SRC, IMG_SRC_LOOSE]) {
      re.lastIndex = tag.index ?? 0;
      let m = re.exec(text);
      if (m === null) continue;
      // 认到的这处 `src=` 紧跟在 `=` 后面：它是别的属性不带引号的值的开头（`alt=src=…`），不是 src 属性。
      // 这个值之后标签里还有 src 属性，就认后面那个；没有，还是认它（原来报的断图不少报）。
      if (re === IMG_SRC && text[re.lastIndex - m[1]!.length - 1] === '=') {
        SRC_AFTER.lastIndex = re.lastIndex;
        m = SRC_AFTER.exec(text) ?? m;
      }
      out.push(m[2] ?? m[3] ?? m[4] ?? '');
      break;
    }
  }
  return out;
}

/** markdown 图片语法的开头：`![说明](`（说明里允许套一层方括号）。 */
const IMAGE_OPEN = /!\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(/g;

/**
 * 正文里**其余写法**的相对图片引用：`![…](chart.png)`、`![…](./img/x.png)`、`<img src="images/x.png">`。
 * `assets/` 那一族不在这里（归 `assetRefs`，缺了是硬伤）。
 *
 * 只认图片（markdown 的 `![…](…)` 和 `<img>`），普通链接不算。带协议的地址（`https:` / `data:` …）、
 * `//` 或 `/` 打头的路径、纯锚点都不是「相对文档的引用」，不取。
 * 引用式图片（`![x][k]` 配 `[k]: …`）这里不取 —— 定义行分不出是图还是链接。
 */
export function otherImageRefs(md: string): string[] {
  const prose = stripCode(md);
  const out = new Set<string>();
  const take = (raw: string): void => {
    const r = cleanRef(raw);
    if (r !== '' && !ASSET_REF.test(r) && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(r)) out.add(r);
  };
  for (const raw of linkTargets(prose, IMAGE_OPEN)) take(raw);
  for (const src of imgSrcs(prose)) take(src);
  return [...out];
}

/**
 * 收拾一个引用：剥掉 title、锚点、解 URL 转义。
 *
 * `%20` 要解开 —— 老脚本和新版都曾把 `assets/site%20plan.png` 当成一个
 * 与磁盘上 `site plan.png` 不同的名字，于是误报断图，而 GitHub 渲染是正常的（评审实测）。
 */
function cleanRef(ref: string): string {
  // **不剥 `#`。** 上一版无条件剥，于是磁盘上真叫 `plan#2.png` 的图变成假断图 ——
  // 老脚本放行、新版判硬伤，而这个行为改变没登记进刻意改进表（第二轮评审）。
  // markdown 里给图片路径加锚点本来就没意义，不值得为它误伤真文件名。
  let r = ref.trim().replace(/^<|>$/g, '').replace(/\s+["'].*$/, '').trim();
  // `\(` `\)` 是 markdown 里写字面括号的办法，文件名里没有那个反斜杠。
  r = r.replace(/\\([()])/g, '$1');
  // `?raw=true` 之类的查询串不是文件名的一部分（GitHub 上常见的写法），剥掉再比（HARDENING L4）。
  r = r.replace(/\?[^/]*$/, '');
  try {
    r = decodeURIComponent(r);
  } catch {
    /* 不是合法转义就按原样 */
  }
  return r;
}

/** changed 列表 → slug 列表（剥掉 .md / .zh-CN.md 后去重）。 */
export function slugsOf(changed: string[]): string[] {
  return [...new Set(changed.map((f) => f.replace(/\.zh-CN\.md$/, '').replace(/\.md$/, '')))].sort();
}

/**
 * `.payload` 是否登记了这个文件。
 *
 * 老脚本用 `grep -qxF "$EN"`：**整行、逐字节、必须带 `docs/` 前缀**。
 * 我上一版额外接受了「剥掉 docs/ 前缀」和 trim 后的写法 —— 那是**放宽豁免面**，
 * 方向是「老的拦、新的放」，对闸门来说是危险的那一侧，而且没登记进刻意改进表
 * （第一轮评审抓到）。收回成与老脚本一致。
 *
 * 注意 `snapshot.ts` 采 payload 时对每行做了 trim（去掉行尾换行），
 * 所以这里比的是 trim 之后的整行 —— 与 `grep -qxF` 对齐（它也不含行尾换行）。
 */
const isPayload = (snap: Snapshot, en: string): boolean => snap.payload.includes(en);

export function lint(snap: Snapshot): Finding[] {
  const out: Finding[] = [];
  const push = (rule: number, severity: Severity, subject: string, message: string) =>
    out.push({ rule, severity, subject, message });

  // ── 规则 9：fetch 失败 ──
  // 放最前面：它决定下面所有「相对 origin/main」的结论可信不可信。
  // 老脚本是 `git fetch -q || true`，网络断了照样往下跑（需求 R5）。
  if (snap.base.fetchFailed) {
    push(9, 'warn', 'origin', 'git fetch 失败 —— 下面所有关于 main 的结论（基点、已在 main 上、双语对）可能建在陈旧数据上');
  }

  // ── 规则 6：分支基点 ──
  // 刻意不阻断：squash merge 只应用三点 diff，落后 main 本身无害；
  // 而阻断会把人逼向绕过闸门（pre-push 那次的教训）。
  if (snap.base.behind > 0) {
    push(6, 'warn', 'HEAD', `落后 main ${snap.base.behind} 个提交（不阻断）；但下面文档清单里若有不属于本折的，就是从别的分支切的`);
  }

  if (snap.changed.length === 0) {
    push(1, 'hard', '(none)', '相对 main 没有任何 docs/*.md 改动');
    return out;
  }

  // ── 规则 7：改动了 main 上已有的文档 ──
  for (const f of [...snap.onMain].sort()) {
    push(7, 'warn', f, `${f} 已在 main 上 —— 若不是本折要修订的，说明分支切错了地方`);
  }

  // ── 规则 1′：译本后缀大小写（HARDENING L1）──
  // menxia `lang.js:6` 认 `/\.zh-CN\.md$/i`，但这里与 snapshot 一律按 `.zh-CN.md` 逐字匹配。
  // 于是 `a.zh-cn.md` 在门下是 a.md 的中文版，在这里却被当成一篇**独立的英文文档**
  // `a.zh-cn`，报「缺中文版 a.zh-cn.zh-CN.md」—— 指错方向。直说是后缀写法的问题。
  const misCased = snap.changed.filter((f) => /\.zh-cn\.md$/i.test(f) && !f.endsWith('.zh-CN.md'));
  for (const f of misCased) {
    const base = f.slice(f.lastIndexOf('/') + 1);
    push(1, 'hard', base, `${base} 的译本后缀要写成 .zh-CN.md（大小写一致），现在会被当成一篇独立文档`);
  }

  for (const slug of slugsOf(snap.changed.filter((f) => !misCased.includes(f)))) {
    const en = `${slug}.md`;
    const zh = `${slug}.zh-CN.md`;
    const base = slug.split('/').pop()!;
    const hasEn = snap.files.has(en);
    const hasZh = snap.files.has(zh);

    // ── 规则 1：双语对齐全（按 slug **双向**查）──
    // 巡检那边只查 .md → .zh-CN.md 单向，于是「只有中文版」的折能过巡检、过不了闸门（需求 R7）。
    //
    // **单语读物例外**（2026-07-30 加，第三轮评审）：`docs/.monolingual` 登记的 slug 免这条。
    // 为什么需要它：我修掉老脚本第 58 行那个假通过 bug 之后，规则 1 第一次真正生效，
    // 于是 #31（22 章中国官制史）被判 22 条硬伤 —— 而没人会把它翻成英文。
    // 这类「明确的单语读物」与 `.payload`（待发正文）是同一类东西：
    // 体例的默认假设不适用，需要一条显式登记来说明「这是有意的」。
    // 机制照抄 `.payload`：登记项必须是相对仓根的整行路径。
    if (snap.monolingual.includes(en) || snap.monolingual.includes(zh)) {
      continue;
    }
    if (!hasEn || !hasZh) {
      push(1, 'hard', base, hasEn ? `${base} 缺中文版 ${zh}（.md 放英文，.zh-CN.md 放中文）` : `${base} 缺英文版 ${en}`);
      continue;
    }

    const enBody = snap.files.get(en)!;
    const zhBody = snap.files.get(zh)!;

    const payload = isPayload(snap, en);

    // ── 规则 3 / 2：互链头，含 .payload 例外 ──
    // .payload 登记的「待发正文」免英文版互链头（加了会把那行一起贴进对外 issue），
    // 代价是它在 menxia 里切不了语言，由中文版的横幅兜底。**这条只存在于代码里，SKILL.md 从没写过。**
    if (payload) {
      if (!zhBody.includes(PAYLOAD_BANNER)) {
        push(3, 'hard', base, `${base} 中文版缺「勿从本页复制」横幅（防止把涂归页的内容当成待发正文复制出去）`);
      }
    } else {
      headCheck(push, base, en, firstLine(enBody), `${base}.zh-CN.md`, EN_HEAD(base));
    }
    headCheck(push, base, zh, firstLine(zhBody), `${base}.md`, ZH_HEAD(base));

    // ── 规则 5：语言方向按比例（**新增**，严重度=警告，D5 已定）──
    // 老脚本完全不查内容语言，整篇翻反了不拦。
    // 阈值 30% 没在真实语料上量过，误报方向是「拦住一篇没问题的文档」，
    // 而这个项目对「拦太死」的记载反应是绕过 —— 所以先当警告跑一两周。
    //
    // **`.payload` 的英文版跳过这条。** 疤痕清单在实现时抓到规则 5 与 `.payload` 例外相撞：
    // 「待发正文」的语言由**收件人**决定，不由文件名的语言约定决定 ——
    // 一封要发出去的中文邮件登记在 `<slug>.md` 里是完全正常的，
    // 而规则 5 会说「英文版里 CJK 占 100%」。中文版那一侧照查（它是给他读的译本）。
    const enRatio = cjkRatio(enBody);
    const zhRatio = cjkRatio(zhBody);
    if (!payload && hasProse(enBody) && enRatio > CJK_RATIO) {
      push(5, 'warn', en, `${en} 是英文版但中日韩字符占 ${pct(enRatio)}（阈值 ${pct(CJK_RATIO)}）—— 可能双语放反了或漏译`);
    }
    if (hasProse(zhBody) && zhRatio < CJK_RATIO) {
      push(5, 'warn', zh, `${zh} 是中文版但中日韩字符只占 ${pct(zhRatio)}（阈值 ${pct(CJK_RATIO)}）—— 可能双语放反了或漏译`);
    }
  }

  // ── 规则 4：引用的图必须真在仓里（他读到断图栽过一次）──
  // 引用相对**文档自身所在目录**解析，与 menxia 一致
  // （`menxia/src/render.js:26` 注释写死「base 用 md 文件自身所在目录，不是写死的 docs/，
  // 否则根目录或子目录的文档全解析错」）。
  // 上一版一律按 `docs/` 拼，于是子目录文档的图 **lint 说在、menxia 显示断图** ——
  // 方向是漏报，正好是规则 4 唯一要防的那件事（第三轮评审）。
  //
  // **比对用仓根相对路径，报出来才剥 `docs/` 前缀**（2026-08-08 改）。上一版拼完还
  // `.replace(/^docs\//, '')`，而 snapshot 那侧也剥掉了 `docs/` —— 两处一起剥的净效果是把
  // `docs/assets/p.png` 与仓根 `assets/p.png` 塌成同一个键。那是两个不同的文件、
  // 两个不同的渲染 URL，塌在一起等于「引错了那一半也算对」。
  //
  // 报的是**解析后**的路径而不是正文里的原样引用 —— 子目录文档里 `assets/p.png` 这一个
  // 写法可以指向好几个不同文件，报原样说不清是哪个（2026-07-30 那道疤定的）。而剥 `docs/`
  // 纯属显示层：差分脚本按 `断图：<路径>` 的字符串跟 retired bash 对齐，不剥则整条规则 4
  // 对不齐，而 SPEC §5.2 明说把整条规则 4 白名单化会让真正的断图回归悄悄溜过去。
  // 指向仓根 assets/ 的引用本来就没有 `docs/` 前缀，原样报。
  const missing = new Set<string>();
  for (const f of snap.changed) {
    const md = snap.files.get(f);
    if (md === undefined) continue;
    const baseDir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
    for (const ref of assetRefs(md)) {
      const resolved = normalizePath(baseDir + ref);
      if (!snap.assets.has(resolved)) missing.add(resolved.replace(/^docs\//, ''));
    }
  }
  for (const ref of [...missing].sort()) push(4, 'hard', ref, `断图：${ref}`);

  // ── 规则 4（警告档）：其余写法的相对图片引用（2026-12 补）──
  // 规则 4 的本意是「文档里显示的每张图都得跟着进仓」，上面只查得到 `assets/` 打头的那一族。
  // `![](chart.png)`、`./img/x.png`、`<img src="images/x.png">` 同样按文档所在目录解析去查。
  // **只警告、不阻断**：open_folder 只会把图放进 `docs/assets/`，判成硬伤的话，一篇正文里的
  // 相对图片路径是写给别处用的稿子（待发的 README 之类）就没有合规的办法呈上来了，
  // 只能去改正文 —— 而「拦太死把人逼向绕过闸门」是这个项目自己记着的教训。
  // 解析到 docs/ 与仓根 assets/ 之外的，快照里没有那一块的文件清单，照实说核实不了。
  const loose = new Map<string, string>();
  for (const f of snap.changed) {
    const md = snap.files.get(f);
    if (md === undefined) continue;
    const baseDir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
    for (const ref of otherImageRefs(md)) {
      const resolved = normalizePath(baseDir + ref);
      if (!snap.assets.has(resolved) && !loose.has(resolved)) loose.set(resolved, ref);
    }
  }
  const HOW = '图走 open_folder 的 assets 参数（落在 docs/assets/ 下），正文按 assets/ 打头引用';
  for (const resolved of [...loose.keys()].sort()) {
    const ref = loose.get(resolved)!;
    const shown = resolved.replace(/^docs\//, '');
    const indexed = resolved.startsWith('docs/') || resolved.startsWith('assets/');
    push(4, 'warn', shown, indexed
      ? `图可能是断的：正文引用 ${ref}，按文档所在目录解析到 ${resolved}，仓里没有这个文件（不阻断）。${HOW}`
      : `图片引用 ${ref} 解析到 ${resolved}，在 docs/ 与仓根 assets/ 之外，这里核实不了它在不在仓里（不阻断）。${HOW}`);
  }

  // ── 规则 8：PR body 五段（按**标题**匹配；缺项只警告）──
  // 老脚本用 `grep -q "$sec"`，段名出现在 body 任何位置即算过（需求 R6）。
  if (snap.body !== undefined) {
    const heads = headings(snap.body);
    for (const sec of BODY_SECTIONS) {
      if (!heads.some((h) => h.includes(sec))) push(8, 'warn', sec, `body 里没有「${sec}」这一段（要是标题，不是正文里提一句）`);
    }
  }

  return out;
}

/**
 * 互链头判定。**硬伤只留给「点不到对面」**，写法差异降成警告。
 *
 * 第三轮评审实测：17 个 open 折里 2 个被这条规则拦住，而两个都不是真问题
 * （#12 只是分隔符写成 `|`、路径带 `./`，门下渲染完全正常）。
 * 这个项目自己记着「拦太死把人逼向绕过闸门」——把误报做成硬伤就是重犯那次的错。
 */
function headCheck(
  push: (r: number, s: Severity, subj: string, m: string) => void,
  base: string,
  file: string,
  line: string,
  sibling: string,
  want: string,
): void {
  if (!linksToSibling(line, sibling)) {
    // 点不到对面 = 在 GitHub 原生页面上互链断了，这才是真问题。
    push(2, 'hard', base, `${file} 首行没有指向 ${sibling} 的链接\n    应为：${want}\n    实为：${line || '(空行)'}`);
  } else if (line !== want) {
    // 点得到，只是写法不一样 —— 报出来但不拦。**要给实际值**，
    // 否则 `·`(U+00B7) 和 `|` 在等宽字体里几乎看不出差别，人拿到这条只能去 hexdump。
    push(2, 'warn', base, `${file} 首行互链头写法与体例不同（能点到对面，不阻断）\n    应为：${want}\n    实为：${line}`);
  }
}

const firstLine = (s: string): string => (s.split('\n')[0] ?? '').trim();
const pct = (r: number): string => `${Math.round(r * 100)}%`;

/** 折叠 `.` 与 `..`，与 menxia `link.js` 的 normalize 同义。 */
function normalizePath(p: string): string {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/** markdown 标题行的文字。剥代码跨度是为了不把代码块里的 `## x` 当标题。 */
export function headings(md: string): string[] {
  return stripCode(md)
    .split('\n')
    .filter((l) => /^\s{0,3}#{1,6}\s/.test(l))
    .map((l) => l.replace(/^\s{0,3}#{1,6}\s+/, '').trim());
}

/** 有硬伤就不合格。警告不影响。 */
export const hasHard = (fs: Finding[]): boolean => fs.some((f) => f.severity === 'hard');
