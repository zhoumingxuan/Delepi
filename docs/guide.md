# Delepi 使用与开发指南

[回到首页](../README.md) · [配置模型](#配置模型) · [项目与文件](#项目与目标环境) · [团队](#人员与技能) · [数据](#数据目录与备份) · [开发](#开发与验证)

## 配置模型

打开 **设置 → 模型方案 → 新建方案**。可以按用途给方案命名，例如“内网办公”。先配置前两组，再根据图片识别需求决定是否启用第三组。

| 分组 | 在任务中负责什么 | 配置要点 |
| --- | --- | --- |
| 主智能体 | 理解要求、查询记忆、分配工作、汇总和复核 | 需要支持工具调用。若直接接收图片，还需模型支持多模态。 |
| 执行智能体 | 读取材料、使用技能和工具、生成文件、提交执行结果 | 同样需要工具调用能力。可独立选择模型和上下文压缩阈值。 |
| 视觉识别 | 执行任务时分析图片、视频中的文字、表格或画面 | 开启视觉识别后配置支持相应输入的模型。只在界面里预览文件无需调用模型。 |

每组填写模型服务提供的 **接口地址（Base URL）**、**API 密钥** 和 **模型名称**。如果同一服务支持需要的能力，三组可以填写相同的值。使用自建服务时，确认当前电脑能访问该地址。

- 主智能体与执行智能体各自选择接口协议。界面提供 `Chat Completion` 和 `Response API`。协议跟随实际服务。思考程度留空时，由服务决定是否启用推理。
- “启用视觉识别”是全局开关。关闭后，视觉配置保留，视觉工具停用，主智能体的多模态开关也暂不生效。
- 在已有对话里切换方案，会改变该对话的绑定。编辑方案内容后，其他绑定该方案的对话也会用到更新的配置。需要隔离时先新建方案。
- 新建的方案从空白开始。若旧对话未绑定方案或原方案已被删除，先为它选择方案。可以从模型方案栏导入或导出，分享前请检查文件中的密钥。

### 首次运行遇到问题

| 现象 | 优先检查 |
| --- | --- |
| 输入后出现“配置未完成” | 查看弹窗里列出的缺失项，点“前往配置”。先确认当前对话绑定的方案，再检查相应字段。 |
| 可以对话，委派后失败 | 在“任务”打开失败记录。检查执行智能体使用的接口、工具调用能力、人员启用状态及文件路径。 |
| 能预览图片，模型却读不到 | 区分主智能体直接看图和执行者调用视觉工具。检查全局开关、主模型多模态能力和视觉模型配置。 |
| Python 任务无法启动 | 在“任务”里打开失败记录，查看报错中的解释器路径或缺少的依赖。安装版默认使用预置环境。 |
| 切换方案后字段空白 | 检查是否新建了空白方案，或在不同的对话里查看了另一份方案。 |

## 项目与目标环境

**项目用于整理对话，目标环境决定本次任务访问哪里。** 例如，同一个“季度报告”项目可以同时保留本机文稿目录和远端数据目录。

1. 在侧栏点“新建项目”，填写名称和已有的本机项目目录。仅使用 SSH 的项目可只填远程目录。
2. 选择项目后，会回到本窗口上次查看的对话，首次进入时打开最近更新的一条。项目里还没有对话时，可以直接输入。首次发送、添加附件或点击“新建对话”时才会创建记录。
3. 点击对话标题旁的项目名或侧栏“项目文件”，查看以项目目录为根的文件树。引用路径只把路径插入草稿，拖入文件则创建对话附件。
4. 选择“全部项目”可展开所有历史并保留当前对话。“执行中”可筛选正在运行的对话。切换项目不会移动对话或停止任务。要调整归属，请在对话行末菜单选择“归入项目”。删除项目分组会保留对话和本机文件。

### 使用 SSH 访问 Linux

在项目中启用 SSH，填写主机、端口和用户名。选择“密码”并输入登录密码，或选择“私钥”并导入私钥文件，加密私钥还需填写口令。远端目录留空时使用 `~/`。点“测试连接”检查登录和 SFTP 目录访问。首次连接时，请向管理员核对主机指纹后再确认。

- 在对话里明确选定本地模式或 SSH 目标。目录可以独立打开，浏览文件无需启动任务。展开目录时读取当前层，刷新可重新获取内容。
- 发送时会记录本次选择。执行期间修改项目，已发出的任务仍使用原来的目标。委派和上下文压缩保留目标环境。
- 远端模式下，`fs_list`、`fs_stat`、`fs_search`、`read_file` 和 `fs_append_text` 通过 TypeScript SSH 客户端访问目标。连接失败时不会改读本机同名路径。
- SSH 模式不提供 `run_shell`。运行 Python 的解释器位于本机，执行远端命令需要单独建立远端会话。上传附件、任务目录和供审阅的补丁保存在本机。
- 预览用的差异可以来自修改前后的文本。目标主机没有 Git 时，也可以要求执行者对照原文生成统一差异。请在记录中核对实际拿到的原文和变更范围。

## 项目文件与版本管理

右键单个文件或点行末“⋮”，选择“另存为…”，在本机选择文件名和保存位置。本机与 SSH 项目都复制已保存的文件。独立副本不会自动写回项目。编辑器里还有改动时，先确认是否需要保存到原文件。

目录标题旁的两个新建按钮作用于项目根目录。对子目录或文件点右键，或点行末的更多菜单，可在当前位置操作。按 F2 重命名，输入名称后按 Enter 确定，Esc 取消。重名时会保留原件。删除前请核对完整路径。本机项目使用系统回收站。远端删除包含全部子目录，确认后无法撤销。

当项目目录被移动、删除或无权访问时，侧栏会保留原路径。恢复原目录后点“重试”，或用“编辑项目”重新指定目录。历史对话和未关闭的草稿保留。已打开的文件仍指向原位置，改项目路径不会把草稿写入新位置。远端连接失败时先检查连接，应用不会切换到本机。

客户端自带 Git。新建项目时“自动 Git 跟踪”默认关闭。已有仓库可直接使用。没有仓库时，可在创建项目时开启跟踪，或稍后在“项目文件 → 更改”中点“建立 Git 仓库”。SSH 项目优先使用远端已有仓库，缺少仓库、服务器没有 Git 或只允许 SFTP 时，在本机建立版本缓存。建仓不会自动暂存或提交文件。删除项目分组会保留仓库和项目原件。

展开树下方的“更改”，选择仓库，点击已暂存或未暂存的文件查看差异。右键子目录可切换到其中的独立仓库。文件的“版本记录”可切换历史版本。内置版本窗口处理 1 MiB 以内的文件。Word 和 Excel 可显示变更状态，无法比较段落、排版或单元格。远端目录较大时，列表会标明未完成核对。点刷新可重新获取。

编辑器保存只写回文件。在仓库面板点 `+` 暂存，点 `−` 取消暂存。还原会丢弃选中文件的未暂存修改。填写说明后提交已暂存内容，推送需单独操作。执行智能体发起提交时需要单独确认。

## 查看和编辑文件

连续打开多个文本文件会保留标签。点“分开显示”或把标签拖到另一半，可同时编辑两份文件。窄编辑区自动上下排列。拖动中间分隔线调整比例，点“合并编辑窗口”回到一组标签。同名文件通过位置区分。橙点表示尚未保存，关闭时会提醒。窄屏可以先收起编辑器，再从顶栏返回。

Markdown 文件支持 `.md` 和 `.markdown`，在代码块开头输入语言前几个字母可用 Tab 补全。支持源码高亮与自动换行。

从对话附件、任务输出或项目树打开文件。拖动标题把编辑器或任务面板停靠到四边，导航栏可移到左侧或右侧。拖动分隔线调整大小，双击复位。点击标题旁的拖动图标也可选择位置或恢复默认布局。

| 材料 | 在工作台里能做什么 | 需要留意 |
| --- | --- | --- |
| Word `.docx` | 搜索文字、查看段落和表格、选择原文引用到草稿 | 预览用于读内容。核对实际分页、字体、批注与修订时请用原应用打开。 |
| PDF | 按页查看和引用可选择的文字 | 扫描件可能没有可选文本。 |
| Excel `.xlsx` | 切换工作表、搜索内容或地址、查看单元格值和公式、引用到草稿 | 公式值来自文件缓存。出现“无缓存值”时，可用表格软件重新计算并保存。 |
| 图片与视频 | 放大和复制图片、播放可解码的视频 | 实际播放取决于媒体编码和桌面运行时。 |
| 文本与源码 | 语法高亮、修改、撤销、手动保存，支持 `Ctrl+S` | 内置编辑器面向 1 MiB 以内的 UTF-8 文本。大文件、二进制和只读文件可能仅能查看。 |
| `.patch`、`.diff` | 核对增删内容及上下文 | 打开差异文件只供审阅，查看动作不会应用补丁。 |

高亮覆盖 SQL、JavaScript、TypeScript、JSX、TSX、Vue、Python、Go、C++、C#、Java、Markdown、JSON、XML、HTML、CSS 等。普通文本可以直接编辑。部分预览有独立大小限制，例如通过附件或远端按字节载入的预览上限为 32 MiB，源码快速预览上限为 512 KiB。

**保存时请留意目标路径。** 本机 Office 原件可交给系统关联的应用编辑。远端 Word 和 Excel 文件使用本机工作副本，用外部应用保存后回到 Delepi 手动写回。远端原件已变化时，请先核对差异再决定保留哪份。执行任务时也可能有其他人或程序在改动同一文件。

### 对话、任务和交付物

- 新对话的快捷操作只会写入草稿。可以粘贴截图、粘贴文件、拖入文件，或点“添加文件”。每次最多添加 10 个附件。
- 打开“任务”查看分工、执行记录和输出。多个同名任务可按人员、时间和该次记录核对。运行期间可在对应记录中向执行者补充要求。
- 默认交付到当前项目主目录。无项目时交付到当前对话的 output 目录。要另存到其他位置，可以在任务里说明完整路径。
- 长对话分段展示。往上阅读时，新内容到达会保留当前位置。可用 `Ctrl+F` 查找消息或点“滚动到底部”回到最新内容。思考摘要可展开查看。

## 人员与技能

在“人员与技能”中维护昵称、职业、职责、启用状态、并行方式与基础技能。区别由谁负责和具体怎么做，能让同类任务有更稳定的分工。

例如，把月报拆成两项职责。一位负责按渠道汇总并标注来源，另一位负责用原始数据复算总额、找出差异。两人可以独立检查原始数据。生成最终报告前，再核对两份结果是否一致。

| 工作阶段 | 仓库内置技能 |
| --- | --- |
| 收集信息、定位原因 | [调查研究](../skills/research-analysis/)、[问题诊断](../skills/issue-location/) |
| 设计和呈现 | [方案设计](../skills/solution-design/)、[视觉设计](../skills/visual-design/)、[文书编写](../skills/doc-writing/) |
| 落实任务 | [执行变更](../skills/change-execution/)、[自动化交互](../skills/simulation-operation/) |
| 检查结果 | [用例编写](../skills/use-case-writing/)、[用例执行](../skills/use-case-execution/) |

执行者通过 `query_skill` 按需读取指定范围和名称的技能。基础技能来自仓库，人员扩展技能保存在个人目录。可以把反复用到的步骤沉淀成技能，使用 `skill.yaml` 和 `index.md` 管理说明与正文。

## 任务日志、记忆和上下文

| 信息 | 适合保存什么 | 生效范围 |
| --- | --- | --- |
| 任务日志 | 已验证的阶段结果、关键文件、阻塞和下一步 | 单次执行任务。执行者按需调用 `write_task_log` 追加到 `task_log.jsonl`，压缩后可继续参考。 |
| 记忆 | 跨对话复用的偏好、规则或经验 | “记忆管理”支持查看、搜索、录入、修改和删除。类型可自由填写，适用条件里写清环境，未注明时默认适用于本机。 |
| 上下文摘要 | 有效事实和结论、线索、仍有效的要求、未完成意图、时间顺序及可复用经验 | 在后续模型请求里承接历史。核对逐字原文时仍应回到历史消息或文件。 |

主智能体可用 `record_memories` 和 `query_memories` 维护、查询记忆，活跃记忆作为背景信息传入。环境适用条件是复用时的判断依据，不能用来隔离机密资料。

主智能体按消息中的字符串字符数判断是否触发压缩，超过 65,536 时触发。启用多模态且当前输入有图片时，也可触发压缩。执行者在方案里可选不设置、64K、128K、256K。字符阈值统计跳过开头两条消息，避免系统内容和首条背景信息占用这部分计数。字符数与模型计费的 token 数不同。

## 数据目录与备份

| 内容 | 从源码开发运行 | 安装版 |
| --- | --- | --- |
| 本机数据库 | `data/delepi.db` | `userData/delepi.db` |
| 上传附件 | `bin/conversations/<会话ID>/uploads/` | `userData/bin/conversations/<会话ID>/uploads/` |
| 任务工作文件 | `bin/conversations/<会话ID>/tasks/` | `userData/bin/conversations/<会话ID>/tasks/` |
| 无项目的默认交付目录 | `bin/conversations/<会话ID>/output/` | `userData/bin/conversations/<会话ID>/output/` |
| 远端项目的本机版本库 | `bin/project-git/` | `userData/bin/project-git/` |

`userData` 指 Electron 为当前用户分配的应用数据目录。人员扩展技能位于该目录下的 `roles/<人员昵称>/skills/`。任务工作目录会随执行流程清理，需长期留存的文件请从交付目录另行备份。

退出应用后再备份。对话、设置、模型方案、记忆和人员信息在 SQLite 中。项目分组、目标选择等界面状态还会用到应用的本机存储。需要完整迁移时，保留整个用户数据目录、开发态单独的数据和文件目录，以及自行关联的项目原件。妥善保管包含密钥的数据库、配置导出与备份。

### 模型方案迁移与回退

旧版方案从 `settings.modelProfiles` 迁移至独立的 `model_profiles` 表，保留方案 ID、顺序和对话绑定。迁移逻辑见 [model-profiles.ts](../src/main/db/model-profiles.ts)，本地验证脚本 `test/verify-model-profiles.mjs` 使用临时数据库，覆盖新库、旧库、无效记录与写入中断。

需要用旧客户端检查数据时，先关闭应用，保留完整备份。用[回退脚本](../scripts/rollback-model-profiles.mjs)从源库生成另一个尚不存在的文件。只在副本上验证旧版兼容性，副本仍然包含敏感配置。

```bash
node scripts/rollback-model-profiles.mjs ./backup/delepi.db ./backup/legacy-copy.db
```

## 执行机制

```mermaid
flowchart LR
    A[用户要求和材料] --> B[主智能体规划]
    B --> C[委派执行者]
    C --> D[读取技能和使用工具]
    D --> E[提交简报和文件]
    E --> F{主智能体核对结果}
    F -->|需要补查| C
    F -->|可以交付| G[回答和交付物]
```

[查看原版协作流程图](https://github.com/user-attachments/assets/abf555c8-e4dc-462e-ba6f-8f10cd653677)

主智能体通过 `delegate_executor` 提交七个字段。日常使用时可以直接用自然语言交代任务。

| 字段 | 内容 |
| --- | --- |
| `task_name` | 用于区分执行记录的任务名称 |
| `member_nickname` | 当前可用人员中的负责者 |
| `delivery_type` | 执行结果协议中的“权威简报” |
| `delivery_spec` | 交付时需要检查的内容、文件和依据 |
| `task_target` | 独立可理解的任务目标 |
| `task_boundary` | 允许的改动范围和明确限制 |
| `context` | 与任务相关的结论、来源、时间顺序和已有产物 |
| `delivery_dir` | 可选，目标环境的交付目录绝对路径 |

执行者可以按章节调用 `authoritative_brief_write` 和 `authoritative_brief_read`。交付时使用报告标识校验结果并读取简报，主智能体据此继续委派或答复。Word、Excel、补丁等实际交付物可以随简报提供文件路径。

本机命令由 `run_shell` 执行，脚本由 `run_with_python` 执行，图片与视频分析使用 `inspect_media`。命令和脚本默认超时 180 秒，最长 3,600 秒。需要后台运行的任务可以使用 `suspend`，此时工具返回进程信息，调用者需跟踪和清理后台进程。只对可信文件和可控制的环境启用执行能力。

## 开发与验证

桌面端使用 Electron、React 和 TypeScript。主要目录为 [主进程](../src/main/)、[界面](../src/renderer/)、[共享类型与协议](../src/shared/) 和 [验证脚本](../scripts/)。

准备包含 `node:sqlite` 和 TypeScript 类型剥离能力的 Node.js 环境。首次安装要下载依赖和 Electron，并为 Electron 准备原生模块。

```bash
npm ci
npm run dev
```

Windows x64 使用 Node.js 26 安装依赖时，`better-sqlite3` 会优先读取[仓库内的预编译文件](../vendor/better-sqlite3/)。Node.js 26 使用 ABI 147，Electron 42 使用 ABI 146。复制源码时请保留根目录的 `.prebuild-installrc` 和 `vendor/better-sqlite3/`。其他版本未匹配时仍会尝试下载，下载失败后才需要本机编译工具。

更新 SQLite 依赖或运行时版本时，请根据[上游发布页](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.11.1)核实目标版本、平台和 ABI，并同步更新[校验清单](../vendor/better-sqlite3/SHA256SUMS)。

预置 Python 的依赖清单位于 [requirements](../requirements/)。从源码启动时如未准备预置环境，可以在设置里选自定义解释器。

### 运行检查

`npm run typecheck` 可在安装依赖后执行。其余命令依赖本机 `test/` 目录里的验证脚本，Git 不跟踪这些脚本。

```bash
npm run typecheck
node test/verify-schema-sync.mjs
node --test --test-concurrency=1 test/verify-executor-context.mjs test/verify-model-profiles.mjs test/verify-project-ssh.mjs
```

浏览器交互测试需要 Python、Playwright、openpyxl、OpenCV、NumPy 和 Chrome。使用隔离的模拟接口运行，测试数据与真实会话分开。生成的渲染页面和测试截图在 `.smoke-compiled/` 下。

```bash
python -m pip install playwright openpyxl opencv-python numpy
node test/build-workspace-check.mjs
python test/verify-workspace.py
```

### 构建与打包

在对应系统的构建机上选择一条发布命令。每条命令只构建一次应用，依次生成 **GitHub 全量安装包** 和 **更新服务归档**，不自动上传。

| 构建平台 | 互联网版 | 内网版 |
| --- | --- | --- |
| Windows x64 | `npm run release:win10-internet` | `npm run release:win10-intranet` |
| macOS | `npm run release:mac-internet` | `npm run release:mac-intranet` |

使用能直接执行 TypeScript 的 Node.js，先安装项目依赖。Mac 默认跟随 Node.js 架构，Apple 芯片对应 `arm64`，Intel 对应 `x64`。互联网版读取 `DELEPI_UPDATE_BASE_URL_INTERNET`，内网版读取 `DELEPI_UPDATE_BASE_URL_INTRANET`。Windows 构建机已有私有渠道脚本时继续使用其配置。

| 发布位置 | Windows | macOS |
| --- | --- | --- |
| GitHub 发布附件 | `artifacts/full/<渠道>/<版本>/` 下的 EXE | `artifacts/full/<渠道>/mac-<架构>/<版本>/` 下的 DMG |
| 更新服务 | `artifacts/<渠道>/win10-x64/<版本>/` | `artifacts/<渠道>/mac-<架构>/<版本>/` |

`<渠道>` 为 `internet`（互联网）或 `intranet`（内网）。两个渠道的安装文件同名，上传前核对所在目录。更新服务按 [发布流程](../server/update-server/README.md#按系统和架构发布) 导入归档。

#### 更新归档失败后如何重试

同一版本的归档禁止覆盖。若全量包已生成，请保留构建目录。解决报错后，按渠道运行 `npm run pack:update -- internet` 或 `npm run pack:update -- intranet`，只重试更新归档，复用已有的全量包。

- **Windows** 沿用独立的应用补丁和 Python、Git 组件。保留 `artifacts/.build/`、`artifacts/components/` 和历史版本的文件清单。生成 EXE 补丁还需要构建机上的 `scripts/windows/update.nsi` 和签名证书。
- **macOS 和 Linux** 分别生成 DMG 和 AppImage。请保留上一版更新归档内的 `release.json` 和 `setup.blockmap`。生成差分时只比较同渠道、同系统、同架构的版本。首次发布、差分没有缩小体积或客户端没有可用的旧文件时使用完整包。Mac 保留自动更新下载的当前版本 DMG，Linux 直接使用正在运行的 AppImage。差分还原后校验完整文件。
- **异地生成差分** 可将 `artifacts/full/<渠道>/<平台-架构>/<版本>/` 和上一版的清单、索引按原目录结构带到另一台已安装项目依赖的机器。例如，处理 Apple 芯片版归档可运行 `npm run pack:update -- internet --platform=mac --arch=arm64`。这一步无需 Mac 签名环境。完整安装包仍在 Mac 上构建。

仅调试本机构建时，设置 `DELEPI_UPDATE_BASE_URL` 后运行 `npm run pack`。原有的 `pack:win10`、`pack:mac` 和 `pack:linux` 命令仍可用。调试构建会清理对应的 `release*` 输出目录，不生成发布归档。单独检查当前平台的预置 Python 可运行 `npm run verify:preset-python`。

#### 复用构建缓存

同一工作区内，两个渠道共用构建工具和 Python 下载缓存。保留 `scripts/cache/` 和对应的 `resources/python-*/`。更换工作区时，可以在安装依赖前指定持久目录。下面两组命令任选符合当前系统的一组。

**macOS / Linux**

```sh
export DELEPI_BUILD_CACHE="$HOME/.cache/delepi-build"
export electron_config_cache="$DELEPI_BUILD_CACHE/electron"
export DUGITE_CACHE_DIR="$DELEPI_BUILD_CACHE/dugite"
mkdir -p "$DUGITE_CACHE_DIR"
```

**Windows PowerShell**

```powershell
$env:DELEPI_BUILD_CACHE = 'D:\DelepiBuildCache'
$env:electron_config_cache = Join-Path $env:DELEPI_BUILD_CACHE 'electron'
$env:DUGITE_CACHE_DIR = Join-Path $env:DELEPI_BUILD_CACHE 'dugite'
New-Item -ItemType Directory -Force -Path $env:DUGITE_CACHE_DIR | Out-Null
```

`electron_config_cache` 和 `DUGITE_CACHE_DIR` 分别供安装依赖时的 Electron、Git 下载器使用。打包时优先保留已指定的 `ELECTRON_BUILDER_CACHE`、`ELECTRON_CACHE` 和 `PIP_CACHE_DIR`。未指定长期目录时，依次复用项目缓存、旧版 `artifacts/.cache/` 和系统中已有的缓存。npm 沿用构建机自己的配置。

Windows 会分别查找 7-Zip、签名工具、NSIS 主程序和插件。已有项目缓存和系统缓存可同时使用。缺少压缩或签名工具时复用项目依赖中的程序。缺少 NSIS 文件时，构建脚本优先使用构建机指定的 `ELECTRON_BUILDER_BINARIES_MIRROR`，未指定时从 npmmirror 获取并校验 SHA-256。该地址与 Electron 运行时的镜像配置相互独立。

若构建机无法访问镜像，可将以下原始压缩包放入 `scripts/cache/electron-builder/`，也可以放入 `DELEPI_BUILD_CACHE` 下的 `electron-builder/` 目录。无需解压。

| 文件 | 用途 |
| --- | --- |
| `nsis-3.0.4.1.7z` | NSIS 编译器和 `elevate.exe` |
| `nsis-resources-3.4.1.7z` | 全量安装包使用的 NSIS 插件 |

新机器可从可信构建机复制缓存。只复制 Git 仓库不会带上缓存。系统、架构或依赖版本变化时，缺失的文件仍需下载。重建 Python 环境时 pip 也可能查询软件源。
