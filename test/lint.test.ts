import { describe, it, expect } from 'vitest';
import { lint, hasHard, cjkRatio, assetRefs, slugsOf, headings, type Snapshot } from '../src/lint.js';

// 每条规则一个通过 + 一个必失败用例（需求 R2 原文要求）。
// 全部用内联假 snapshot —— 规则不碰 IO，所以不用造 9 个 git 仓。

const EN = (slug: string, rest = '\n\nAll prose here is English.') => `**English** · [中文](${slug}.zh-CN.md)${rest}`;
const ZH = (slug: string, rest = '\n\n这里全是中文正文，占比足够高。') => `[English](${slug}.md) · **中文**${rest}`;

function snap(over: Partial<Snapshot> = {}): Snapshot {
  const files = over.files ?? new Map([['docs/a.md', EN('a')], ['docs/a.zh-CN.md', ZH('a')]]);
  return {
    files,
    changed: over.changed ?? [...files.keys()],
    assets: over.assets ?? new Set(),
    payload: over.payload ?? [],
    monolingual: over.monolingual ?? [],
    onMain: over.onMain ?? new Set(),
    base: over.base ?? { behind: 0, fetchFailed: false },
    ...(over.body !== undefined ? { body: over.body } : {}),
  };
}

const rules = (s: Snapshot) => lint(s).map((f) => f.rule).sort();

describe('干净的折', () => {
  it('零 finding', () => {
    expect(lint(snap())).toEqual([]);
    expect(hasHard(lint(snap()))).toBe(false);
  });
});

describe('规则 1 · 双语对齐全（按 slug 双向）', () => {
  it('齐 → 过', () => expect(rules(snap())).not.toContain(1));

  it('缺中文版 → 硬伤', () => {
    const f = lint(snap({ files: new Map([['docs/a.md', EN('a')]]) }));
    expect(f).toEqual([{ rule: 1, severity: 'hard', subject: 'a', message: expect.stringContaining('缺中文版') }]);
  });

  it('**只有中文版 → 也必须报**（巡检那边单向查，这里双向）', () => {
    const f = lint(snap({ files: new Map([['docs/a.zh-CN.md', ZH('a')]]) }));
    expect(f[0]!.message).toContain('缺英文版');
  });

  it('一个 docs 改动都没有 → 硬伤', () => {
    expect(lint(snap({ files: new Map(), changed: [] }))).toEqual([
      { rule: 1, severity: 'hard', subject: '(none)', message: expect.stringContaining('没有任何 docs') },
    ]);
  });
});

