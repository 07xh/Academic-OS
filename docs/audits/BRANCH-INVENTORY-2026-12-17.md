# Academic-OS 分支与 PR 清理盘点（2026-12-17）

## 范围与原则

本报告只做 GitHub refs / Pull Request 元数据盘点，不删除分支、不关闭 PR、不改写 Git 历史。分支名称、是否已合并、是否存在重复 SHA，都不能单独证明该分支可以删除；必须再核对它相对 `main` 的独有提交、是否承担备份/归档用途，以及是否有未合并 PR。

## 仓库快照

| 指标 | 数量 |
|---|---:|
| 分支 refs | 559 |
| 开放 PR | 47 |
| 已关闭 PR | 467 |
| 已合并 PR | 396 |
| 已关闭但未合并 PR | 71 |
| 名称带 backup/archive/old/temp 等特征的分支 | 29 |
| 分支保护状态为 enabled 的 refs | 0 |

GitHub API 分页读取了 6 页分支（前 5 页各 100 条，第 6 页 59 条）以及 5 页已关闭 PR。分支列表与 PR 详情不是原子快照：其中 PR #528 的分支列表记录曾返回旧 SHA，而单分支查询和 PR 详情返回当前 SHA。因此以下“与 PR head 匹配”数量仅用于盘点，不作为删除授权。

## PR-head 对照

按当前 API 快照，将分支名称与 PR head ref 对照：

- 47 个分支名称匹配开放 PR head。
- 395 个分支名称匹配已合并 PR head。
- 69 个分支名称匹配已关闭但未合并 PR head。
- 48 个分支名称未匹配到上述 PR head；其中包括 `main`、显式备份/归档、APK/CI 产物及其他历史工作分支。

以上分类存在 API 快照时间差；未匹配不等于无用，也不等于可删除。

## 可审查的删除候选（不是删除授权）

在 559 个分支 refs 中，筛出 **321 个 Git 层面的删除候选**，同时满足：

- 当前分支 HEAD 与一个已合并到 `main` 的 PR head SHA 完全相同；
- 该 PR 的 base 是 `main`；
- 分支不是任何开放 PR 的 head，也不是任何开放 PR 的 base；
- 分支名不含 backup/archive/apk/release/qa/ci/snapshot/old/legacy/temp/tmp 等保留提示。

其中 38 个分支名含 `ticktick` 或 `wechat`，先作为当前维护范围的历史引用保留审查，不建议优先删除；其余 283 个也只是候选，不代表用户已批准删除。

完整逐分支清单：[`BRANCH-DELETE-CANDIDATES-2026-12-17.csv`](./BRANCH-DELETE-CANDIDATES-2026-12-17.csv)。每行包含分支名、HEAD SHA、已合并 PR 编号、合并时间和范围提示。该 CSV 是审查清单，不是自动删除脚本。

即使 HEAD 已合并到 main，分支仍可能是用户有意保留的功能快照、历史回滚点或复现入口；删除前仍须逐项确认。

## 需要保留的分支类型

1. **显式备份与归档**：例如 `archive/pre-trim-2026-12-14`、`backup/android-r35-before-upstream-rebase`、`backup/android-ui-before-reset-20261125`。这些分支应先保留，不能按“无 PR”删除。
2. **APK/发布快照**：例如 `apk-v0.7.7-20261105`、`apk-xiaoxu-v081-20261105`、`release/xiaoxu-android-v0.8.11-rc1`。删除前必须确认对应产物是否已归档到 Releases / Actions Artifacts，以及是否仍用于复现。
3. **QA/CI 分支**：大量 `qa/`、`ci/` 分支可能是历史验收证据或自动化产物。不能仅凭命名批量删除。
4. **旧校园功能实验**：`feat/`、`fix/`、`refactor/` 分支可能包含当前 main 没有的独有实现，即使已关闭 PR，也需先审查提交差异。

## 重复 HEAD SHA 样本

发现 3 组不同分支名指向相同 HEAD SHA：

| HEAD SHA | 分支名 | 与 main 比较（以该 SHA 为 base、main 为 head） |
|---|---|---|
| `16640daec6ab0483e8216745ca572fb1240f2a48` | `backup/android-component-rebuild-16640da`、`refactor/android-ui-clean-rebuild` | main ahead 126；该分支侧有 208 个 main 不包含的提交；diverged |
| `e5cb080f90de01a33aae13d991c43223d49d64e6` | `feat/owner-auth-foundation-m12`、`feat/owner-auth-session-ui-m12` | main ahead 1440；该分支侧有 10 个 main 不包含的提交；diverged |
| `1622c16c936b91bd5b0fb9ed70da5cb707744d9e` | `feat/xiaoxu-chaoxing-v0813-integration-20261108`、`feat/xiaoxu-unified-native-mainline-20261106` | main ahead 575；该分支侧有 22 个 main 不包含的提交；diverged |

**结论：相同 SHA 只说明两个 ref 当前指向同一个提交，不说明该提交已合并到 main。** 上述三组均与 main diverged，不能据此删除任一分支；尤其不能删除显式 backup 分支。

## 分支保护

当前分支列表中所有 refs 的 `protected` 均为 `false`，包括 `main`；仓库 Rulesets API 返回空列表。直接读取 `main` branch-protection 详情时，当前 GitHub 集成收到 403，因此不能从本次连接完整确认是否存在旧式 branch protection 规则。

建议由仓库所有者单独核实并评估为 `main` 启用保护规则（至少要求 PR、DORM OS CI 与 WeChat/TickTick CI 通过，并禁止直接 force-push）。本次不擅自修改规则，以免影响现有自动化与发布流程。

## 后续安全清理流程

1. 先按 open PR head 排除所有仍在评审的分支。
2. 对已合并 PR head，逐一比较分支与 `main`；只有确认分支提交已全部包含在 main、没有额外工作、没有备份/发布用途，才列入删除候选。
3. 对已关闭但未合并 PR head，必须先审查独有提交；不能因 PR closed 就删除。
4. 对无 PR 匹配分支，结合命名、最近提交、提交差异、Actions/Releases 产物和历史用途逐一分类。
5. 对 `backup/`、`archive/`、APK/Release 快照默认保留，除非用户明确批准删除。
6. 最终先给出“保留 / 归档 / 删除候选”三份清单，删除前再请求明确批准。

## 本轮未做

- 未删除任何分支 refs。
- 未关闭、合并或重定向任何 PR。
- 未执行 force-push、rebase 或历史重写。
- 未更改 main branch protection / rulesets。
