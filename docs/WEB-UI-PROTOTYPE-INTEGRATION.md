# Web UI integration and release status

Source: 校序 · 华水校园工作台（重构交互预览） (1).html, 2026-11-30.

## Architecture and data boundaries

The supplied prototype contains hard-coded course, grade, exam, task and WeChat examples. Its sample state and records are not production data and must not be published. The integration keeps the existing production shell, page renderers, data providers, authorization, PWA and legacy hash routes. The navigation is organized into five primary domains (总览、课表、学业、任务、我的) with one viewport-wide secondary navigation host. TickTick remains a read-only board; WeChat collection controls remain under 我的. No server API, database or Android changes are part of this UI PR.

## Implemented interactions

- The desktop rail defaults to a persisted 68px icon rail and expands to 228px; tablet and mobile retain their responsive navigation.
- The academic domain uses one accessible six-tab component, including the campus service directory route. Arrow keys and Home/End navigate the same tab set.
- The existing local search dialog also exposes real route and theme commands; it does not introduce a second search engine or mock data.
- Local personal-task completion is saved immediately. A five-second, in-memory undo entry is available per task. It never changes TickTick, cloud tasks or official submission state. Failed writes roll back; stale entries are removed when their task is deleted or replaced.
- TickTick brand, completed, warning, danger and error states use the shared light/dark semantic tokens. Theme tests calculate foreground/background contrast and enforce WCAG AA (4.5:1 minimum).

## Verification

At commit 79b17d3, the GitHub DORM OS CI workflow completed successfully: 320 Playwright E2E tests passed with no failures. Syntax, security and logic checks; Android static safety checks; second-class read-only contract checks; synthetic WeChat collector checks; and the WeChat Windows scheduler job all passed. Regression tests cover responsive navigation, academic tabs, command-palette routes/theme changes, task undo persistence and invalidation, and TickTick theme-token contrast. Tests were retained rather than skipped or weakened.

## Remaining release acceptance

The PR is still a Draft and has not been merged or deployed. The existing page renderers have not been verified pixel-for-pixel against the prototype on every route. Before production release, review representative pages at desktop, tablet and phone widths, then merge only after the final CI run and verify the deployed Cloudflare Pages version. No sample data should be used to claim live school data is connected.