describe('规则 2 · 互链头「点得到对面」（第三轮评审后按 menxia 真实行为改）', () => {
  it('对 → 过', () => expect(rules(snap())).not.toContain(2));

  it('**点不到对面 → 硬伤**（GitHub 原生页面上互链断了）', () => {
    const files = new Map([['docs/a.md', '**English** 没有链接'], ['docs/a.zh-CN.md', ZH('a')]]);
    const f = lint(snap({ files })).filter((x) => x.rule === 2);
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe('hard');
  });

  it('链接指错文件 → 硬伤', () => {
    const files = new Map([['docs/a.md', '**English** · [中文](b.zh-CN.md)'], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(lint(snap({ files })).some((x) => x.rule === 2 && x.severity === 'hard')).toBe(true);
  });

  it('**点得到但写法不同 → 只警告**（#12 就是被这种误报拦住的）', () => {
    const files = new Map([
      ['docs/a.md', '**English** | [中文](./a.zh-CN.md)\n\nEnglish prose.'],
      ['docs/a.zh-CN.md', ZH('a')],
    ]);
    const f = lint(snap({ files })).filter((x) => x.rule === 2);
    expect(f).toHaveLength(1);
    expect(f[0]!.severity).toBe('warn');
    expect(hasHard(lint(snap({ files })))).toBe(false);
  });

  it('报错要给**实际值** —— `·`(U+00B7) 和 `|` 在等宽字体里几乎看不出差别', () => {
    const files = new Map([['docs/a.md', '**English** | [中文](a.zh-CN.md)'], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(lint(snap({ files })).find((x) => x.rule === 2)!.message).toMatch(/实为：.*\|/);
  });

  it('slug 带目录时用 basename 拼互链头', () => {
    const files = new Map([['docs/sub/a.md', EN('a')], ['docs/sub/a.zh-CN.md', ZH('a')]]);
    expect(rules(snap({ files }))).not.toContain(2);
  });

  // 互链头里指向对面的链接，凡是 GitHub 上点得到的写法都算「点得到」，不判硬伤：
  // 百分号转义、尖括号包起来的目标、文件名里带成对圆括号。写法与体例不同照旧只警告。
  const noHard2 = (slug: string, enHead: string, zhHead: string): void => {
    const files = new Map([
      [`docs/${slug}.md`, `${enHead}\n\nAll prose here is English.`],
      [`docs/${slug}.zh-CN.md`, `${zhHead}\n\n这里全是中文正文，占比足够高。`],
    ]);
    const f = lint(snap({ files })).filter((x) => x.rule === 2);
    expect(f.filter((x) => x.severity === 'hard')).toEqual([]);
  };

  it('对面的文件名写成百分号转义 → 点得到，不是硬伤', () => {
    noHard2('官制', '**English** · [中文](%E5%AE%98%E5%88%B6.zh-CN.md)', '[English](%E5%AE%98%E5%88%B6.md) · **中文**');
  });

  it('对面的文件名用尖括号包着（文件名带空格的正规写法）→ 点得到，不是硬伤', () => {
    noHard2('my doc', '**English** · [中文](<my doc.zh-CN.md>)', '[English](<my doc.md>) · **中文**');
  });

  it('对面的文件名带成对圆括号 → 点得到，不是硬伤', () => {
    noHard2('plan(2)', '**English** · [中文](plan(2).zh-CN.md)', '[English](plan(2).md) · **中文**');
  });

  it('对照：转义之后指的仍不是对面那个文件 → 照旧硬伤', () => {
    const files = new Map([['docs/a.md', '**English** · [中文](%62.zh-CN.md)'], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(lint(snap({ files })).some((x) => x.rule === 2 && x.severity === 'hard')).toBe(true);
  });

  // 「点得到」认的是一个写完整的链接：`[文字](目标)`，尖括号要成对。写残了的在 GitHub 上点不到对面，照旧硬伤。
  const hard2 = (zhHead: string): boolean => {
    const files = new Map([['docs/a.md', EN('a')], ['docs/a.zh-CN.md', `${zhHead}\n\n这里全是中文正文，占比足够高。`]]);
    return lint(snap({ files })).some((x) => x.rule === 2 && x.severity === 'hard');
  };

  it('尖括号只有右半边 `(a.md>)` → 不是指向对面的链接，照旧硬伤', () => {
    expect(hard2('[English](a.md>) · **中文**')).toBe(true);
  });

  it('尖括号只有左半边 `(<a.md)` → 照旧硬伤', () => {
    expect(hard2('[English](<a.md) · **中文**')).toBe(true);
  });

  it('链接文字少了开头的 `[` → 不是链接，照旧硬伤', () => {
    expect(hard2('English](a.md) · **中文**')).toBe(true);
  });

  it('成对的尖括号后面还粘着别的字 `(<a.md>x)` → 不是链接，照旧硬伤', () => {
    expect(hard2('[English](<a.md>x) · **中文**')).toBe(true);
  });

  it('尖括号里文件名前后多了空格 `(< a.md >)` → 指的不是对面那个文件，照旧硬伤', () => {
    expect(hard2('[English](< a.md >) · **中文**')).toBe(true);
  });

  it('指向对面的链接整个套在另一个没写完的链接里 `[English]([](a.md)` → 照旧硬伤', () => {
    expect(hard2('[English]([](a.md) · **中文**')).toBe(true);
  });

  it('文件名后面带查询串 `(a.md?plain=1)` → 照旧硬伤（没登记成放宽的写法）', () => {
    expect(hard2('[English](a.md?plain=1) · **中文**')).toBe(true);
  });

  it('对照：原来就认的写法一样没少 —— 文件名里只有半边圆括号的照旧算点得到', () => {
    const files = new Map([['docs/p(2.md', EN('p(2')], ['docs/p(2.zh-CN.md', '[English](p(2.md) · x) · **中文**\n\n这里全是中文正文，占比足够高。']]);
    expect(lint(snap({ files })).some((x) => x.rule === 2 && x.severity === 'hard')).toBe(false);
  });

  it('对照：成对的尖括号、带 title 的照常算点得到', () => {
    expect(hard2('[English](<a.md>) · **中文**')).toBe(false);
    expect(hard2('[English](<a.md> "English") · **中文**')).toBe(false);
    expect(hard2('[English](a.md "English") · **中文**')).toBe(false);
  });
});

describe('规则 3 · .payload 例外 + 勿复制横幅', () => {
  // 这条**只存在于代码里**，SKILL.md 从没写过。
  const bare = '待发正文，第一行就是正文本身。';
  it('登记为待发正文 → 英文版免互链头', () => {
    const files = new Map([['docs/a.md', bare], ['docs/a.zh-CN.md', `${ZH('a')}\n\n不要从本页复制`]]);
    expect(rules(snap({ files, payload: ['docs/a.md'] }))).not.toContain(2);
  });

  it('免了互链头但**缺横幅 → 硬伤**', () => {
    const files = new Map([['docs/a.md', bare], ['docs/a.zh-CN.md', ZH('a')]]);
    const f = lint(snap({ files, payload: ['docs/a.md'] }));
    expect(f.some((x) => x.rule === 3 && x.severity === 'hard')).toBe(true);
  });

  it('没登记的文件不享受例外', () => {
    const files = new Map([['docs/a.md', bare], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(rules(snap({ files }))).toContain(2);
  });

  it('**登记项必须带 docs/ 前缀**（老脚本是 grep -qxF，整行逐字节）', () => {
    // 我上一版把「老脚本查两个**文件位置**」（docs/.payload 和 .payload）
    // 误读成「两种**路径写法**」，于是额外接受剥掉前缀的写法 —— 那是放宽豁免面。
    // 两个文件位置由 snapshot.ts 负责合并，与路径写法无关。
    const files = new Map([['docs/a.md', bare], ['docs/a.zh-CN.md', `${ZH('a')}\n\n不要从本页复制`]]);
    expect(rules(snap({ files, payload: ['a.md'] }))).toContain(2);
    expect(rules(snap({ files, payload: ['docs/a.md'] }))).not.toContain(2);
  });

  it('中文版的互链头**照样要查** —— 例外只免英文版', () => {
    const files = new Map([['docs/a.md', bare], ['docs/a.zh-CN.md', '没有互链头\n\n不要从本页复制']]);
    expect(lint(snap({ files, payload: ['docs/a.md'] })).some((f) => f.rule === 2)).toBe(true);
  });
});

describe('规则 4 · 断图', () => {
  it('图在仓里 → 过', () => {
    // assets 的键是**仓根相对**：`docs/a.md` 里写 `assets/a.png` 解析出 `docs/assets/a.png`
    const files = new Map([['docs/a.md', `${EN('a')}\n\n![x](assets/a.png)`], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(rules(snap({ files, assets: new Set(['docs/assets/a.png']) }))).not.toContain(4);
  });

  // ── 2026-08-08 回归：`../assets/` 那一族以前根本没被提取（review #122 实测断图溜过去）──

  it('`../assets/` 指向仓根、图在 → 过（guanzhi / glacier 指南 / vox 的布局）', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a')}\n\n![x](../assets/guanzhi/p.png)`],
      ['docs/a.zh-CN.md', ZH('a')],
    ]);
    expect(rules(snap({ files, assets: new Set(['assets/guanzhi/p.png']) }))).not.toContain(4);
  });

  it('`../assets/` 指向仓根、图不在 → 硬伤（上一版这里静默漏报）', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a')}\n\n![x](../assets/nope/p.png)`],
      ['docs/a.zh-CN.md', ZH('a')],
    ]);
    // 报的是解析后的路径；指向仓根的引用没有 docs/ 前缀可剥，所以原样是 assets/nope/p.png
    expect(lint(snap({ files, assets: new Set(['docs/assets/p.png']) })))
      .toContainEqual({ rule: 4, severity: 'hard', subject: 'assets/nope/p.png', message: '断图：assets/nope/p.png' });
  });

  it('**`docs/assets/x` 与仓根 `assets/x` 不再塌成一个键** —— 图在 docs/ 下时 `../assets/x` 必须报', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a')}\n\n![x](../assets/p.png)`],
      ['docs/a.zh-CN.md', ZH('a')],
    ]);
    // 图真实位置是 docs/assets/p.png，正文却按仓根写 —— 正是 #122 那次的形状
    expect(lint(snap({ files, assets: new Set(['docs/assets/p.png']) })).some((f) => f.rule === 4)).toBe(true);
  });

  it('`./assets/` 前缀同样认', () => {
    const files = new Map([['docs/a.md', `${EN('a')}\n\n![x](./assets/gone.png)`], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(rules(snap({ files }))).toContain(4);
  });

  it('子目录文档的 `../assets/` 解析到 docs/assets/', () => {
    const files = new Map([
      ['docs/sub/a.md', `${EN('a')}\n\n![x](../assets/p.png)`],
      ['docs/sub/a.zh-CN.md', ZH('a')],
    ]);
    expect(rules(snap({ files, assets: new Set(['docs/assets/p.png']) }))).not.toContain(4);
  });

  it('图不在仓里 → 硬伤，subject 是图片路径', () => {
    const files = new Map([['docs/a.md', `${EN('a')}\n\n![x](assets/gone.png)`], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(lint(snap({ files }))).toContainEqual({ rule: 4, severity: 'hard', subject: 'assets/gone.png', message: '断图：assets/gone.png' });
  });

  it('**HTML <img src> 也查**（刻意改进；老脚本只认 markdown 语法）', () => {
    const files = new Map([['docs/a.md', `${EN('a')}\n\n<img src="assets/gone.png" width="600">`], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(lint(snap({ files })).some((f) => f.rule === 4)).toBe(true);
  });

  it('**写在 inline code 里的路径不算引用** —— SPEC 那次的假断图', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a')}\n\n规则检查 \`![图](assets/example.png)\` 这种写法。`],
      ['docs/a.zh-CN.md', ZH('a')],
    ]);
    expect(rules(snap({ files }))).not.toContain(4);
  });

  it('两处引用同一张缺失的图 → 只报一条', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a')}\n\n![x](assets/g.png)\n![y](assets/g.png)`],
      ['docs/a.zh-CN.md', `${ZH('a')}\n\n![x](assets/g.png)`],
    ]);
    expect(lint(snap({ files })).filter((f) => f.rule === 4)).toHaveLength(1);
  });

  // 图真在仓里、引用写法也合法，就不能报断图。下面每种写法一条。
  const with4 = (ref: string, assets: string[]): number[] => {
    const files = new Map([['docs/a.md', `${EN('a')}\n\n${ref}`], ['docs/a.zh-CN.md', ZH('a')]]);
    return rules(snap({ files, assets: new Set(assets) }));
  };

  it('文件名带成对圆括号、图在 → 过', () => {
    expect(with4('![s](assets/shot(1).png)', ['docs/assets/shot(1).png'])).not.toContain(4);
  });

  it('文件名带圆括号且空格写成 %20、图在 → 过', () => {
    expect(with4('![s](assets/shot%20(1).png)', ['docs/assets/shot (1).png'])).not.toContain(4);
  });

  it('圆括号写成反斜杠转义、图在 → 过', () => {
    expect(with4('![s](assets/shot\\(1\\).png)', ['docs/assets/shot(1).png'])).not.toContain(4);
  });

  it('尖括号包着的目标里带圆括号和空格、图在 → 过', () => {
    expect(with4('![s](<assets/shot (1).png>)', ['docs/assets/shot (1).png'])).not.toContain(4);
  });

  it('带圆括号的文件名后面跟 title、图在 → 过', () => {
    expect(with4('![s](assets/shot(1).png "第一版")', ['docs/assets/shot(1).png'])).not.toContain(4);
  });

  it('<img src> 带引号的文件名里有空格、图在 → 过', () => {
    expect(with4('<img src="assets/site plan.png" width="600">', ['docs/assets/site plan.png'])).not.toContain(4);
  });

  it('对照：带圆括号的文件名、图不在 → 照旧硬伤，报的是完整文件名', () => {
    const files = new Map([['docs/a.md', `${EN('a')}\n\n![s](assets/shot(1).png)`], ['docs/a.zh-CN.md', ZH('a')]]);
    expect(lint(snap({ files }))).toContainEqual(
      { rule: 4, severity: 'hard', subject: 'assets/shot(1).png', message: '断图：assets/shot(1).png' },
    );
  });

  // `<img>` 认的是 `src` 这个属性本身：属性之间不留空白、用 `/` 隔开都还是 src；
  // 别的属性的引号值里出现 `src=` 字样不算；`data-src` 不是 src。
  it('<img> 属性之间没留空白（`alt="x"src=…`）、图不在 → 照旧硬伤', () => {
    expect(with4('<p align="center"><img alt="x"src="assets/gone.png"></p>', [])).toContain(4);
  });

  it('<img> 用 `/` 隔开属性（`<img/src=…>`）、图不在 → 照旧硬伤', () => {
    expect(with4('<div><img/src="assets/gone.png"></div>', [])).toContain(4);
  });

  it('<img> 前一个属性的引号值里有 `src=` 字样 → 认的是真正的 src 属性', () => {
    expect(assetRefs('<img title="see src=assets/real.png" src="assets/gone.png">')).toEqual(['assets/gone.png']);
    expect(with4('<img title="see src=assets/real.png" src="assets/gone.png">', ['docs/assets/real.png'])).toContain(4);
    expect(with4('<img src="assets/real.png" title="x src=assets/gone.png">', ['docs/assets/real.png'])).not.toContain(4);
  });

  it('<img> 的 `data-src` 不是 src：只认 src 属性指的那张图', () => {
    expect(assetRefs('<img data-src="assets/lazy.png" src="assets/shown.png">')).toEqual(['assets/shown.png']);
  });

  it('<img> 里引号没配上对 → 退回原来的认法，断图照报', () => {
    expect(with4('<img alt=it\'s src="assets/gone.png">', [])).toContain(4);
    expect(with4('<img title="see src=assets/gone.png">', [])).toContain(4);
    expect(with4('<img src="assets/gone.png>', [])).toContain(4);
  });

  it('对照：同一行两张图各认各的，不串成一个目标', () => {
    expect(assetRefs('![a](assets/a.png) 和 ![b](assets/b(2).png)（见上）').sort()).toEqual(['assets/a.png', 'assets/b(2).png']);
  });

  // 指到 assets 目录本身的链接（`assets/` 后面什么都没有）不是在引用哪张图，规则 4 不查、不报。
  const all4 = (ref: string) => {
    const files = new Map([['docs/a.md', `${EN('a')}\n\n${ref}`], ['docs/a.zh-CN.md', ZH('a')]]);
    return lint(snap({ files })).filter((x) => x.rule === 4);
  };

  it('链接指到 assets 目录本身 `[assets/](assets/)` → 不是图片引用，规则 4 不报', () => {
    expect(all4('全部截图在 [assets/](assets/) 里')).toEqual([]);
  });

  it('链接指到 assets 目录本身，带 `./` 前缀 `(./assets/)` → 规则 4 不报', () => {
    expect(all4('[figs](./assets/)')).toEqual([]);
  });

  it('链接指到 assets 目录本身，带 `../` 前缀 `(../assets/)` → 规则 4 不报', () => {
    expect(all4('[figs](../assets/)')).toEqual([]);
  });

  it('链接指到 assets 目录本身，尖括号包着 `(<assets/>)` → 规则 4 不报', () => {
    expect(all4('[figs](<assets/>)')).toEqual([]);
  });

  it('<img> 的 src 只写到 assets 目录（`assets/` 后面什么都没有）→ 规则 4 不报', () => {
    expect(all4('<img src="assets/">')).toEqual([]);
    expect(all4('<img src=./assets/>')).toEqual([]);
  });

  it('对照：`assets/` 后面跟着空格 `(assets/ )` → 照旧硬伤（和以前一样）', () => {
    expect(all4('[figs](assets/ )')).toEqual([{ rule: 4, severity: 'hard', subject: 'assets', message: '断图：assets' }]);
  });

  it('对照：`assets/` 后面有文件名、图不在 → 照旧硬伤', () => {
    expect(all4('[figs](assets/gone.png) <img src="assets/gone2.png">').map((x) => x.subject)).toEqual(['assets/gone.png', 'assets/gone2.png']);
  });

  it('<img> 里另一个不带引号的属性值含 `src=` 字样 → 认的是真正的 src 属性', () => {
    expect(assetRefs('<img alt=src=assets/real.png src=assets/gone.png>')).toEqual(['assets/gone.png']);
    expect(assetRefs('<img alt=src=assets/gone.png src=assets/real.png>')).toEqual(['assets/real.png']);
    expect(assetRefs('<img a=src=assets/x.png b=src=assets/y.png src=assets/real.png>')).toEqual(['assets/real.png']);
  });

  it('对照：<img> 写了两个 src 属性、第一个不紧跟在 `=` 后面 → 照旧认第一个', () => {
    expect(assetRefs('<img src=assets/gone.png src=assets/real.png>')).toEqual(['assets/gone.png']);
  });

  it('对照：`<img>` 里只有别的属性值里那一处 `src=` → 退回原来的认法，断图照报', () => {
    expect(with4('<img alt=src=assets/gone.png>', [])).toContain(4);
    expect(with4('<img alt==src=assets/gone.png>', [])).toContain(4);
    expect(with4('<img title="see src=assets/real.png" alt=src=assets/gone.png>', ['docs/assets/real.png'])).toContain(4);
  });
});

// 规则 4 的本意是「文档里显示的每张图都得跟着进仓」。`assets/` 打头的引用照旧是硬伤（上面那组）；
// 其余写法的相对图片引用（`chart.png`、`./img/x.png`、`<img src>`）同样按文档所在目录解析去查，
// 查不到就**警告**（不阻断）：图要走 open_folder 的 assets 参数，正文按 `assets/` 打头引用。
describe('规则 4 · 其余写法的相对图片引用（警告，不阻断）', () => {
  const r4 = (body: string, assets: string[] = [], doc = 'docs/a.md') => {
    const zh = doc.replace(/\.md$/, '.zh-CN.md');
    const files = new Map([[doc, `${EN('a')}\n\n${body}`], [zh, ZH('a')]]);
    return lint(snap({ files, assets: new Set(assets) })).filter((f) => f.rule === 4);
  };

  it('`![](chart.png)`：图其实在 docs/assets/ 下，正文没按 assets/ 引用 → 警告，说清该怎么写', () => {
    const f = r4('![chart](chart.png)', ['docs/assets/chart.png']);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 4, severity: 'warn', subject: 'chart.png' });
    expect(f[0]!.message).toContain('chart.png');
    expect(f[0]!.message).toContain('assets/');
    expect(hasHard(f)).toBe(false);
  });

  it('`![](./img/chart.png)` 仓里没有 → 警告', () => {
    expect(r4('![chart](./img/chart.png)', ['docs/assets/chart.png']))
      .toEqual([expect.objectContaining({ rule: 4, severity: 'warn', subject: 'img/chart.png' })]);
  });

  it('`<img src="images/chart.png">` 仓里没有 → 警告', () => {
    expect(r4('<img src="images/chart.png" width="600">'))
      .toEqual([expect.objectContaining({ rule: 4, severity: 'warn', subject: 'images/chart.png' })]);
  });

  it('图真在引用解析到的位置 → 不报', () => {
    expect(r4('![chart](chart.png)\n<img src="./img/x.png">', ['docs/chart.png', 'docs/img/x.png'])).toEqual([]);
  });

  it('子目录文档按**文档自己的目录**解析：在就不报，不在就警告', () => {
    expect(r4('![p](pic.png)', ['docs/sub/pic.png'], 'docs/sub/a.md')).toEqual([]);
    expect(r4('![p](pic.png)', ['docs/pic.png'], 'docs/sub/a.md'))
      .toEqual([expect.objectContaining({ rule: 4, severity: 'warn', subject: 'sub/pic.png' })]);
  });

  it('文件名带空格（%20）和成对圆括号、图在 → 不报', () => {
    expect(r4('![c](my%20chart(1).png)', ['docs/my chart(1).png'])).toEqual([]);
  });

  it('带协议的地址、`//`、`/` 打头的路径、纯锚点都不是相对引用 → 不查', () => {
    expect(r4([
      '![a](https://example.com/a.png)',
      '![b](data:image/png;base64,AAAA)',
      '![c](//example.com/c.png)',
      '![d](/abs/d.png)',
      '![e](#fig)',
      '<img src="https://example.com/f.png">',
    ].join('\n'))).toEqual([]);
  });

  it('普通链接不是图片 → 不查', () => {
    expect(r4('[下载报告](report.pdf) 和 [另一篇](other.md)')).toEqual([]);
  });

  it('写在代码里的例子不算引用', () => {
    expect(r4('用法是 `![图](chart.png)`。\n\n```md\n![图](chart.png)\n```')).toEqual([]);
  });

  it('解析到 docs/ 与仓根 assets/ 之外 → 警告里照实说「这里核实不了」', () => {
    const f = r4('![x](../img/x.png)');
    expect(f).toEqual([expect.objectContaining({ rule: 4, severity: 'warn', subject: 'img/x.png' })]);
    expect(f[0]!.message).toContain('核实不了');
  });

  it('`assets/` 打头的缺图照旧是硬伤，不会再多报一条警告', () => {
    expect(r4('![x](assets/gone.png)')).toEqual([
      { rule: 4, severity: 'hard', subject: 'assets/gone.png', message: '断图：assets/gone.png' },
    ]);
  });

  it('中英两版引用同一张缺的图 → 只报一条', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a')}\n\n![c](chart.png)\n![again](./chart.png)`],
      ['docs/a.zh-CN.md', `${ZH('a')}\n\n![图](chart.png)`],
    ]);
    expect(lint(snap({ files })).filter((f) => f.rule === 4)).toHaveLength(1);
  });
});

