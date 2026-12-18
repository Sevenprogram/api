# API Crawler

本项目是一个本地运行的多平台采集控制台，使用 Apify Actors 和 XTREE API 提供数据采集能力。平台接口需要在控制台中配置来源、输入模板和参数定义。

## 运行要求

- Node.js 22.13 或更新版本
- 可访问 Apify API 或 XTREE API 的网络
- 对应服务商的有效 API Key 和接口权限

## 启动

```sh
npm start
```

打开 `http://127.0.0.1:4173`。默认仅监听本机回环地址，适用于单机管理员使用。若要部署到共享服务器，应先增加用户登录、角色权限、HTTPS 和审计配置，再调整 `HOST`。

开发模式可运行 `npm run dev`。默认端口为 `4173`，可以通过 `PORT=5173 npm start` 修改。

## 首次设置

1. 进入“Apify 账号”，添加 Apify API Token。XTREE API Key 在接口来源配置中填写。
2. 进入“平台与接口”，展开所需平台并配置候选接口。
3. 在平台与接口中配置 Apify Actor 或 XTREE API 来源、输入模板、参数定义和超时。
4. 保存并启用接口。
5. 编辑 Apify 账号，将它绑定到允许使用的接口。
6. 在“采集任务”创建任务，提交符合 Actor 文档的 JSON 输入。

每个接口都支持一个主来源和多个备选来源。来源配置包含服务商类型、来源名称、接口文档 URL、API 路径或 Apify Actor ID、优先级、超时和启用状态。任务按优先级尝试来源，失败后继续尝试下一个来源。小红书“评论列表”默认优先使用 XTREE 的 `/xhs/notes/comments`，之前提供的 Apify Actor 保留为备选。XTREE API Key 使用本地 AES-256-GCM 加密保存。

`input_template` 是默认 Actor 输入对象，提交任务时的同名字段会覆盖模板字段。参数定义示例：

```json
[
  { "name": "searchQuery", "label": "搜索词", "type": "text", "required": true },
  { "name": "maxItems", "label": "最大条数", "type": "number", "required": false }
]
```

小红书评论接口支持传入 `note_id`、`url`、`share_text` 中的任意一项，并可使用 `page`、`page_size` 和 `cursor` 分页。XTREE 的返回结果会将 `data.items` 保存为采集结果。XTREE 账单以人民币返回，任务详情事件会记录本次金额和余额。其他接口的任务表单由参数定义生成。

## 账号、状态与密钥

- Token 使用 AES-256-GCM 加密后保存在 SQLite 中，界面和账号列表仅展示掩码。
- XTREE API Key 使用相同的本地 AES-256-GCM 加密密钥保存，界面仅展示末四位掩码。
- 首次启动时会在 `data/master.key` 生成本地密钥。备份应用数据时必须安全备份此密钥，否则现有 Token 将无法解密。
- `data/` 已加入 `.gitignore`，包含数据库和密钥，不应提交到版本控制。
- 账号状态通过手动“检测账号”及任务运行结果刷新。Apify 用量接口的返回值会原样缓存，控制台内的账号用量判断属于尽力而为，最终账单和限制请以 Apify 控制台为准。
- 明确的认证错误或费用/用量限制会标记账号并阻止后续任务使用。一般 Actor 运行失败不会自动切换账号，以免重复执行产生额外费用。

## 当前范围与限制

- 首版支持单机管理员工作流，没有用户登录和多租户权限。
- 后台为进程内单并发队列。服务重启后，SQLite 中排队或运行中的任务不会自动恢复。
- Actor 输入表单当前以 JSON 编辑器为主。
- 数据保存在本地 SQLite 中，任务结果按 JSON 保存。生产规模部署应增加对象存储、分页和数据清理策略。
- 未验证的 Actor 候选接口默认禁用。平台目录里的候选能力不代表相关平台一定有可用 Actor，也不代表该 Actor 在你的账号下可运行。

## 项目结构

```text
server.mjs       HTTP API、SQLite、Token 加密和 Actor worker
public/          控制台页面、交互逻辑和样式
data/            本地数据库和密钥，运行时生成且不纳入版本控制
```
