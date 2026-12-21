# ym0v0 棋局

一个可部署在 Cloudflare 或自托管 Rust 服务上的轻量实时棋类平台。平台提供游客邀请房、服务端权威裁决、观战、短暂断线恢复，以及不创建房间的本地小游戏。

线上地址：<https://play.ym0v0.com>

## 当前能力

联机入口包括五子棋、中国象棋、井字棋、挑夹棋、警察抓小偷、扫雷、2/3/4 人跳棋和海岸飞驰赛车。扫雷房间支持三种难度的双人竞速，单人模式在浏览器本地运行。

本地入口包括 4×4/5×5/6×6 2048、20×20 贪吃蛇、Microban 前 20 关推箱子、叠叠高和使用固定图片的九宫格拼图。除成绩或推箱子进度接口外，本地游戏的局面不上传到服务端；拼图只在当前浏览器保存个人最佳步数。

两种后端共用浏览器客户端、游戏规则和 v1 协议。

- Cloudflare 每个房间使用一个 `GameRoom` Durable Object，独立 Rust 服务使用单实例 SQLite。两者都串行处理房间内事件，持久化后按观看者发布公开状态。
- 建房、席位、观众、复赛、容量、身份和网络恢复遵循 [CONTEXT.md](CONTEXT.md) 中的契约。
- WebSocket 是首选通道；受限网络自动改用同源 HTTPS 的 SSE、长轮询或自适应短轮询，动作独立 POST，后台探测恢复 WebSocket。房间显示当前方式和应用层延迟。增量同步、本地诊断与对比结果见[性能文档](docs/PERFORMANCE.md)。
- 匿名身份使用签名 HttpOnly Cookie；游客可设置昵称，默认房间上限为 10 个，观众不占玩家席位。
- 每个规则版本使用不可变 `ruleSetId`。隐藏信息只能通过按观看者生成的公开投影发送。

推箱子关卡的作者许可、固定来源和核验记录见 [`docs/research/SOKOBAN_LEVELS.md`](docs/research/SOKOBAN_LEVELS.md)。

## 海岸飞驰

在首页选择「海岸飞驰」或直接打开 `/racing`。单人挑战会在本机生成三辆电脑车。联机时，所有电脑需要访问同一台游戏服务器。

1. 房主选择「创建房间」，选好包括自己在内的 2、3 或 4 人，复制邀请码给朋友。
2. 朋友选择「邀请码加入」，输入区分大小写的 16 位房间号或粘贴邀请链接。满员后再进入的访客可以观战。
3. 所有车手点击「准备发车」，倒计时 3 秒后开赛。完赛后点「再来一局」可在原房间复赛。

车辆自动给油。按 ← / → 或 A / D 每次换一条车道，按 ↓ 或 S 短刹，按空格使用氮气。单人赛可按 P 暂停。蓝色加速带提速，红白路障减速，赛车之间可穿过。赛道全长 2.4 公里，首车冲线后还有 12 秒完赛时间，整场最长 90 秒。

## 独立 Rust 服务

安装 Docker 和 Compose 后，在仓库根目录执行以下命令即可启动网页和后端。

```sh
docker compose up -d --build --wait
```

默认入口为 <http://127.0.0.1:8080>。给局域网玩家使用时，设置 `HOST_BIND` 为主机的局域网地址，使用该地址打开网页并分享邀请。可以设置 `MAX_ROOMS`、`MAX_CONNECTIONS` 以及每房、玩家、观众和单个访客的连接配额。运行时无需 Cloudflare 或 Node.js。

`sh scripts/package-offline.sh` 会生成同架构的离线安装包，解压后运行 `sh start.sh`。详见[独立部署、容量与备份](docs/RUST_SERVER.md)和[联机测量](docs/PERFORMANCE.md#第三阶段独立服务联机实测)。

## Cloudflare 本地开发

需要 Node.js 24+。

```bash
npm ci
```

在不会提交到 Git 的 `.dev.vars` 中设置本地会话密钥：

```dotenv
SESSION_SECRET=请替换为至少32字节的随机值
```

启动开发服务器：

```bash
npm run dev
```

提交前可运行完整检查：

```bash
npm run typecheck
npm test
npm run test:worker
npm run test:e2e
npm run build
```

## Cloudflare 部署

`wrangler.jsonc` 是 Worker、静态资源、Durable Object、Custom Domain 和必需密钥的配置来源。推送 `main` 会触发 [Deploy production](.github/workflows/deploy.yml)，依次执行依赖审计、单元测试、Worker 集成测试、浏览器 E2E、生产构建和 Cloudflare 部署。

首次配置 GitHub Actions 时，需要设置：

- Secret `CLOUDFLARE_API_TOKEN`，权限限制为当前账号的 `Edit Cloudflare Workers`。
- Variable `CLOUDFLARE_ACCOUNT_ID`。

生产 `SESSION_SECRET` 只放在 Cloudflare Secret 中，不要写入源码、`.env` 或 Git 历史。手动部署可使用：

```bash
npx wrangler login
npx wrangler secret put SESSION_SECRET
npm run deploy
```

## 增加游戏

房间游戏需要新增确定性的 `GameRules`、服务端规则注册和共享 `GameManifest`。客户端在 `src/web/games/<game>/` 内维护 `presentation.ts`（展示适配及 renderer 的字面量导入）、棋盘，以及可选的 `launch.tsx`（玩法选择）；在 `catalog.ts` 静态组合这些能力后，首页和房间页自动接入，无需增加 App 分支。本地游戏增加 `local-game` 清单、页面 loader 和独立纯函数引擎。

每次规则语义变化都发布新的不可变 `ruleSetId`，不要让客户端提交的 ID 成为服务端授权依据。

扩展时保持以下边界：

1. 规则模块只负责局面、动作合法性、终局和 `project`，不执行 I/O，也不修改输入。
2. 房间层只负责身份、席位、修订号、动作交付、持久化、投影和广播，不读取棋种私有局面。
3. 客户端通过静态 allowlist 选择页面或 renderer；URL 和协议字符串不能直接拼接动态导入路径。
4. 为新规则补充规则、协议、恢复和多客户端行为测试。

## 文档索引

- [CONTEXT.md](CONTEXT.md)：当前架构、身份、房间生命周期、网络协议和不可变规则契约。
- [性能与弱网优化](docs/PERFORMANCE.md)：当前验证方式、本地耗时指标和后续优化。
- [推箱子关卡来源](docs/research/SOKOBAN_LEVELS.md)：Microban 1–20 的作者许可、来源和核验事实。
