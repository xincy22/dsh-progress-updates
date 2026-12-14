# dsh-progress-updates

DeepSeek Harness 的「进展更新」：`progress_update` 工具、系统提示词引导、连续若干轮工具调用未汇报时的催促、侧栏进展面板，以及设置分区。

派生自 `@eddyskywalker/dsh-chatgpt-subscription` 0.71.0 的 `src/host/progress-updates/`、`src/client/progress-updates/`、`src/entry-progress-updates.ts`（MIT，版权归原作者）。计数、步去重、清零、催促文案与阈值默认 8 保持原版。

## 安装

插件 0.0.4 保留对 DSH 0.2.2-rc.1 起的 0.2 系列的支持，并从 0.3.0-rc.2 起支持 DSH 0.3.x。

桌面版从 GitHub 安装，其他 profile 请替换 `desktop`。仓库只提交源码，安装时需要系统 Node.js 和 npm 构建插件。

```sh
dsh plugin --profile desktop add github:xincy22/dsh-progress-updates
```

如果 pnpm 提示 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，请先核对要安装的提交，再把提示中的完整键加入对应 profile 的 `pnpm-workspace.yaml`。保留已有的 `allowBuilds` 条目。

```yaml
allowBuilds:
  dsh-progress-updates@https://codeload.github.com/xincy22/dsh-progress-updates/tar.gz/<commit>: true
```

重新运行安装命令后重启 DSH，在「设置 → 进展更新」中配置插件。

也可以在本地源码目录打包安装。重装时需要保留生成的压缩包。

```sh
npm ci --ignore-scripts
npm pack
dsh plugin --profile desktop add "file:$PWD/dsh-progress-updates-0.0.4.tgz"
```

## 开发

```
npm install      # 装依赖（会顺带跑一次构建）
npm run build    # tsc -b && tsdown，产物在 lib/
npm test         # vitest，11 个文件 196 个用例
npm run typecheck
```

## 与原包的关系

原包 `@eddyskywalker/dsh-chatgpt-subscription` 也注册同名工具 `progress_update` 和同一个提示词分节。两者不要同时启用。

## 与原版的差异

- **设置卡只保留五行**：总开关、催促提醒、催促阈值、输出语言、打开面板。原版那张卡里还挂着缓存预热、检索投影、等待续热、账号缓存亲和、计划模式管线、调度执行守卫、工具失控治理、智能体团队策略段、媒体工具等开关，它们写的是原包核心行的 Config；本包的 Config 只声明四个字段，那些开关搬过来也写不进去，因此没有随进度模块一起剥离。
- `engines.dsh` 和 DSH 相关的 `peerDependencies` 使用相同的版本范围。开发和测试使用 DSH `0.3.0-rc.2`、Cordis `4.2.0` 和 Schemastery `3.20.0`。
- 计数与催促节奏：默认阈值 8、按模型步去重、`progress_update` 清零、催促文案原样。**催促多了两个条件**（0.0.3）：必须连续 8 轮**且**距上次进展（或上次催促）超过 3 分钟才会注入，避免连续读文件那种「确实没有新进展可报」的轮次被催；另加独立的「催促提醒」开关，关掉后只保留工具与提示词引导。
- 进展数据不再带来源字段：会话分桶改由工具把会话 id 作为第二个实参交给 sink，wire 上的每条进展只有 id / 标题 / 正文 / 时间戳。
- 客户端 `inject` 从七个收到两个（`slots`、`locale`）：`modelDirectories` / `conversation` / `sessions` / `remote` / `remote.session` 在本插件客户端代码里零引用，是从原核心行照抄过来的。

## 安装提醒

`dsh plugin --profile <profile> add <本目录>` 走绝对路径会得到软链接，运行时会去工作区的依赖树里解析宿主包；用 `file:` 前缀才会把包复制进 profile。另外实测 pnpm 会把本目录的 `node_modules` 搬进 profile 的副本里，装完若还要在本目录构建，先把依赖接回来。

## 标识

- loader 行名与 patch 行 id：`dsh-progress-updates`
- 工具名：`progress_update`（保持原名，提示词与 Code Mode 的调用面都依赖它）
- HTTP 路由：`/api/dsh-progress-updates/updates`
- 客户端样式与面板标识：`dsh-progress-updates/…`
