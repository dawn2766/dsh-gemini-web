# Gemini-Web Plugin for CLIProxyAPI

纯 Go 编写的 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 原生动态库插件（C ABI v1 / Schema v12），将 Gemini-Web 站点模型（`gemini-auto`、`gemini-hydrogen`、`gemini-neon`）直接接入 CLIProxyAPI，供 Claude Code、Codex、OpenCode、DSH 等各类 harness 调用。

- **零运行时依赖**：单文件动态库（`.so` / `.dylib` / `.dll`），无需安装 Node.js，兼容原生部署与官方 Docker 镜像。
- **与 DSH 插件完全隔离**：独立 Go 模块，不修改也不影响根目录的 `@dawn2766/dsh-gemini-web` 插件包。
- **核心能力**：流式输出（SSE）、思考过程（`reasoning_content`）、多轮上下文线程复用、工具调用提示词桥接、图片 base64 上传、会话快照持久化（重启免登录）、车道（car）额度过滤与故障自动切换。

## 前置要求

- CLIProxyAPI **v8.1.17 及以上**（需带 CGO 插件支持，管理接口响应头包含 `X-CPA-SUPPORT-PLUGIN: 1`）。本插件使用 Schema v12，更早的版本加载时会报 `plugin schema version 12 is not supported`，模型不会出现在列表中。
- `plugins.dir` 配置为可写的绝对路径

## 方式一：通过插件商店源安装（推荐）

1. 在 CLIProxyAPI 的 `config.yaml` 中启用插件、添加商店源并填写站点账号：

```yaml
plugins:
  enabled: true
  dir: "/absolute/path/to/plugins"
  store-sources:
    - "https://raw.githubusercontent.com/dawn2766/dsh-gemini-web/main/registry.json"
  configs:
    gemini-web:
      enabled: true
      priority: 100
      base_url: "https://your-gemini-web-site.example.com"
      user_token: "your-username"
      password: "your-password"
      # 以下均为可选
      car_type: "gemini"
      language: "zh-CN"
      proxy_url: ""
      snapshot_path: "" # 默认缓存在系统用户缓存目录 cliproxyapi-gemini-web/session.json
```

2. 重启 CLIProxyAPI 后，在管理面板中安装 `gemini-web`，或通过管理 API 一键安装：

```bash
curl -X POST \
  -H "Authorization: Bearer $MANAGEMENT_KEY" \
  "http://127.0.0.1:8317/v0/management/plugin-store/gemini-web/install"
```

> 也可以不把密码写进 `config.yaml`，改用环境变量兜底：`GEMINI_WEB_BASE_URL`、`GEMINI_WEB_USER_TOKEN`、`GEMINI_WEB_PASSWORD`、`GEMINI_WEB_PROXY_URL`。

## 方式二：手动下载或源码编译

### 从 Release 下载

从 [GitHub Releases](https://github.com/dawn2766/dsh-gemini-web/releases) 下载对应平台压缩包（`linux/amd64`、`linux/arm64`、`darwin/arm64`、`darwin/amd64`、`windows/amd64`），解压出单个动态库文件放入：

```
<plugins.dir>/<goos>/<goarch>/gemini-web.<so|dylib|dll>
```

### 从源码编译

需要 Go 1.24+ 及 C 编译器（Linux/Windows `gcc`，macOS `clang`）：

```bash
cd cliproxyapi-plugin
make test
make build
# 产物位于 cliproxyapi-plugin/dist/gemini-web.<so|dylib|dll>
```

## Docker 部署示例

将宿主机的插件目录挂载到 `/CLIProxyAPI/plugins` 即可：

```bash
docker run --rm -p 8317:8317 \
  -v /path/to/config.yaml:/CLIProxyAPI/config.yaml \
  -v /path/to/auth-dir:/root/.cli-proxy-api \
  -v /path/to/plugins:/CLIProxyAPI/plugins \
  eceasy/cli-proxy-api:latest
```

## 暴露的模型

| 模型 ID | 站点模式 | 思考等级（`reasoning_effort`） |
|---|---|---|
| `gemini-auto` | 自动（槽 14 = `6`） | 自动 |
| `gemini-hydrogen` | 日常帮助（槽 14 = `1`） | `low` / `medium` / `high` |
| `gemini-neon` | 更深入的分析（槽 14 = `3`） | `low` / `medium` / `high` |

插件以 `chat-completions` 协议注册为 CLIProxyAPI `Executor`，由 CLIProxyAPI 负责跨协议转换为 OpenAI Responses、Anthropic Messages、Gemini 等客户端格式。

> **关于用量统计（`usage`）**：Gemini-Web 上游不返回真实 token 计数，插件会按 UTF-8 字节数（约 4 字节/token）估算 `prompt_tokens` / `completion_tokens` / `total_tokens`（含线程复用时的 `cached_tokens` 与思考过程 `reasoning_tokens`），并在非流式与流式末尾上报，供 CLIProxyAPI 用量面板与客户端上下文占用估算参考。

## 发布新版本（GitHub Actions）

推送以 `cliproxyapi-plugin-v` 开头的 tag（或在 Actions 中手动触发 `Release CLIProxyAPI Plugin`）：

```bash
git tag cliproxyapi-plugin-v0.1.0
git push origin cliproxyapi-plugin-v0.1.0
```

工作流会自动编译 5 个平台动态库、生成 `checksums.txt`、创建 GitHub Release 并回写仓库根目录的 `registry.json`。