describe('规则 5 · 语言方向按比例（新增，警告）', () => {
  it('方向对 → 过', () => expect(rules(snap())).not.toContain(5));

  it('**整篇翻反 → 报**，且严重度是警告不是硬伤（D5）', () => {
    const files = new Map([
      ['docs/a.md', `**English** · [中文](a.zh-CN.md)\n\n这份英文版里全是中文正文，方向反了。`],
      ['docs/a.zh-CN.md', `[English](a.md) · **中文**\n\nThis Chinese version is entirely English prose.`],
    ]);
    const f = lint(snap({ files })).filter((x) => x.rule === 5);
    expect(f).toHaveLength(2);
    expect(f.every((x) => x.severity === 'warn')).toBe(true);
    expect(hasHard(lint(snap({ files })))).toBe(false);
  });

  it('术语表/专名那种中英混排的英文版**不误报**', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a', '\n\nThe folder repo is 敕草仓 and an annotation is 涂归. Everything else is English prose that goes on for a while.')}`],
      ['docs/a.zh-CN.md', ZH('a')],
    ]);
    expect(rules(snap({ files }))).not.toContain(5);
  });

  it('代码块里的中文不算进英文版占比', () => {
    const files = new Map([
      ['docs/a.md', `${EN('a')}\n\n\`\`\`ts\n// 这里全是中文注释\nconst 变量 = 1;\n\`\`\``],
      ['docs/a.zh-CN.md', ZH('a')],
    ]);
    expect(rules(snap({ files }))).not.toContain(5);
  });
});

