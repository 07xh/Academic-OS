# 华水青果成绩 / 考试只读适配骨架

## 范围

本分支在现有青果服务端适配器中增加成绩与考试的**候选读取**，不改变现有登录方式、课表同步、会话加密存储、D1 表结构或 Android 页面。所有上游请求都复用同一份经官方身份核验的服务端 Cookie jar；浏览器不能传入 Cookie、学号或“已授权”标记来伪造身份。

## 已按历史实测资料实现的部分

### 考试安排

1. 读取 `/hsjw/student/data/classPath.xml`，仅提取 `examArrangeInfo` 节点的加密值；不会把节点名本身当成请求参数。
2. POST `/hsjw/STU_DynamicInitDataAction.do`，表单只包含 `classPath=<加密值>`。
3. 解析 XML 的 `info/xh` 与 `info/item`。返回的 `xh` 必须与已验证会话中的本人学号一致。
4. 对每个轮次 POST `/hsjw/student/ksap.ksapb_date.jsp`，按原始协议构造 `xnxq=年份+零基学期`、`kslc`、`xn`、`xq`、`title`。
5. 仅在官方考试安排表标题、学年学期均匹配且出现“没有检索到记录”时标记该轮次 `verified_empty`。
6. 若有非空表格，只返回轮次、行数和表头，状态为 `review_required`。不猜测考试科目、时间、地点列，也不生成正式成绩/考试记录。

没有轮次列表不等于没有考试，因此空的轮次 XML 不会被标记成 `verifiedEmpty`。

### 成绩查询

1. 先读取 `/hsjw/student/xscj.stuckcj.jsp`。
2. 只有在实时页面中找到 `sjxz`、`ysyx`、`rxnj`、`nj` 控件，且选项值与历史协议一致、入学年和年级选择明确时，才提交只读查询。
3. 使用历史已记录的“入学以来 / 有效成绩 / 主修”参数：`sjxz=sjxz1`、`ysyx=yscj`、`zx=1`、`fx=0`、`wz=0`；`rxnj` 与 `nj` 从当前页面提取，不硬编码为某个年级。
4. 若响应包含“你还有未评教的课程，不允许查看成绩！”，返回 `blocked_by_evaluation` / `teaching_evaluation_required`，不伪装成登录失败或 0 分。
5. 其他 HTML / JSON 响应一律标记为 `schema_review_required`，只暴露响应类型、表格数量、行数和表头，不解析或保存成绩值。

## 传输与安全

- 新增 XML / HTML / JSON 读取通道，继续限制到华水官方 HTTPS 主机和 `/hsjw/` 路径。
- 复用会话 Cookie jar，保留手动重定向检查、响应体大小限制、无缓存请求与超时。
- 支持 UTF-8 与 GBK / GB2312 / GB18030 声明；未知编码拒绝处理。
- 每次候选读取都要求刚刚验证过的本人会话证明，且学号、学期必须与当前会话一致。
- 不调用 Excel 导出路径，不调用任何选课、退课、申请、修改或提交接口。
- 不把原始 HTML、Cookie、密码、内部学号或原始成绩数据写入 D1、日志或测试输出。

## 当前发布门禁

`readSection('schedule')` 的既有课表逻辑保持不变。考试仅在**全部轮次都被官方页面明确证实为空**时，才允许返回可信空快照；任一轮次出现非空表格都会拒绝提升为可信考试记录。成绩读取只提供业务状态与 schema review 候选，不向可信同步引擎提供成绩记录。

因此，常规连接和刷新流程仍按原计划只同步已人工核验的课表。没有新增数据库迁移，没有宣称成绩或考试已接通，也没有宣称真实非空响应已通过字段验收。

## 测试

`node scripts/xiaoxu-ncwu-academic-candidate-tests.mjs` 使用合成响应验证：

- 加密 classPath 提取和本人学号绑定；
- 考试 XML 轮次字段、学期换算和请求参数；
- 每个考试轮次的明确空结果识别；
- 非空考试表格保持 review-only；
- 成绩评教限制的业务状态；
- 成绩 JSON / HTML 保持 schema-review-only；
- 实时表单参数提取，不硬编码年级；
- 候选读取要求本人会话证明；
- 不调用导出和写入接口。

该测试是离线合成测试，不代表已使用真实华水账号验证当前服务端响应。
