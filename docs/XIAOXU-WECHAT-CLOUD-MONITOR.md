# 旧校序微信控制台已退役

旧校序网站不再负责 Windows 微信读取器的绑定、采集调度或运行状态回报。现有控制面为独立 WeChat Cloud：`https://wechat-cloud-dev.3267597860.workers.dev`。

## 旧接口状态

- `POST /api/v1/wechat/devices`：HTTP 410，不再签发设备凭据。
- `PATCH /api/v1/wechat/control`：HTTP 410，不再修改策略或登记单次同步请求。
- `POST /api/v1/wechat/control`：HTTP 410，不再接受设备轮询或运行回报。
- 登录后的 `GET /api/v1/wechat/devices`、`GET /api/v1/wechat/control`：保留历史查询。
- 登录后的 `DELETE /api/v1/wechat/devices/:id`：保留撤销旧授权。
- 旧候选上传、候选审核与 monitor 接口继续返回 HTTP 410，任务管理使用滴答清单。

停用的写入接口在读取请求体、鉴权或访问 D1 之前返回明确的退役响应。历史迁移、设备与控制数据不删除、不改写；独立 WeChat Cloud 的数据库、设备授权和同步配置不受影响。

## 迁移与运行

新电脑使用 `run.ps1 cloud-setup`；旧校序配置使用 `run.ps1 migrate-cloud`。迁移保留授权群、HMAC 密钥、滴答 PAT 和读取游标。单群预览及滴答只读查重通过后，再启用自动采集。

完整步骤见 [Windows 配置说明](XIAOXU-WECHAT-PC-SETUP.md)。

## 任务查看

校序的滴答清单看板继续通过服务端 Secret `TICKTICK_MCP_TOKEN` 只读查询任务，不提供创建、编辑、完成或删除操作；它与独立微信设备控制协议分离。