describe('规则 6 · 分支基点（警告，刻意不阻断）', () => {
  it('从最新 main 切 → 过', () => expect(rules(snap())).not.toContain(6));

  it('落后 main → 警告，**不是硬伤**（pre-push 教训：拦太死把人逼向绕过）', () => {
    const f = lint(snap({ base: { behind: 3, fetchFailed: false } }));
    expect(f).toContainEqual({ rule: 6, severity: 'warn', subject: 'HEAD', message: expect.stringContaining('落后 main 3') });
    expect(hasHard(f)).toBe(false);
  });
});

describe('规则 7 · 改动了 main 上已有的文档（警告）', () => {
  it('全是新文档 → 过', () => expect(rules(snap())).not.toContain(7));

  it('有已在 main 上的 → 警告', () => {
    const f = lint(snap({ onMain: new Set(['docs/a.md']) }));
    expect(f.some((x) => x.rule === 7 && x.severity === 'warn' && x.subject === 'docs/a.md')).toBe(true);
  });
});

describe('规则 8 · PR body 五段（按标题匹配，警告）', () => {
  const good = ['目的地', '直达链', 'TLDR', '待你拍板', '怎么用'].map((s) => `## ${s}\n\n内容`).join('\n\n');

  it('五段齐 → 过', () => expect(rules(snap({ body: good }))).not.toContain(8));

  it('缺一段 → 警告，不阻断（R6：SKILL.md 说「也拦」是文档错了）', () => {
    const f = lint(snap({ body: good.replace('## 待你拍板\n\n内容', '') }));
    expect(f).toContainEqual({ rule: 8, severity: 'warn', subject: '待你拍板', message: expect.stringContaining('待你拍板') });
    expect(hasHard(f)).toBe(false);
  });

  it('**段名只在正文里提一句不算过**（老脚本 grep 整个 body 就算过）', () => {
    const body = good.replace('## 怎么用\n\n内容', '正文里提到怎么用，但没有这个标题');
    expect(lint(snap({ body })).some((f) => f.rule === 8 && f.subject === '怎么用')).toBe(true);
  });

  it('不传 body（巡检场景）→ 不查这条', () => expect(rules(snap())).not.toContain(8));
});

