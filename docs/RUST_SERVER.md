# 独立 Rust 服务和局域网部署

服务在一台机器上提供网页、房间、会话、在线统计、排行榜和推箱子进度。客户端只需浏览器。运行时无需 Node.js、Cloudflare 账号、外部数据库、CDN 或互联网。源码构建需要联网下载基础镜像和锁文件指定的依赖，断网环境可直接导入离线包。

## 已有离线包

目标机需预先安装 Docker Engine 和 Docker Compose v2 或更新版本，CPU 架构须与包名一致。将压缩包复制到机器上，在固定目录解压。Linux amd64 示例使用以下命令。

```sh
mkdir -p ym-room
tar -xzf ym-room-linux-amd64.tar.gz -C ym-room
cd ym-room
sh start.sh
```

脚本加载本地镜像并执行 `docker compose up -d --no-build --pull never --wait`。首次使用默认只允许本机访问 <http://127.0.0.1:8080>。要给同一局域网的手机使用，先在解压目录创建 `.env`，把示例 IP 换成服务器实际的局域网 IPv4 地址，再运行 `sh start.sh`。

```dotenv
HOST_BIND=192.168.1.23
PORT=8080
MAX_ROOMS=30
MAX_CONNECTIONS=480
MAX_CONNECTIONS_PER_ROOM=16
MAX_PLAYER_CONNECTIONS=8
MAX_SPECTATOR_CONNECTIONS=8
MAX_CONNECTIONS_PER_GUEST=4
```

在手机浏览器打开 `http://192.168.1.23:8080` 并建房。邀请链接沿用访问者打开的地址。本机也请用这个地址建房，其他设备无法用指向 127.0.0.1 的邀请链接加入。确保 Wi-Fi 允许设备互访，主机防火墙允许该网段访问所选端口。纯 HTTP 适用于可信的隔离网络，链路上没有加密。浏览器缺少剪贴板权限时可手动复制地址栏链接。

## 从源码部署或制作离线包

在仓库根目录运行一个命令即可构建并启动。

```sh
docker compose up -d --build --wait
```

源码部署也读取上述 `.env`。若仅在本机试用，可直接使用默认设置。要在联网机器上为同架构的离线主机准备安装包，运行以下命令。

```sh
sh scripts/package-offline.sh
```

`standalone-release/ym-room-<系统>-<架构>.tar.gz` 含镜像、Compose 配置、启动脚本和本文档。包中不含会话密钥、现有房间或成绩。离线更新时覆盖相同目录里的包文件，保留 `.env` 和原 Compose 项目名称，重新执行 `sh start.sh`。

## 容量和端口

| 设置 | 默认 | 说明 |
| --- | ---: | --- |
| `HOST_BIND` | 127.0.0.1 | Compose 发布端口用的主机地址。0.0.0.0 对所有 IPv4 网卡开放，公网 VPS 请保留回环地址并通过反向代理访问 |
| `PORT` | 8080 | 主机端口，容器内保持 8080 |
| `PUBLIC_ORIGIN` | 空 | 默认使用 HTTP 和请求 Host 校验同源。固定入口或反向代理时填完整外部源，如 `https://games.example.org`，不可含路径或结尾斜线 |
| `MAX_ROOMS` | 10 | 1–100000 个未废弃房间，含等待首人进入的预留房 |
| `MAX_CONNECTIONS` | 160 | 全服 1–1000000 条逻辑房间连接 |
| `MAX_CONNECTIONS_PER_ROOM` | 16 | 每房 1–256 条 |
| `MAX_PLAYER_CONNECTIONS` | 8 | 每房玩家连接 1–256 条 |
| `MAX_SPECTATOR_CONNECTIONS` | 8 | 每房观战连接 0–256 条，0 禁止观战 |
| `MAX_CONNECTIONS_PER_GUEST` | 4 | 每房每位访客 1–256 条 |

