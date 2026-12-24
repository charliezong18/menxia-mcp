# AGENTS.md — menxia-mcp

门下的 agent 侧 MCP server。它是什么、为什么做、七个工具各干什么，看 [README.zh-CN.md](README.zh-CN.md) 和 [SPEC.zh-CN.md](SPEC.zh-CN.md)。这一页只写在这个仓库里干活的规矩。

## 测试命令

```bash
npm install                           # 本仓不入库 package-lock.json
npm test                              # tsc + vitest（末尾还会打印里程碑和对照表，不影响结果）
node --test scripts/test-prepush.mjs  # pre-push 旧词闸门的测试
node --test .github/gate/gate.selftest.mjs   # 合并闸自测
npm run acceptance                    # 实机验收：打真实的 GitHub，要本机 gh 登录；CI 里不跑
```

CI（`.github/workflows/tests.yml`）在每个 PR 上跑前四条。**加了新的测试套件，记得在 `tests.yml` 里加一步。**

## 合并：走合并闸，不要自己合

**全套测试没过、或没有独立评审回执，闸门不会合并；两样齐了机器自动合并。** 完整说明和回执格式在 [docs/MERGE-GATE.md](docs/MERGE-GATE.md)，动手开 PR 前读一遍。最短版本：

1. 开 PR（没准备好就开草稿），等 `tests`、`gate-selftest` 变绿。
2. 让一个没参与编写的独立评审 agent 评，改完「必须改」。
3. 对着最终提交贴评审回执（`node .github/gate/gate.mjs receipt review …` 生成）。回执后再推提交，回执作废。
4. PR 转成正式，等闸门自己合并。
5. 该手动合并的只有一种情况：状态 `merge-gate` 已经是 `success`，但说明里写着「请手动合并」（PR 改了 `.github/workflows/`，或 GitHub 没让机器合）。合的时候自己写合并说明，细节见 MERGE-GATE.md。

**不要自己点合并，不要把代码直接推 main。** 主干上现在还没有 GitHub 的硬锁（要仓库主人在设置里加，做法见 MERGE-GATE.md「加硬锁的做法」），所以技术上推得进去，但代码改动会被事后核对抓到并开告警 issue。

提交说明里不要出现跳过 CI 的标记，提到它也不行（GitHub 会照办，这个提交就没有测试了）。

## 规矩

- **`.github/gate/gate.mjs` 和 `gate.selftest.mjs` 是从 menxia-service 原样拷来的**（那边放在 `scripts/gate/`，文件开头注释里写的也是那个路径）。要改判定逻辑先在那边改，评审合并后拷过来，不要在这里单独改。
- **合并闸为什么放在 `.github/gate/` 而不是 `scripts/`：** 本仓的 R7 守卫（`test/guard.test.ts`）会扫 `src/` 和 `scripts/`，不许出现 `src/github.ts` 之外的网络出口——它是一道辅助检查，帮着守住「这个 MCP server 和随它发布的脚本，写远端只走 `src/github.ts` 白名单上的那几条路」（真正的拦截在 `src/github.ts` 运行时）。合并闸不是 server 的一部分：它只在 GitHub Actions 里跑，用的是 Actions 给本仓的临时令牌，管的是本仓自己的 PR，碰不到敕草仓。所以它住在 `.github/` 下，不进守卫的扫描范围，也没有去改守卫。不要把它挪回 `scripts/`，更不要为它给守卫开白名单。
- 用词守 `.githooks/pre-push` 的旧词闸门（启用：`git config core.hooksPath .githooks`）。
- 面向读者的文档成对：`X.md`（英文）+ `X.zh-CN.md`。这一页和 `docs/MERGE-GATE.md` 是写给在本仓库干活的 agent 的规矩，只有中文。