describe('规则 9 · fetch 失败（警告）', () => {
  it('fetch 成功 → 过', () => expect(rules(snap())).not.toContain(9));

  it('**fetch 失败要报** —— 老脚本 `|| true` 静默继续，结论建在陈旧 main 上', () => {
    const f = lint(snap({ base: { behind: 0, fetchFailed: true } }));
    expect(f[0]).toEqual({ rule: 9, severity: 'warn', subject: 'origin', message: expect.stringContaining('fetch 失败') });
  });

  it('它排在最前面 —— 它决定下面所有相对 main 的结论可不可信', () => {
    const f = lint(snap({ base: { behind: 2, fetchFailed: true }, onMain: new Set(['docs/a.md']) }));
    expect(f[0]!.rule).toBe(9);
  });
});

describe('helper', () => {
  it('slugsOf 去重且排序', () => {
    expect(slugsOf(['docs/b.md', 'docs/a.zh-CN.md', 'docs/a.md'])).toEqual(['docs/a', 'docs/b']);
  });

  it('cjkRatio 分母排除空白/标点/数字', () => {
    expect(cjkRatio('中文')).toBe(1);
    expect(cjkRatio('abcd')).toBe(0);
    // 「，。！」不该把占比拉低
    expect(cjkRatio('中文，正文。')).toBe(1);
  });

  it('cjkRatio 空内容不除以零', () => expect(cjkRatio('   \n\n')).toBe(0));

  it('assetRefs 同时认 markdown 与 <img>，并去重', () => {
    expect(assetRefs('![a](assets/x.png) <img src=assets/x.png> <IMG SRC="assets/y.png">').sort())
      .toEqual(['assets/x.png', 'assets/y.png']);
  });

  it('assetRefs 认 `./` 与 `../` 前缀（含 <img> 与引用式定义）', () => {
    expect(assetRefs('![a](../assets/x.png)\n![b](./assets/y.png)\n<img src="../../assets/z.png">\n\n[p]: ../assets/w.png').sort())
      .toEqual(['../../assets/z.png', '../assets/w.png', '../assets/x.png', './assets/y.png']);
  });

  it('headings 不把代码块里的 ## 当标题', () => {
    expect(headings('# 真标题\n\n```\n## 假标题\n```')).toEqual(['真标题']);
  });
});