每个新连接必须同时满足各级上限。一个房间内同一访客使用同一个 `connectionId` 从 HTTP 恢复到 WS 只占一条。不同标签页各用独立 ID。连接数按房间协议计数，不含首页访问、静态资源请求或 TCP 套接字数。席位由棋种规则固定，例如五子棋 2 人、跳棋和海岸飞驰最多 4 人。请给需要的游戏预留足够的玩家连接。配置范围是参数校验范围，实际承载量还受内存、CPU、磁盘和玩家行为影响。

调整 `.env` 后用 `docker compose up -d --no-build --pull never --wait` 重建容器。调低容量时保留已有房间，阻止超过新上限的建房和连接。启动时按新配额重新接纳有效的 HTTP 租约。重启丢失的 WS 由浏览器重新连接。

## 运行维护

- `docker compose ps` 查看健康状态，`docker compose logs --tail=50 game` 查看日志。健康检查访问 `GET /healthz`。停止可用 `docker compose down`，保留命名卷。带 `-v` 会清除数据。
- SQLite 使用 WAL 和 FULL 同步。命名卷挂到 `/data`，包含 `game.sqlite`、WAL 辅助文件、会话签名密钥 `session.key` 和实例锁。备份时先停止容器，再对整个卷做快照，恢复时保留所有者 UID/GID 10001 和密钥权限。密钥丢失将使旧身份失效。
- 服务按单实例设计，独占数据目录。不要让多个容器共享同一 SQLite 文件。不同节点各有独立房间和成绩，不能把同一邀请的请求轮询到不同后端。协议兼容不提供 Cloudflare DO 数据迁移或跨区域复制。
- 反向代理部署时在代理终止 TLS，设置 `PUBLIC_ORIGIN`，保留浏览器 Origin，转发 WebSocket Upgrade，关闭 SSE 缓冲和响应变换，读取超时建议至少 100 秒。HTTPS 使用 Secure Cookie。服务只按直接 TCP 对端和签名访客分别限流，忽略客户端自报的转发 IP。多个用户共用一个反向代理时会共享代理 IP 配额。
- 未激活的房间预留 60 秒。断线保留短期恢复窗口，最后一个玩家主动退出时立即废弃。旧 HTTP 租约 15 秒，支持增量、长轮询或 SSE 的租约 42 秒。房间锁只覆盖校验、裁决、持久化和发布，挂起读取及 socket 写入在锁外。页面在线计数和 bootstrap 去重存于内存，重启后由客户端重新建立。成绩和推箱子记录保留 180 天。

## 开发和验证

直接构建需要 Node.js 24、Rust 1.91 或更新版本，以及编译 SQLite 和 QuickJS 所需的 C 工具链。以下命令均从仓库根目录运行。

```sh
npm ci
npm run build:standalone
cargo run --release --locked --manifest-path rust-server/Cargo.toml
```

默认 `BIND_ADDR=127.0.0.1:8080`、`ASSET_DIR=standalone-dist`、`DATA_DIR=rust-server/data`。直接运行二进制可用 `SESSION_SECRET` 指定至少 32 字节密钥，默认自动生成并持久化。修改规则或共享协议后先重新运行独立构建，避免嵌入旧规则。

Rust 通过 Axum 和 Tokio 实现网络、连接生命周期、配额和发布，通过 rusqlite 管理数据。联网游戏的规则、动作日志、公开投影和差分沿用同一套 TypeScript 源码。Vite 将 `rust-server/rules.ts` 编译为单个只读规则包，Rust 在编译时嵌入，并在工作线程内通过 QuickJS 调用。请求只提供 JSON 数据。服务没有提供上传代码或脚本执行接口。

```sh
npm run test:standalone
cargo clippy --locked --manifest-path rust-server/Cargo.toml --all-targets -- -D warnings
```

测试需要本机 Chrome 或设置 `CHROME_BIN` 指向安装好的 Chromium。默认用 127.0.0.1:18081 启动独立测试服务和临时数据目录。设置 `ROOM_TEST_URL` 后可对专用测试容器运行同一套浏览器用例，这会实际创建房间和写入测试数据。真实传输对比见仓库的 `docs/PERFORMANCE.md`。
