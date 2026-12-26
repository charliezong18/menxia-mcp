[English](SPEC.md) · **中文**

# menxia-mcp — 门下的 agent 侧 MCP server

设计定稿 · 2026-07-28

配套产品：[`menxia-reader/menxia`](https://github.com/menxia-reader/menxia)（门下，人的一侧）。本仓是 agent 的一侧。

---

## 1. 为什么做

涂归循环的 agent 侧现在住在 `~/.claude/skills/review-loop/`：一份 8KB 的 SKILL.md 加四个 bash 脚本。2026-07-28 刚做过一轮加固——把体例从散文提醒变成脚本闸门，起因是实测「八折漏三折的回奏对标记、十一篇缺双语对」，结论是**文档提醒治不了漏执行**。

这轮要解决的是那次没解决的两件事。

**MCP 不解决「绕过」。** 闸门焊进脚本之后，剩下的漏洞是路由问题——模型可以不走那条路，直接手敲 `gh pr create`。换成 MCP 一样能绕。真正堵死路由的是 PreToolUse hook，见 §7。这两件事要分开做、分开算账，不能把 MCP 当成防绕过的手段。

**MCP 解决的是另外三件：**

| 收益 | 现状的痛 |
|---|---|
| **读批注省 context** | 「读批注」现在是一串 `gh api` 调用加模型自行解析 threads 和 inline position，每次烧掉可观窗口。返回结构化 JSON 能把这块成本压到近零。**这是每次都在付的成本，所以它是头号理由** |
| **防并行互踩** | 2026-07-27 栽过一次——多个 session 同时动 `~/Developer/review`，切走对方分支、把暂存文件卷进别人的 commit。现在的对策是 CLAUDE.md 里一句「并行时各开 worktree」，又一条散文提醒。见 §4.2，机制是文件锁不是单进程 |
| **类型化入参** | 五段 body、slug、双语对能做成 schema 必填，漏参数当场被 MCP 层打回重试，而不是脚本跑到一半报错。真实但收益不大 |

**跨 harness 曾经排在第一，2026-07-29 降级为推测性收益。** 原论证是「skill 只活在 Claude Code 里，agy/CCD/Codex 都发不了折」，而重活正越来越多外包给 agy。Charlie 在评审里定了 agy 不用了、先专心 Claude、Codex「也许接下来、不急」——**于是这条收益今天没有消费者**。它没有变成假的，只是从「立刻兑现」变成了「将来某天可能兑现」，因此不再承担论证重量。上面三条足以支撑这个项目；如果哪天只剩这一条，就该重新评估。

---

## 2. 范围

**做**：`open_folder`（呈折）、`lint_folder`（自查）、`audit_folders`（巡检）、`list_folders`（列折）、`read_comments`（读批注）、`reply_comment`（回话）。

**不做**：

- **画可（squash merge）不做工具。** 那是 Charlie 在门下上点的动作，agent 侧没有理由持有这个能力。
- **交付后的记账不做工具**（tracker 编号、STATUS.md 在途表）——那些散落在不同 vault 位置，属于 skill 的散文职责，不适合固化成 schema。
- **不改 门下 前端。** 本仓与 `menxia-reader/menxia` 只通过 GitHub（PR body 约定、`<!-- happy-session: -->` 标记格式）耦合，不共享代码。

---

## 3. 工具面

统一约定：所有工具的错误返回**面向模型可执行**——「`docs/foo.md` 缺中文对子 `docs/foo.zh-CN.md`」这种，模型读完能直接自己修了重试，不返回 stack trace。

### 3.1 `open_folder` — 呈折

```
title:      string              敕草标题
body: {
  destination: string          目的地（进 vault / 发某仓 issue / 发邮件 …）
  directLink:  string?         直达链
  tldr:        string          TLDR
  decisions:   string          待你拍板
  howto:       string          怎么用
}
docs:       string[]           本机绝对路径，双语一对都要给
assets:     string[]?          本机绝对路径，正文引用的图
sessionId:  string?            覆盖用；不给则服务端自行探测，探不到就不埋
monolingual: boolean?          这折是单语读物，免双语对；登记进 docs/.monolingual
track: {                       折务追踪（review #61 批定，2026-07-31）。不给只警告——但新折别裸奔
  proj: string | string[]      项目 slug（小写字母数字连字符）；起新词前先查现有 proj: labels
  kind: enum                   拍板 / 评审 / 设计 / 读物 / 交付 / 参考——主用途取一
  wait: enum?                  你拍 / 你读 / agent / 闲；缺省按规则推：有待拍板段→你拍，其余（含读物）→你读；读物上架就是等你读，闲＝读毕、由读侧翻
  qian: string[]?              签（主题归堆），如 ["旅行","开发"]；开放集，种子：旅行/开发/身份/工作/健康/钱/文史
  needs: int[]?                本折依赖哪些折的结论
  supersedes: int[]?           本折盖掉/取代哪些折——画可本折时要随手处置它们（#58 僵尸折的教训）
  unblocks: string?            画可后解锁什么，一句话（≤120 字，禁分号/换行/-->）
  due: string?                 截止 YYYY-MM-DD（须为真实日期），贴成 label due:<日期>（#192 Q5）；过期超 14 天巡检会报
}
```

返回：PR 号、PR URL、门下深链 `https://menxia-reader.github.io/menxia/?pr=<n>`、lint 报告。

**`track`（2026-07-31 补，review #61）**：贴三类 label（`proj:` / `kind:` / `wait:`，词表常量**只**活在 `src/track.ts` —— 改名的教训：跨系统契约是裸字符串，两头写死必静默失效；阅读器只认前缀）＋ 往 PR body 尾部焊关系标记 `<!-- menxia-rel: needs=…; supersedes=…; unblocks=… -->`，与 `happy-session` 同族。贴 label 分两步：先按词表定色尽力补建缺的，再一次 `POST …/issues/{n}/labels`（它会把漏网的自动建成默认灰 —— 2026-07-31 对真仓实测）。label 失败只出 warning 绝不报错 —— 折已经呈上去了，把两件事说成一件会引人重呈一折。

**`签`（review #116 补）** 是第四类 label（前缀 `签:`，颜色 `5319e7`，一折可多签），按主题归堆、跨项目跨状态同架，种子七签：旅行/开发/身份/工作/健康/钱/文史。与 proj/kind/wait 不同，签是**开放集**：既不在种子、也不是仓里已有 `签:*` label 的新签照建照贴，但出一条防漂移 warning（不阻断）—— 与 track 缺省只警告同一个哲学。

**`docs` 传路径不传全文**，这是刻意的。同机运行，server 自己把文件拷进它管的 worktree，agent 全程不碰 `~/Developer/review`——互踩才真的堵死。全文经 tool 入参传递不但浪费 token，还会让 agent 保留「我可以自己写进那个仓」的心智模型。

拷入位置：`docs` 落 `docs/<basename>`；`assets` 落 `docs/assets/…`——源路径里出现 `/assets/` 就**保留它后面的整段**，否则用 basename。正文里按 `assets/` 打头的相对路径引用。

**文件只落在临时 worktree 里（2026-12 补）。** `assets` 和 `facts` 与 `docs` 一样只收绝对路径。附件待在 `docs/assets/` 之内，事实档待在 `knowledge/` 之内：保留下来的那一段里不能有 `..` / `.` / 空路径段，也不能有叫 `.git` 的路径段（不分大小写），落点也不能经过 worktree 里的符号链接。所有条目先验完；有一条不合规，整折在拷任何文件之前拒收。

**`monolingual: true`（2026-07-31 补）**：往折自己的分支上的 `docs/.monolingual` **追加**本折的文档路径（不覆盖 —— 从 main 继承来的条目一条都不能丢，丢了那几折下次又被规则 1 判死），随折 merge 进 main，之后从 main 切的折自动继承。这与 `.payload` 同一个模型。

为什么补：D9 加了这个豁免，但**它从加上起一次都没能用上** —— 那是个仓内文件，而 `open_folder` 只把 `docs` 拷成 `docs/<basename>`，没有任何路径能创建或追加它。第三轮跨系统评审记过「登记表文件够不着」，当时归成理论问题；实际后果是 #31（22 章官制史）长期在巡检里报 22 条假硬伤 —— **一个开始报假红的检查，人就学会忽略它**。

（2026-07-30 修正：上一版写的是一律拍平成 `docs/assets/<basename>`。仓里真实布局有子目录——`docs/assets/shots/annotate.png` 等，而 `docs/zhupi-readme.md` 引用的正是 `assets/shots/setup.png`。门下 按文档自身所在目录解析（`render.js:27`），拍平会让这类引用变成断图，而规则 4 会把账算在文档头上、让人去改正文——改完同一篇在两折里说的话就不一样了。）

![呈折流程与它的失败分支](assets/open-folder.png)

图里橙色的三处是**刻意不阻断**的：分支基点落后只警告（阻断会把人逼向绕过闸门）、会话 id 探不到就不埋（绝不编）、body 回读失败也照样返回（PR 已经建了，瞒着更糟）。红色两处才是真正的中止。

### 3.2 `lint_folder` — 呈折前自查

```
docs:    string[]     本机绝对路径
assets:  string[]?
```

返回：结构化 findings[]，每条含 `severity: error | warn`、`rule`、`message`、`file`。规则清单见 §5.1。

**在哪儿跑（2026-12 补）。** 实际交付的 `lint_folder` 收 `worktree` / `ref` / `base`，读的是 git 工作树。`worktree` 只认配置的敕草仓检出目录（`ZHUPI_REVIEW_PATH`）和 `git worktree list` 报出来的、它名下的目录，而且那个目录在盘上得仍是这个仓的工作树（它的 `.git` 指回敕草仓自己的 git 目录）；别的目录一律拒，且不在里面跑 git。`ref` / `base` 只收分支名这样的写法（规矩同分支名，`HEAD` 与 `main` 放行），传给 git 时放在 `--end-of-options` 之后。这几次只读的 git 调用关掉五项设置：文件系统监视（`core.fsmonitor`）、hooks（`core.hooksPath`）、`ext` 传输（`protocol.ext.allow`）、fetch 递归进子模块（`fetch.recurseSubmodules`、`submodule.recurse`）。它们要 git 2.24 以上；git 太旧会照实报成版本问题，不报成体例问题。

**能查的规则少一条。** 现有 `folder-lint.sh` 是在敕草仓工作树里跑的，靠 `git diff origin/main...HEAD` 拿本折文档，因而能做「分支基点」检查。`lint_folder` 拿到的是散落在本机的路径、不在任何相关 git 树里，所以它只跑规则 1-4（双语对 / 互链头 / `.payload` 例外 / 断图）。**「分支基点」只在 `open_folder` 内部跑**——那时 server 已经有自己的 worktree，git 上下文齐备。这个差异要在 `lint_folder` 的返回里显式声明，否则会给出「体例合格」的假安心。

### 3.3 `audit_folders` — 存量巡检

```
（无入参）
```

返回：每折的体例缺口 + 回奏对标记 + draft 状态，外加每折的 `trackNotes` —— 折务四检（review #61）：①僵尸候选（已画可折声明 `supersedes` 的折还开着）②依赖已解锁（`needs` 的折已画可）③`wait:` 漂移（标着「等你」而 needsReply>0 —— 其实在等 agent）④可画可候选（他批过 —— 只认 `fromDesk` 确证，共用账号下别的判据都多报 —— 且批注全处理完）。`trackNotes` 与 `problems` 分开：「依赖已解锁」是好消息不是毛病。计数走列折工具同一条 `readAll` 路径，不另算一遍（design §2）；补充材料（closed 清单、计数）拿不到时四检降级成一条备注、其余巡检照常。**纯只读** —— 处置（close / 画可 / 摘 label）永远等 Charlie。

**~~`fix`~~ —— 2026-07-30 实现时两件事都不能做，于是这个参数没有了。**

- **补回奏对标记**：只补得成**当前**会话的 id，而那不是呈这折的那个会话 —— 是编一个。与 [§4.4](#44-回奏对标记的探测)「探不到就不埋，绝不编；静默指错比没有更糟」直接矛盾，后果是按钮把 Charlie 送进一个不相干的会话。老脚本 `audit-folders.sh:38` 就是这么补的。
- **draft 转正**：GitHub REST 的 `PATCH /pulls/{n}` **不接受 `draft` 字段**，只能走 GraphQL 的 `markPullRequestReadyForReview`；而把 `POST /graphql` 放进写白名单等于开放全部 mutation（删仓、合折都走那一个端点），白名单当场失去意义。改成报一句 `gh pr ready <n>` 让人自己跑。

连带：`PATCH /pulls/{n}` 没有用户了，从写白名单删掉 —— 这个 server 一度只能发两种写请求：建折、回话。（2026-07-31：折务追踪 #61 加了 label 两路 —— 建 label、贴 label —— 总数到**四条**。仍然没有 PATCH/PUT/DELETE：摘 label、改名是处置动作，处置归 Charlie。）

标记检查查的是**值**不是前缀：`<!-- happy-session: -->` 和格式不对的 id 在 门下 那边都渲染不出按钮（`link.js:88`），只查前缀等于报假绿。老脚本 `audit-folders.sh:32` 的 `grep -q 'happy-session:'` 就是这个毛病。

### 3.4 `list_folders` — 列折 / 「他批了吗」

```
state: "open" | "merged"    默认 open
```

返回：折号、标题、分支、**未回批注数**。

### 3.5 `read_comments` — 读批注

```
pr:   number?     不给 = 扫全部 open 折
full: boolean?    默认 false。true = 判正文一律给全文，一条都不截
```

返回：

```
folders: [{
  number, title, headRefName,
  inline: [{ id, path, line, quote, body, inReplyToId, answered: boolean }],
  conversation: [{ id, body, author, answered: boolean }],
  unansweredCount: number
}]
```

**`answered` 由服务端算，不返回原始列表让模型自己判。** 「没有我方 reply 的 inline 批注 = 未处理」这个判断现在靠模型每次重新推，是最容易漏的一步。Charlie 在会话区整条列意见（不划行）也算批注，所以 `conversation` 同样带 `answered`。

**他在会话区写的话读得全。** `conversation[].body` 里凡是要照着办的话一律给全文：还没处理（`pending`）的判、门下因为锚不到行而并入判的涂归（`fromDesk`）从不截断 —— 后者是好几条涂归并成的一条，一截就整条整条地丢。只有**已经记过已处理**的超长判默认只给前 600 字（省 context），而且截断必须是明着的：那一条带 `bodyTruncated: true` 和原文字数 `bodyLength`，输出顶层另附一句 `bodyTruncatedNote`，说明是哪几折、怎么拿全文。传 `full: true` 时会话区一条都不截。他在 GitHub 网页上提交 review 时写的小结（「Review changes」那一栏，不是从门下发出的）只存在于 review 的正文里，同样进 `conversation`（2026-12 补）：原话一字不改，带 `fromReview: true`，`id` 是那条 review 的 id；已处理记录和上面的截断规矩与会话区的判一视同仁。不带他的话的 review 不算：正文为空的、阅读台的固定正文「门下 · N 条」、还没提交的草稿。GitHub 的 review 没有「最后修改时间」，所以他事后改这段小结不会让已处理的记录失效。

### 3.6 `reply_comment` — 回话

```
pr:        number
commentId: number     inline 根批注 id。**必填**
body:      string
```

走 `POST /pulls/{n}/comments/{id}/replies`，接成批注串而不是新开一条。首行的 `**回话**` 前缀由工具焊上（硬约定③），调用方不用自己写；首行是块级构造（围栏 / 列表 / 标题…）时前缀另起一段 —— 门下 把 reply 正文整个过 markdown-it（`cards.js:48`），同一行会把代码块读成行内 code span。

**~~省掉 `commentId` 就是发判~~ —— 这条 2026-07-30 作废（Phase 3 实现时）。** 当天 10:54 立的硬约定①（`guard-reply-body.sh`）禁止 agent 往会话区发判：agent 发的判与 Charlie 的在 API 里完全同形（共用账号），会变成 `list_folders` 里清不掉的假待办 —— 实测 13 条 `needsReply` 里 7 条是 agent 自己的话，多报 77%。守卫比本节新且有实测数据，按守卫来。折级小结**在聊天里说**，要留档的元数据写进 `docs/<slug>.md` 正文。

工具面上**根本没有发判这个能力**（不是靠描述劝阻）：`WRITE_ALLOWED` 里就没有 `POST /issues/{n}/comments`。

另外两条 Phase 3 加的 —— **三个 PreToolUse hook 只挂在 Claude Code 的 Bash 工具上，MCP 调用从它们旁边过去**，那些闸门必须在这一侧再实现一遍，否则 Phase 3 的净效果是「把呈折搬到了一条没有闸门的新路上」：

- **已画可/已关的折直接拒**（`guard-closed-folder` 那条）。2026-07-29 #23 实测：折已 merged 时 agent 照常回话，命令全部成功而结果是零。
- **`commentId` 若是一条 reply，自动换成它的根**。GitHub 会不会归一化未知，而万一不会，门下 会把它当孤儿另起一张没有引文的卡（`anchor.js:165`）。

---

## 4. 架构

Node 20 + TypeScript，`@modelcontextprotocol/sdk`，stdio transport。

### 4.1 装法

MCP 配置里写绝对路径：

```json
{ "command": "node", "args": ["/Users/charliezong/Developer/menxia-mcp/dist/index.js"] }
```

**不用 `npm link`。** 2026-07-24 栽过——全局单指针被抢走，线上回退，收拾半天。全局单指针类操作一律不进这个项目。

敕草仓（默认 `charliezong18/review`）与本地 checkout 路径（默认 `~/Developer/review`）走环境变量 `ZHUPI_REVIEW_REPO` / `ZHUPI_REVIEW_PATH`，不硬编码——本仓是公开的。

### 4.2 并发：文件锁，不是单进程

**先纠正一个想当然：stdio 型 MCP server 是每个会话各起一个进程，不是共享常驻的**，所以它天然做不到跨 session 排队。要防互踩得靠：

- 锁 `~/Developer/review`（锁文件放仓外：`~/.zhupi-mcp/review.lock`）
- 每次 `open_folder` 在锁内开临时 worktree，用完即收
- 锁等待超时返回可读错误，让调用方知道是另一个 session 在呈折，而不是挂死

`worktree.ts` 是**唯一**碰 `~/Developer/review` 的模块。

**~~`flock`~~ —— 2026-07-30 实现时发现这台机器上没有。** 本节原文写的是 `O_EXLOCK | O_NONBLOCK`。实测 Node v25.2.1 的 `fs.constants` 里**没有 `O_EXLOCK`**（`O_*` 只有 RDONLY / WRONLY / RDWR / CREAT / EXCL / NOCTTY / TRUNC / APPEND / DIRECTORY / NOFOLLOW / SYNC / DSYNC / SYMLINK / NONBLOCK），macOS 也没有 `flock(1)` 可以 shell 出去。照着写会得到 `O_CREAT | O_RDWR | undefined | O_NONBLOCK` —— `undefined` 在按位或里当 0，**锁标志静默消失，得到一把永远锁不上的锁，而且全部测试照绿**。

现在的做法：`O_EXCL` 原子建锁文件，里面记 `{pid, at}`，三条判活任一成立就当陈旧可抢（内容读不出来 / pid 已死 / 超过陈旧阈值 —— **从 git 超时预算推导，不是写死的 5 分钟**：`staleMs()` = 3× 单次 git 调用超时 + 60s 余量，硬底 600s，判定时现算，所以调大 `ZHUPI_GIT_TIMEOUT_MS` 阈值跟着涨；一次合法持锁跨 fetch → commit → push 最坏可达 ~540s，旧的 300s 兜不住）。**崩溃后不死锁靠的是判活，不是内核放锁** —— 这条差别决定了必须有一条真 `SIGKILL` 持锁子进程的测试，而不是断言「应该能拿到」。

抢陈旧锁走 rename-aside，且三处必须成对存在（缺一条就会让两个进程同时进临界区，三条都是评审推演出来的，各配了一条接缝测试）：

| 防御 | 不做会怎样 |
|---|---|
| 拿到锁后回读确认 pid 是自己的 | 别人在建锁与回读之间挪走了它，我揣着一把不存在的锁往下走 |
| 挪走后核对挪到手的是刚才判陈旧的那一个 | B 判陈旧被调度走 → A 抢到并进入 → B 醒来挪走 A 的**有效**锁，两个人同时在里面 |
| 释放前确认锁还是自己的 | 我持锁超过 5 分钟（一次慢 push）被 B 抢走，我收工时一句 `rmSync` 删掉 B 的有效锁 |

跑 git 的子进程**必须带超时**（180 秒，env 可覆盖）：真机上 `commit.gpgsign=true` 会等 pinentry 弹窗、仓里的钩子也可能等输入，没有超时就是 server 永远挂着**而且锁还在手上**，别的会话跟着一起死。

![两个会话如何被锁串起来](assets/concurrency.png)

### 4.3 GitHub 接入

Octokit，token 从 `gh auth token` 现取，不另管一份 PAT——机器上 `gh` 早就认证好了，多一份 PAT 就多一个过期源。401 时重取一次再重试。

（门下 前端用 fine-grained PAT 是因为它跑在浏览器里，没有 `gh` 可用。两边不共享凭据，也不该共享。）

### 4.4 「回奏对」标记的探测

`happy-session-id.sh` 的原理是从自身进程沿 ppid 往上爬，拿每一级 pid 撞 `~/.happy/sessions.json` 里各会话记的 hostPid。

stdio 模式下 MCP server 是 Claude Code 的子进程，这条链**碰巧仍然成立**。但它脆：

- 非 Claude Code 的调用方根本没有 happy 会话，永远探不到
- `sessions.json` 只累加不清理（实测 114 条全标 running），陈旧记录的 hostPid 早被 OS 回收给别的进程，撞上就会给出**错的**会话 id

原脚本对此的处置是：命中后再验一句「这个 pid 现在跑的确实是 happy」。这条必须原样保留。

**策略：探不到就不埋，绝不编。** 按钮不出现而已；静默指错比没有更糟。另留 `sessionId` 入参给外部调用方显式传。

**这整节的分量在 2026-07-29 被调低了。** Charlie 的定性：「能回回，不能回，有这个文档在任何一个 agent 里也能讨论」——**真正的兜底是文档自包含，不是这个按钮**。所以 ppid 探测将来失效不算事故，也不值得为它加任何补偿机制（见 OPEN-QUESTIONS）。

### 4.5 模块切分

| 模块 | 职责 | 依赖 |
|---|---|---|
| `lint.ts` | 体例检查，**纯函数**：吃文件清单 + git 信息，吐 findings[]。无 IO | 无 |
| `worktree.ts` | flock + 临时 worktree 生命周期。唯一碰 review 仓的地方 | fs, child_process(git) |
| `body.ts` | 五段 body 组装、标记焊入、**自核**回读 | github.ts |
| `session.ts` | ppid 爬取，探不到返回 null | fs, child_process(ps) |
| `github.ts` | Octokit 包装 | @octokit/rest |
| `index.ts` | tool 注册与入参校验，不含业务逻辑 | 全部 |

`lint.ts` 无 IO 是刻意的——它是规则最多、最需要密集单测的一块，把 IO 挡在外面才测得动。

---

## 5. 移植验收

门下 自己那次 vanilla JS → Preact 迁移的头号风险是「修过的东西悄悄丢失」，为此做了三轮逐条核实存活。这次重写同样适用。

### 5.1 照实现移植，不照文档移植

读完 `folder-lint.sh` 与 `open-folder.sh` 实现，**已确认三处文档与实现的漂移**——这是本条规矩的直接证据，移植时必须以下表的「实现真相」为准，另见 §5.3 已决事项。

| # | 规则 | SKILL.md 声称 | 实现真相 |
|---|---|---|---|
| 1 | 双语一对 | 「**先判原文语言再定方向**——对外草稿本来就是英文，反了就白翻」 | **只查两个文件都存在**，不查内容语言。方向判错完全不拦 |
| 2 | 互链头 | 英文版首行 `**English** · [中文](<slug>.zh-CN.md)`；中文版首行 `[English](<slug>.md) · **中文**` | 一致，逐字符匹配（`grep -qxF` / 锚定正则） |
| 3 | **`.payload` 例外** | **文档里没有这条** | `docs/.payload`（或 `.payload`）登记的「待发正文」免英文版互链头（加了会把那行一起贴进对外 issue）；但其中文版**必须**含「不要从本页复制」横幅，缺则报错 |
| 4 | 图一起搬 | 正文引用的 `assets/**` 必须真在仓里 | 一致，但只匹配 markdown 链接语法的引用，**HTML `<img src>` 不查**；且**不跳过代码块与 inline code**，见下 |
| 5 | 分支基点 | 「警告 + 列出已在 main 上的文档」 | 一致，刻意不阻断（阻断会把人逼向绕过闸门，pre-push 那次的教训） |
| 6 | PR body 五段 | 「**缺项也拦**」 | **只 `echo ⚠` 到 stderr，照开不误**。脚本第 27 行注释也写「缺项也拦」，与第 29 行代码自相矛盾 |
| 7 | 不许 draft | `audit-folders.sh --fix` 转正 | 一致 |

另外三处实现问题，移植时保留或明确改掉：

- **断图检查不跳代码块与 inline code——本折亲身踩到。** 这份 spec 第一次呈折就被 lint 拦下，报了两张「断图」，实际是正文里用来说明规则本身的字面量例子（写在 inline code 里）。一篇讲 lint 规则的文档过不了 lint，因为 lint 不认代码跨度。**TS 版扫图片引用前必须先剥掉 fenced code block 与 inline code**——这与 §5.3 #1 的语言检测用的是同一套剥离逻辑，应共用一个 helper。当时的绕法是改写正文措辞躲开字面量，那是权宜。
- `git fetch -q origin ... || true`：网络失败时**静默继续**，此时 `origin/main` 是陈旧的，基点检查基于旧数据得出结论。TS 版应至少把「fetch 失败、结论可能过期」作为 warn 报出来。
- 五段检查用 `grep -q "$sec"`，即**段名出现在 body 任何位置**即算通过，不要求是标题。TS 版应按标题匹配。

### 5.2 Differential test

拿现存的全部 open 折加一批故意造坏的样本（每条规则至少一个必失败用例），**老脚本与新 TS 各跑一遍，输出逐条对齐**。

有差异只有两种结局：是 bug 就修；是刻意改进就写进本文档说清为什么。目前已知的刻意改进有两处：**#1 加语言方向比例检测**（§5.3）、**#4 图片引用兼查 HTML `<img src>`**。**对不齐不许上线。**

顺带一个白拿的好处：macOS bash 3.2 没有 `mapfile`、没有关联数组这类坑在 TS 里根本不存在（`folder-lint.sh` 顶部专门注释了这点）。但这也意味着**不能照抄逻辑结构**——bash 版里那些 `while read` 子 shell 变量不回传的规避写法（第 74-77 行把 FAIL 写进临时文件再 grep 回来）在 TS 里是纯噪音，重写时逻辑要重新组织，因此更要靠 differential 兜底。

### 5.3 已决（2026-07-28 Charlie 拍板）

- **#1 语言方向：按比例查。** 先剥掉 fenced code block 与 inline code，再算剩余正文的中日韩字符占比——英文版 >30% 报错，中文版 <30% 报错（顺带能抓漏译）。选比例而非「出现成段中文即报错」，是因为术语表、专名、中英混排的行撑不到阈值，误伤基本躲得开；而整篇翻反了必被抓。**这是相对现有脚本的收紧**，在 differential test 里属于「刻意改进」，见 §5.2。

- **#6 五段缺项：警告，不拦。** 即代码是对的，**错的是文档**——SKILL.md 体例表第 5 行与 `open-folder.sh` 第 27 行注释都把它写成了「拦」。理由：body 段落是给人读的，缺了不会像双语对那样直接搞坏 门下 的功能；而拦得太死会把人逼向绕过闸门（pre-push 那次的教训）。**这不属于移植工作，是一笔欠账的文档修正**，进 §8 Phase 4 一并还。

---

## 6. 测试

- **`lint.ts` 单测（vitest）**：§5.1 每条规则至少一个通过用例 + 一个必失败用例。这是唯一强制覆盖的模块。
- **Differential test**：§5.2，作为一次性上线闸门保留在仓里，可重跑。
- **`body.ts` 自核路径**：`gh` 有静默吞 body 的前科（`open-folder.sh` 第 42-45 行专门为此写了回读校验），须有一个 mock 掉「创建成功但 body 丢了」的用例。
- **`session.ts`**：陈旧 hostPid 撞到别的进程时必须返回 null 而不是那个 id。
- 不追求 `github.ts` / `worktree.ts` 的高覆盖——它们薄且重 IO，靠上面三块和实机跑一遍站住。

---

## 7. Hook（Phase 0，**2026-07-28 已上线**）

`~/.claude/skills/review-loop/guard-pr-create.sh`，挂在全局 settings.json 的 `PreToolUse(Bash)`。命中即拒：

- `gh pr create` 冲着敕草仓去的
- `gh api -X POST .../pulls` 同上

两条判据：**① 命令段里点名了敕草仓；② 没点名，但 `cd` 进的目录（或会话 cwd）的 origin 是敕草仓**——第二条堵的是最可能的绕法「`cd <worktree> && gh pr create`」。读操作（`pr view` / `pr list` / GET pulls）和别的仓一概不拦。

拒绝信息指向当时的正确入口——现在指 `open-folder.sh`，Phase 4 后改指 MCP 工具。

**上线过程连踩三次误伤，每次都是同一个病根——把「字符串里出现」当成了「这条命令要执行」。全记在这，因为 MCP 版重写这段逻辑时会原样再踩一遍：**

1. **按命令段判，不按整串判。** 第一版扫整条命令字符串，`gh pr create -R 别的仓 && gh pr view -R 敕草仓` 被误拦——两个关键词分属不同段。改成按 `&& || ; |` 切段后逐段判。
2. **段首必须真是 gh 调用。** 第二版拦了守卫作者自己的 `git commit`——commit message 里写了那个命令名，而 cwd 恰好在敕草仓 worktree 里，两条判据凑齐。现在会先剥掉前导空白、env 赋值、`bash -c` 包壳、绝对路径前缀，再要求剩下的部分**以 `gh` 开头**。`git commit -m "...gh pr create..."`、`echo`、`grep` 全部放行。
3. **剥壳的 sed 必须用 `-E`。** BSD sed（macOS 自带）的基本正则不支持 `\|` 交替，写了那条规则等于完全失效——`bash -c '...'` 包壳绕过一路畅通，而且**静默**，只有测试能发现。`folder-lint.sh` 顶部专门警告过同一类坑，还是又踩了一次。

配套的 `guard-pr-create.test.sh` 有 21 条用例（10 条该拦 / 11 条不该拦），改守卫前先跑它。

![路由守卫的判定树](assets/guard.png)

图里标 (1)(2)(3) 的步骤，每一步都是被一次真实误伤逼出来的——**这棵树没有一个节点是设计出来的，全是撞出来的。**

这条独立于 MCP，先上先见效。它才是「更固定」的正解；MCP 是换载体，不是防绕过。

---

## 8. 落地顺序

| 阶段 | 内容 | 为什么这个顺序 |
|---|---|---|
| **0** ✅ | Hook 焊死路由（2026-07-28 已上线，见 §7） | 不依赖 MCP，立刻见效 |
| **1** | server 骨架 + `list_folders` + `read_comments` + `mark_handled` | 前两个**只读**；`mark_handled` 只写本地状态文件、不碰远端，可 `undo`。省 context 的收益马上兑现 |
| **2** | `lint_folder` + §5.2 differential test 对齐 | 检查逻辑先站稳，才敢让它管写入 |
| **3** | `open_folder` + `audit_folders` + `reply_comment` | 写入侧，含 flock/worktree/标记自核 |
| **4** | 脚本退休；SKILL.md 瘦成「名词表 + 指向工具」；hook 改指 MCP；**还 §5.3 #6 那笔文档账**（SKILL.md 体例表第 5 行与 `open-folder.sh` 第 27 行注释里「五段缺项也拦」是假的，改成「警告」） | 收尾 |

每阶段结束跑一次实机（真开一折 / 真读一次批注），不靠单测断言「能用」。

---

## 9. 风险

| 风险 | 处置 |
|---|---|
| 重写丢失既有修复 | §5.1 逐条实现清单 + §5.2 differential test |
| 跨 harness 今天没有消费者 | 已知并接受（§1）。项目靠另外三条收益立住；若哪天只剩这一条，重新评估 |
| ppid 探测在未来 Happy 版本失效 | 探不到就不埋（已有策略），失效表现为按钮消失，不会指错 |
| 公开仓泄露私有信息 | 本仓不含任何文档内容；`charliezong18/review` 仓名可配置，默认值写在 README 而非硬编码 |


### 5.4 刻意改进登记表（2026-07-30 补全，Phase 2 三轮评审后）

§5.2 说「是刻意改进就写进文档说清为什么」。实现时登记表漏了三处，全部是
「老的拦、新的放」这个**危险方向**（第二轮评审抓到）：

| 差异 | 老 | 新 | 为什么 |
|---|---|---|---|
| 首行带 BOM | 拦 | 放 | JS 的 `trim()` 按规范吃掉 U+FEFF |
| 首行 CRLF | 拦 | 放 | 同上，`trim()` 吃掉 `\r` |
| 首行尾随空格 | 拦 | 放 | 同上 |

这三处现在**无所谓了** —— 第三轮读 门下 源码发现互链头规则的立身理由是假的
（`lang.js` 只按文件名配对，从不读首行），判据已改成「链接目标解析后指对文件」，
写法差异一律降为警告。

**第三轮改掉的三条规则（都是与 门下 实际行为错位）**：

1. **规则 2 从「逐字符」改成「点得到对面」，硬伤降为警告**（写法差异那部分）。
   实测它正拦着 #12，而 #12 在门下上渲染完全正常。
2. **规则 4 的图片引用改成相对文档自身目录解析**，与 `menxia/src/render.js:26` 一致。
   上一版一律按 `docs/` 拼 —— 子目录文档的图 **lint 说在、门下 显示断图**，方向是漏报。
3. **规则 1 新增 `docs/.monolingual` 登记豁免**。修掉老脚本的假通过 bug 之后规则 1
   第一次真正生效，于是 #31（22 章中国官制史）被判 22 条硬伤 —— 而没人会把它翻成英文。

**2026-08-08 追加第四条（规则 4 的第二次收紧）**：

4. **规则 4 的提取器认 `./` 与 `../` 前缀；`assets` 索引的键改成仓根相对。**

   | 差异 | 老 | 新 | 为什么 |
   |---|---|---|---|
   | 正文写 `../assets/x.png` | **放行**（三个正则都要求字面以 `assets/` 开头，根本没提取） | 查 | 漏报，正是规则 4 唯一要防的那件事 |
   | `docs/assets/x.png` 与仓根 `assets/x.png` | 同一个键（snapshot 与 lint 两侧都剥 `docs/`） | 两个键 | 塌成一个等于「引错了那一半也算对」 |

   病历：review #122 呈折时图被 `assetTarget()` 放进 `docs/assets/`，正文却按老布局写
   `../assets/<slug>/`。**lint 的 findings 与 warnings 都是空数组**，断图一路推到远端，
   靠人肉回读才发现。方向是漏报。

   为什么必须同时索引仓根 `assets/`：敕草仓里两种布局并存且都在正常渲染 —— 新折的图在
   `docs/assets/`、正文写 `assets/p.png`；guanzhi / glacier 指南 / vox 的图在仓根
   `assets/<proj>/`、正文写 `../assets/<proj>/p.png`。只放宽提取器而不补索引，
   那几个老项目再呈折会被判**假断图（硬伤）**，比漏报更疼。

   **报出来的路径仍剥 `docs/` 前缀**（只是显示层，不是查找键）：differential 按
   `断图：<路径>` 的字符串跟 retired bash 对齐，不剥的话整条规则 4 都对不齐 —— 而 §5.2
   明说把整条规则 4 白名单化会让真正的断图回归悄悄溜过去。**实测差分结论改前改后逐字一致**
   （30 折真实语料，未归类差异恒为 8 处，全在规则 1）。

   已知残留（写在这儿而不是悄悄留着）：`normalizePath` 处理 `..` 用 `out.pop()`，
   越过仓根时静默截断，于是 `../../assets/x.png` 与 `../assets/x.png` 解析到同一处。
   要判出来得给 `normalizePath` 加下溢检测，属于扩大范围，暂不做。

**2026-12 追加第五条（规则 2 / 4：引用目标的边界照 GitHub 的认法）**：

5. **合法的引用写法不报。** 链接和图片的目标不再「到第一个 `)` 为止」：

   | 写法 | 老 | 新 |
   |---|---|---|
   | 文件名带成对圆括号：`assets/shot(1).png`、`\(` `\)` 转义 | 截成 `assets/shot(1` → 假断图（硬伤） | 整个文件名 |
   | 尖括号包着的目标里有括号或空格：`<assets/shot (1).png>` | 同上 | 整个文件名 |
   | `<img src="assets/site plan.png">`（带引号、文件名有空格） | 截到空格 → 假断图 | 取到配对的引号 |
   | `<img>` 里除了 src 还有别的属性带着 `src=` 字样：`data-src="…"`，或某个引号值里写了 `src=…` | 取标签里最后一处 `src=` 字样 → 可能查到别的属性上去，真正的 src 反而没查 | 认 src 属性本身：别的属性的引号值整段跳过，`data-src` 不算，src 写了两遍的认第一个（浏览器也是这样），紧跟在 `=` 后面的 `src=`（别的属性不带引号的值，如 `alt=src=…`）在它后面还有 src 属性时也不算；属性之间不留空白、用 `/` 隔开的照认。这样认不出 src 的标签（比如引号配错了对）退回「`>` 之前第一处 `src=`」 |
   | 互链头里对面的文件名写成百分号转义、尖括号、带成对圆括号 | 逐字比不上 → 硬伤 | 收拾后再比，点得到就不是硬伤（写法与体例不同照旧只警告）。放宽的只有这三样：得是写完整的 `[文字](目标)`，尖括号要成对，查询串、锚点照旧逐字比 |

   同一行里括号配不上对时退回老认法。真实语料（敕草仓 main 上的全部文档）改前改后 findings 逐条一致。

   反方向的也登记在这儿（以前不查、现在查，`assets/` 下的图不在仓里就报）：目标前面留了空格、制表符或换了行的，开头的 `<` 后面留空白的也算（`]( assets/x.png)`）；`assets/` 这个前缀有哪一部分写成百分号转义的（`%61ssets/x.png`）；目标中间夹着 `>` 的（`](assets/x.png>y)`：这一种以前也查，但只认到 `>` 为止，查的是 `assets/x.png`；现在整个 `assets/x.png>y` 都算文件名，和 GitHub 的认法一样）；尖括号包着的目标后面没有收尾的 `)` 的；写在前一个没收尾的链接里面的 `](`；`<img src=" assets/x.png">` 引号里开头留了空格的。照 GitHub 的认法这些多数就是在引那张图，图不在就是断图。

   已知的过头，都出在上面这些新查到的写法里（图在仓里、或者目标只是目录本身，也会报）：

   - 同一段文字不留开头的空白时本来就报的，留了空白现在也报，所以只去掉空白不管用：标题用圆括号包着的 `]( assets/x.png (标题))`（标题改用引号）；指到目录本身、后面又跟着空格、标题或查询串的 `]( assets/ )`（写成 `](assets/)`，斜杠后面什么都不跟）；文件名带圆括号、收尾的 `)` 落在下一行的（收在同一行）。
   - 只在 `](` 和目标之间换了行时：文件名带圆括号的（`assets/shot(1).png`），尖括号包着的目标后面带标题的（`<assets/a b.png> "t"`）。把目标和 `](` 写在同一行就不报。
   - 前缀写成百分号转义的：同一段文字把 `assets/` 照常写时会报的，转义了也报（标题用圆括号包着的 `](%61ssets/x.png (标题))`，标题改用引号）；指到目录本身的也会报（`](%61ssets/)`，写成 `](assets/)`）。

**2026-12 追加第六条（规则 4 补一个警告档：其余写法的相对图片引用）**：

6. 规则 4 的本意是「文档里显示的每张图都得跟着进仓」，而硬伤那一档只查得到 `assets/` 打头（含 `./`、`../` 前缀）的引用。`![](chart.png)`、`![](./img/x.png)`、`<img src="images/x.png">` 这些写法以前完全不查，图没进仓也一路呈上去。现在同样按文档所在目录解析：

   | 情形 | 结果 |
   |---|---|
   | 解析到的文件在仓里 | 不报 |
   | 解析到 `docs/` 或仓根 `assets/` 之内，仓里没有 | **警告**（不阻断），写明正文原样、解析到哪儿、该怎么写 |
   | 解析到这两处之外 | 警告，照实说「这里核实不了」（快照只索引这两处） |

   **为什么是警告不是硬伤**：`open_folder` 只会把图放进 `docs/assets/`。判成硬伤的话，正文里相对图片路径是写给别处用的稿子（比如替别的仓起草的 README）就没有合规的办法呈上来，只能改正文；「拦太死把人逼向绕过闸门」是这个项目记着的教训，新查的东西先当警告跑。`assets/` 打头的缺图照旧是硬伤，一条不变。

   范围：只认图片（markdown 的 `![…](…)` 和 `<img>`），普通链接不算；带协议的地址、`//` 或 `/` 打头的路径、纯锚点不查；引用式图片（`![x][k]` 配 `[k]: …`）只在目标以 `assets/` 打头时查（照旧）。

**规则 5 的实测**（27 个双语对全量）：误报率 **0/27**，但判别力也接近 0 ——
中位数要漏译 40% 才报警，6 篇漏译 95% 都不报，且它结构上看不到单语文档
（29 个单语 slug 里 25 个是「中文躺在英文槽」）。阈值不用改（0 误报，当 warn 跑没成本），
但**别把它当「语言方向的保险」写进文档** —— 它目前只能抓「整篇一个字没翻」。

### 5.5 Phase 3 的刻意改进登记表（2026-07-30）

写入侧同样适用 §5.1「照实现移植」。下面每一条都是**新实现与老脚本行为不同**，
逐条写清为什么，免得日后被当成 bug 修回去。

| # | 老脚本 | 新实现 | 为什么 |
|---|---|---|---|
| 1 | lint 在分支已推上去之后跑 | **lint 卡在 commit 之后、push 之前** | `snapshot.ts` 读的是提交过的内容，不 commit 没得测；而在 push 前停住，不合格时远端一片干净。老脚本做不到 —— 它跑的时候分支早被人手推上去了 |
| 2 | `audit-folders.sh --fix` 补回奏对标记 | **不补** | 只补得成当前会话的 id，那是编一个（§3.3、§4.4） |
| 3 | `--fix` 把 draft 转正 | **只报，给命令** | REST 不支持，只能 GraphQL；开放 `POST /graphql` 等于开放全部 mutation |
| 4 | `guard-reply-body.sh` 对缺 `**回话**` 前缀的做法是**拒绝** | **焊死**（自动补） | 「文档写了照样能跳过，所以焊进动作本身」（§3.1 的同一条理由）。代价是块级构造要自己接住 —— 首行是围栏 / 列表时前缀另起一段 |
| 5 | 图一律落 `docs/assets/<basename>` | 源路径里有 `/assets/` 就**保留它后面整段** | 仓里真实布局是 `docs/assets/shots/*.png`，拍平会让既有文档的引用变断图，而规则 4 会把账算在文档头上 |
| 6 | 巡检 `grep -q 'happy-session:'` | 查标记的**值** | 前缀在、值不合格时 门下 渲染不出按钮，只查前缀是报假绿 |
| 7 | 分支已存在一律「换个 slug」 | **本地有 / 远端有分开说**；「本地有、远端没有」再按来路分开认（2026-12 补） | 来路有三种，说的话和给的命令各不相同：① git 给这条本地分支记的上游是 origin 上的同名分支——经本工具呈成功后留下的就是这个样子（成功后本地分支留着，是用 `push -u` 推的）；判据只是这条上游记录，手工 `git checkout` 一条远端分支、手工 `push -u` 也会记成一样的，所以分支上可能有本工具没推过的提交。后来折关了、远端分支删了——同名重呈是正当的：本次 fetch 成功确认远端没有之后，先把旧本地分支指着的提交另存到 `refs/menxia/replaced/<分支>/<提交>`（只存不删；存不成就不换，照实报），再把旧的本地分支换成这次的，照常推；旧提交不在远端主干里时，结果的 `warnings` 里有一句说它另存在哪儿、怎么看。换了之后只要没推上去（换的那一步没成、体例没过、push 没通），本地分支放回原样；fetch 没成功就不换，报出来等网络；② 上次呈折停在中途，临时 worktree 还检出着它——报出来，给的清理命令先收那个 worktree 再删分支，照着跑必须能成；③ 别的工作树正检出着它，或它不是本工具推上去过的——不动它，照实报。另：push 失败后临时 worktree 一律收掉，本次新开的本地分支删掉（① 里被换的那条放回原样），提示是「原样重试」；提示里的命令照着粘贴就能用，路径和分支名都按 shell 的规矩加引号 |
| 8 | `open-folder.sh` 写 `PARITY.md` 台账 | **不写** | 新工具不跑老 bash lint，没有可对账的东西 —— D1 的「连续 10 次」计数因此冻死。**当晚换了判据**（Charlie 拍板）：改成「九条规则各自的必失败样本都被新实现拦下」，跑 `npm run retire-gate`，九条逐条变异全部变红。见 [PARITY.md](PARITY.md) |
| 9 | `SKIP_LINT=1` 无条件关闸逃生口 | **没有** | 尚未决定。这个项目自己记着「拦太死把人逼向绕过闸门」，所以缺这个口子是个已知的账，不是设计 |
| 10 | 退休判据 = 连续 10 次呈折零分歧（D1） | **每条规则一个必失败样本**（`scripts/retire-gate.mjs`） | 老判据同日三头都断：样本没判别力（88% 的折两边都零硬伤）／被当权威的老脚本本身有假通过 bug（`folder-lint.sh:58`）／呈折搬进 MCP 之后计数冻死。新判据测的是「新实现真的在拦」，且规则被删被降级时当场变红 |

**8 已经解决**（当晚换判据，见第 10 行）。**9 还欠着** —— 逃生口的事没定。
**另有一件不在这张表里、也还欠着的：仓侧 CI**（BACKLOG ⑤：呈折闸门防手滑不防绕过，
实测 6 条旁路，真闭合只有把判据下移到 main 上一条路，但要先跟 Charlie 确认）。
