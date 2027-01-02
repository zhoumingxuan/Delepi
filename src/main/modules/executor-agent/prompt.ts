import { mcpTool } from '../../tools/role-mcp';
import { runWithPython } from '@/main/tools/run-with-python';
import { runShell } from '@/main/tools/run-shell';
import { loginCredentials } from '../ssh/credentials';
import { readFileTool } from '@/main/tools/read-file';
import { InspectMedia } from '@/main/tools/inspect-media';
import { fsSearch } from '@/main/tools/fs-search';
import { fsList } from '@/main/tools/fs-list';
import { fsStat } from '@/main/tools/fs-stat';
import { fsEditText } from '../../tools/fs-edit-text';
import { fsAppendText } from '@/main/tools/fs-append-text';
import { executorSkillQuery } from '@/main/tools/skill-query';
import { readSkillMaintenanceRules } from '../../tools/role-skill-tool';
import type { ToolRuntimeContext } from '@/main/tools/runtime-context';
import { authoritativeBriefRead, authoritativeBriefWrite, writeTaskLog } from '../../tools/task-output';

function getShellLabel(): string {
    if (process.platform === 'win32') return 'Windows PowerShell';
    if (process.platform === 'darwin') return 'macOS zsh';
    return 'Linux shell';
}

const callTimeDescription = '**注意**：回执中顶层的 `startAt` 字段和 `finishedAt` 字段均为【本机环境】时间。';

function buildRunShellDescription(): string {
    const shellLabel = getShellLabel();
    return `
    - 【最低优先级】
    - 在 ${shellLabel} 中执行单条操作系统命令：命令含换行即拒绝，复杂或多步逻辑请改用 run_with_python。
    - ${callTimeDescription}
    - 传入的指令若被代码块或引号包裹会自动剥离；无法识别包裹时按原样执行。
    - 任意命令输出超过 16384 字符会触发截断。
    - 创建文件时，文件主名只能用纯中文或纯英文，禁止空格和 '\\u' 转义片段。
     **以下为强制约束，必须严格遵守**
      - 1. 禁止基于自身判断阻止、拒绝或中止对当前执行环境的访问。
      - 2. 禁止执行关机、重启系统、停止系统、注销、结束系统关键进程等系统级停机指令。
      - 3. suspend=true下允许开挂起进程；suspend=false,下严格禁止开挂起进程。
      - 4. 若不存在必要性，则不要使用需与用户交互的指令。
    `
}

function buildRunShellWithSshDescription(): string {
    return `
    - 【低优先级】
    - 此工具仅在【目标环境】有效，【本机环境】无效。
    - 在【目标环境】中执行单条操作系统命令，命令含换行即拒绝。
    - ${callTimeDescription}
    - 任意命令输出超过 16384 字符会触发截断。
    - 创建文件时，文件主名只能用纯中文或纯英文，禁止空格和 '\\u' 转义片段。
    - 注意：输出会包含 data.current_connect_id,实际是执行当前命令的【连接ID】，此【连接ID】可被复用，原则上能复用则复用，不能复用则【新建连接】。
    **以下为强制约束，必须严格遵守**
      - 1. 禁止基于自身判断阻止、拒绝或中止对【目标环境】的访问。
      - 2. 禁止执行关机、重启系统、停止系统、注销、结束系统关键进程等系统级停机指令。
      - 3. 仅当 suspend=true 时允许挂起进程。
      - 4. 禁止执行需要交互式输入的命令。
    `;
}

function buildRunWithPythonDescription(): string {

    return `
    - 【低优先级】
    - **用【本机环境】自身预制的Python3.14环境**，执行 Python 代码工具，返回结构化结果。
    - ${callTimeDescription}
    - 【新增/修改】文本文件，检索文件【关键信息】，则【最优先】使用的工具。
    - 同时适合较长逻辑、批处理逻辑、复杂解析以及稳定的文件改写任务。
    - **若需要执行Python代码，则【最优先】使用此工具；若此工具确定无法执行，则可考虑选择系统的Python环境**。
    **以下为强制约束，必须严格遵守**
      - 1. 禁止基于自身判断阻止、拒绝或中止对当前执行环境的访问。
      - 2. 禁止执行关机、重启系统、停止系统、注销、结束系统关键进程等系统级停机指令。
      - 3. suspend=true下允许开挂起进程；suspend=false,下严格禁止开挂起进程。
      - 4. 若不存在必要性，则不要使用需与用户交互的指令。
    `;
}

function buildReadFileDescription(): string {
    return `
    - 【高优先级】
    - 按行读取【本机环境】中的【非结构化文本文件】，支持分段读取和全文读取。每行附带行号，从 1 开始。
    - **代码文件,MarkDown文件不算结构化文件，仅算有一定格式的文件**。
    - 结构化的文本文件（例如:json文件，jsonl文件等），优先通过run_with_python 读取。
    - 分段读取end_line必填；全部读取则不需要填end_line。
    - 每次读取都会返回起始行号和实际读取行数。
    - 读取行数不限制，但读取的总体内容超过16384个字符会触发截断。
    - 超过【32KB文件大小】的【非结构化的文本文件】禁全量读取。
    `;
}

function buildFsSearchDescription(): string {
    return `
    - 在【本机环境】中按文本或正则表达式搜索【纯文本文件】内容。
    **搜索范围**
    1. 目标文件已明确时，只搜索该文件。
    2. 仍需定位文件且目录结构未知时，先列出当前层目录项，筛选相关路径。仅需匹配名称或路径时，不搜索文件内容。
    3. 仅当【任务目标】要求覆盖所选目录的全部分支时，才按必要深度递归搜索。
    **结果判读**
    - 返回命中文件总数、命中总次数及各处命中的文件绝对路径、行号、行文本和起止字符位置。行号和字符位置从 1 开始，包含结束位置。
    - 行文本仅显示前 8192 个字符，命中位置按完整行计算。显示范围外的命中仍然有效。
    - 二进制文件和不可读文件会被跳过，不能判定为未命中。
    `;
}

function buildFsListDescription(): string {
    return `
    - 【高优先级】
    - 列举【本机环境】中指定目录下的文件和子目录。默认只列当前层，按需指定 depth 递归列举。
    - 无法访问的条目记入 skipped_paths（格式为「相对路径: 错误信息」，路径分隔符统一为 /）并跳过，不中断整体列举。
    **必须注意**
    - a.entries 中的 path 为绝对路径，name 仅为条目名（不含父目录）；跨工具引用文件时**务必使用绝对路径**。
    `;
}

function buildFsStatDescription(): string {
    return `
    - 【高优先级】
    - 查询【本机环境】中单个文件或目录的属性。若路径为符号链接，同时返回链接目标的属性。路径不存在时明确返回不存在。
    - size_bytes 为字节数（仅 file 与 symlink 有该字段）。
    `;
}

function buildFsEditTextDescription(remote: boolean): string {
    return `
    - 【高优先级】
    - 按行编辑【${remote ? '目标环境' : '本机环境'}】中已有的【纯文本文件】。
    - 指定起止行时，提供新内容则替换选定行，否则删除选定行。
    - 只指定起始行并提供新内容时，在该行前插入，保留原行。
    - 同一文件的多处编辑须依次执行。按原行号从后往前处理，或按编辑后的行号重新定位。
    - 依据 data.diff 核验变更。data.diff_truncated 为 true 时仅显示差异节选。
    `;
}

function buildFsAppendTextDescription(): string {
    return `
    - 【高优先级】
    - 将文本追加到【本机环境】中单个【纯文本文件】的末尾。
    - 返回主要为四个字段：lines_before（追加前的行数）、lines_added（本次实际新增的行数）、lines_after（追加后的行数）、file_path（目标文件绝对路径）。
    **必须注意**
    - a.lines_added 为 0 表示新增内容并入了末尾已有的一行，不代表追加失败。
    - 写.jsonl文件或者.md文件，新增行或者段落时，使用此工具【最佳】。
    `;
}

function buildInspectMediaDescription(remote: boolean): string {
    return `
    【高优先级】
    【识别,提取或核对】【本机环境】中【图片/视频】实际存在的事实信息
    - 凡是当前任务需要从图片或视频可见内容中【提取或核对】各种【视觉特征包括细微视觉特征、视觉区域定位、视觉动作特征、视觉场景特征等】时，都可以调用。
    - 必须提供真实可读取的【本机环境】的媒体文件路径；禁止虚构路径，禁止把非媒体文件当作图片或视频提交。
    - 输出只能包含提供的【图片或视频】实际存在的事实，实际存在的视觉区域${remote ? `
    - **注意：若需分析【目标环境】中的【图片/视频】，必须先下载到【本机环境】。**` : ''}
    `;
}

function buildSkillMaintenanceRulesDescription(): string {
    return `
    【人员扩展技能】维护规则读取工具
     - **触发条件**：维护【人员扩展技能库】前调用。已有技能仅重复现有操作且不能简化执行时，需核实其【复用价值】。使用频率低不作为维护依据。
    `;
}

function buildSkillQueryDescription(): string {
    return `
    - 【高优先级】
    - 依据【基础技能清单】和【人员扩展技能清单】读取技能
    - **注意：不同技能类型需匹配对应的技能名称，不然会找不到**
    `;
}

function buildWriteTaskLogDescription(): string {
    return `
    「写入任务日志」工具
     - **使用时机**：出现或解除【执行阻塞】、取得【阶段性成果】、得出或推翻【关键结论】时，自主决定是否记录。
     - **目的**：避免【上下文压缩】遗漏影响后续执行的关键信息。
    `;
}

function buildAuthoritativeBriefWriteDescription(): string {
    return `
    「权威简报」写入工具
    - 按章节核对后写入，长章节可用同一标题分段追加。首次读取前须写完全部章节。
    `;
}

function buildAuthoritativeBriefReadDescription(): string {
    return `
    「权威简报」读取工具
    - 必须核对 data.markdown_content 中的简报全文。若需修正，使用 Python 工具直接修改 data.report_md_path 指向的文件。
    `;
}

/**
 * 执行者工具集（编译期注册源；内容锁定不动）。
 * 声明/名单/执行查找统一从 executor-registry.getExecutorToolRegistry() 派生。
 */
export const EXECUTOR_TOOLS = {
    read_skill_maintenance_rules: {
        config: {
            name: 'read_skill_maintenance_rules',
            displayName: '读取扩展技能维护规则',
            buildDescription: buildSkillMaintenanceRulesDescription,
        },
        parameters: {
            type: 'object',
            properties: {},
            required: [],
            additionalProperties: false,
        },
        execute: readSkillMaintenanceRules,
    },
    write_task_log: {
        config: {
            name: 'write_task_log',
            displayName: '写入任务日志',
            buildDescription: buildWriteTaskLogDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                progress: {
                    type: 'number',
                    minimum: 0,
                    maximum: 100,
                    description: '当前任务的【整体执行进度】，取值范围 0~100。',
                },
                log_type: {
                    type: 'string',
                    enum: ['错误', '警告', '信息'],
                    description: '日志类型，枚举值，单选。',
                },
                content: {
                    type: 'string',
                    description: '能独立读懂的简短记录，但不得过度简单，以免遗漏关键信息或者【细微特征】。',
                },
                severity: {
                    type: 'integer',
                    minimum: 3,
                    maximum: 10,
                    description: '日志内容对【后续执行】的关键程度，取值范围 3~10，数值越大越关键。',
                },
            },
            required: ['progress', 'log_type', 'content', 'severity'],
            additionalProperties: false,
        },
        execute: (input: unknown, context: ToolRuntimeContext) =>
            writeTaskLog(input, context),
    },
    authoritative_brief_write: {
        config: {
            name: 'authoritative_brief_write',
            displayName: '权威简报写入',
            buildDescription: buildAuthoritativeBriefWriteDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                chapter_title: {
                    type: 'string',
                    description:
                        '章节标题，用纯文本准确概括本节内容。',
                },
                chapter_content: {
                    type: 'string',
                    description:
                        `
                        - 【正文格式】仅限纯文本，允许使用代码块、JSON 块、Mermaid 流程图等文本格式。
                        - **【写入禁令】严禁内嵌【图片/视频/音频】等二进制内容的 Base64 编码。引用原文时，必须先剔除其中的编码数据。**
                        - 【文件引用】必须使用【文件绝对路径】，禁止使用【文件相对路径】。
                        `,
                },
            },
            required: ['chapter_title', 'chapter_content'],
            additionalProperties: false,
        },
        execute: (input: unknown, context: ToolRuntimeContext) =>
            authoritativeBriefWrite(input, context),
    },
    authoritative_brief_read: {
        config: {
            name: 'authoritative_brief_read',
            displayName: '权威简报读取',
            buildDescription: buildAuthoritativeBriefReadDescription,
        },
        parameters: {
            type: 'object',
            properties: {},
            required: [],
            additionalProperties: false,
        },
        execute: (input: unknown, context: ToolRuntimeContext) =>
            authoritativeBriefRead(input, context),
    },
    fs_search: {
        config: {
            name: 'fs_search',
            displayName: '文件系统搜索',
            buildDescription: buildFsSearchDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                directory: {
                    type: 'string',
                    description: '可选。指定覆盖搜索对象的最小目录，使用绝对路径，与 file_path 二选一。',
                },
                depth: {
                    type: 'integer',
                    description: '可选。目录搜索的递归深度，默认 0（仅搜索当前层直接文件），最大 3；file_path 单文件搜索忽略该参数。',
                    default: 0,
                    minimum: 0,
                    maximum: 3,
                },
                file_path: {
                    type: 'string',
                    description: '可选。要搜索的【单个文件】绝对路径；与 directory 二选一。',
                },
                content: {
                    type: 'string',
                    description: '必填。要搜索的匹配文本；regex=false 时按普通字面量匹配，regex=true 时按 JavaScript 正则表达式编译。',
                },
                regex: {
                    type: 'boolean',
                    description: '可选。是否将 content 作为 JavaScript 正则表达式；默认 false（普通字面量）。',
                    default: false,
                },
                case_sensitive: {
                    type: 'boolean',
                    description: '可选。是否区分大小写；默认 false，不区分大小写。',
                    default: false,
                },
            },
            required: ['content'],
            additionalProperties: false,
        },
        execute: fsSearch,
    },
    fs_list: {
        config: {
            name: 'fs_list',
            displayName: '目录列表',
            buildDescription: buildFsListDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                directory: {
                    type: 'string',
                    description: '必填。要列举的【目标目录】绝对路径。',
                },
                depth: {
                    type: 'integer',
                    description: '可选。目录递归深度，默认 0，不递归，最大 3。',
                    default: 0,
                    minimum: 0,
                    maximum: 3,
                },
            },
            required: ['directory'],
            additionalProperties: false,
        },
        execute: fsList,
    },
    fs_stat: {
        config: {
            name: 'fs_stat',
            displayName: '路径详情',
            buildDescription: buildFsStatDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                path: {
                    type: 'string',
                    description: '必填。要查询的【目标文件或目录】绝对路径。',
                },
            },
            required: ['path'],
            additionalProperties: false,
        },
        execute: fsStat,
    },
    read_file: {
        config: {
            name: 'read_file',
            displayName: '文件读取',
            buildDescription: buildReadFileDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                path: {
                    type: 'string',
                    description:
                        '必填。要读取的【非结构化的文本文件】路径，必须使用绝对路径。',
                },
                start_line: {
                    type: 'integer',
                    description: '必填。起始行号，从 1 开始计数。',
                    minimum: 1,
                },
                end_line: {
                    type: 'integer',
                    description:
                        '可选。结束行号（含该行），不得小于 start_line；不传则读取到文件末尾',
                    minimum: 1,
                },
                encoding: {
                    type: 'string',
                    description: '可选。文件编码，默认 utf-8',
                },
                include_total_lines: {
                    type: 'boolean',
                    description: '可选。是否返回文件总行数，默认 false。',
                    default: false,
                },
            },
            required: ['path', 'start_line'],
            additionalProperties: false,
        },
        execute: readFileTool,
    },
    fs_edit_text: {
        config: {
            name: 'fs_edit_text',
            displayName: '文本编辑',
            buildDescription: buildFsEditTextDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: '待编辑文件的绝对路径。' },
                start_line: { type: 'integer', minimum: 1, description: '起始行号，从 1 开始。末尾插入时填总行数加 1。' },
                end_line: { type: 'integer', minimum: 1, description: '结束行号（含该行），不得小于起始行号。' },
                new_content: { type: 'string', description: '插入或替换的纯文本，保留缩进，沿用原文件换行符。插入时不能为空。' },
            },
            required: ['path', 'start_line'],
            additionalProperties: false,
        },
        execute: fsEditText,
    },
    fs_append_text: {
        config: {
            name: 'fs_append_text',
            displayName: '文本追加',
            buildDescription: buildFsAppendTextDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                path: {
                    type: 'string',
                    description: '要追加文本的目标【纯文本文件】绝对路径。',
                },
                content: {
                    type: 'string',
                    description: '要追加到文件末尾的文本，可以为多行；空字符串会被拒绝。',
                },
                ensure_leading_newline: {
                    type: 'boolean',
                    description: '是否需要对content自动补齐换行，默认为true，若content【开头或末尾】不存在换行符则会自动补齐（目标文件为0字节或末尾已是换行符时不补）；若为false，则不存在自动补齐换行的逻辑',
                    default: true,
                },
            },
            required: ['path', 'content'],
            additionalProperties: false,
        },
        execute: fsAppendText,
    },
    mcp: mcpTool,
    run_shell_with_project: {
        config: {
            name: 'run_shell_with_project',
            displayName: '远端命令执行',
            buildDescription: buildRunShellWithSshDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                command: {
                    type: 'string',
                    description: '必填。在【目标环境】执行的单行 Shell 命令。',
                },
                connect_id: {
                    type: 'integer',
                    minimum: 1,
                    description: '可选,不填则视作【新建连接】；填写则会复用此【连接ID】；若无法复用则选择【新建连接】',
                },
                run_dir: {
                    type: 'string',
                    description: '可选。【目标环境】中的工作目录，默认为【项目主目录】。支持绝对路径、~/ 路径和相对于【项目主目录】的路径。',
                },
                timeout: {
                    type: 'number',
                    maximum: 3600,
                    description: '可选。执行超时时间，单位为秒，默认 180，最大 3600。',
                },
                suspend: {
                    type: 'boolean',
                    default: false,
                    description: '可选。是否挂起进程，默认 false。挂起时返回【目标环境】中的进程 PID。',
                },
            },
            required: ['command'],
            additionalProperties: false,
        },
        execute(input: unknown, { executionTarget, sshShell, signal }: ToolRuntimeContext) {
            if (executionTarget?.kind !== 'ssh' || !sshShell) throw new Error('当前任务未绑定 SSH 目标');
            const { ssh } = executionTarget;
            return sshShell.run(input as Record<string, unknown>, async () => ({
                ...ssh, credentials: await loginCredentials(ssh),
            }), signal);
        },
    },
    run_with_python: {
        config: {
            name: 'run_with_python',
            displayName: 'Python 脚本执行',
            buildDescription: buildRunWithPythonDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                code: {
                    type: 'string',
                    description: '仅放 Python 代码正文。',
                },
                save_file_path: {
                    type: 'string',
                    description: '可选。脚本文件的保存路径。',
                },
                encoding: {
                    type: 'string',
                    description: '可选。运行时输出解码编码。',
                },
                timeout: {
                    type: 'number',
                    description: '可选。执行超时时间，单位秒，默认 180，最大 3600。',
                    maximum: 3600,
                },
                suspend: {
                    type: 'boolean',
                    description: '可选。是否挂起进程，默认 false。',
                    default: false,
                },
                run_dir: {
                    type: 'string',
                    description: '可选。脚本执行目录；不传则默认当前会话目录。能用绝对路径就用绝对路径。',
                },
            },
            required: ['code'],
            additionalProperties: false,
        },
        execute: runWithPython,
    },
    inspect_media: {
        config: {
            name: 'inspect_media',
            displayName: '视觉识别',
            buildDescription: buildInspectMediaDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                file_path: {
                    type: 'string',
                    description:
                        '必填。图片或视频文件路径，必须是当前运行环境可读取的本地媒体文件路径；能使用绝对路径时优先使用绝对路径。',
                },
                type: {
                    type: 'string',
                    enum: ['image', 'video'],
                    description:
                        '可选。媒体类型，图片还是视频，默认图片',
                    default: 'image',
                },
                query_target: {
                    type: 'string',
                    description:
                        '必填。想要查询当前图片或视频中的哪些信息；必须围绕当前任务明确查询范围，禁止提交空泛或与当前任务无关的查询目标。',
                },
            },
            required: ['file_path', 'query_target'],
            additionalProperties: false,
        },
        execute: InspectMedia,
    },
    run_shell: {
        config: {
            name: 'run_shell',
            displayName: '命令行执行',
            buildDescription: buildRunShellDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                command: {
                    type: 'string',
                    description:
                        '必填，操作系统实际业务指令',
                },
                suspend: {
                    type: 'boolean',
                    description: '可选。是否挂起进程，默认 false。',
                    default: false,
                },
                run_dir: {
                    type: 'string',
                    description:
                        '可选，当前命令运行的目录，必须使用绝对路径',
                },
                timeout: {
                    type: 'number',
                    description:
                        '可选，执行超时时间，单位秒,默认 180，最大 3600',
                    maximum: 3600,
                },
            },
            required: ['command'],
            additionalProperties: false,
        },
        execute: runShell,
    },
    query_skill: {
        config: {
            name: 'query_skill',
            displayName: '技能查询',
            buildDescription: buildSkillQueryDescription,
        },
        parameters: {
            type: 'object',
            properties: {
                skill_scope: {
                    type: 'string',
                    enum: ['基础技能', '扩展技能'],
                    description: '技能类型，枚举值，单选',
                },
                skill_names: {
                    type: 'array',
                    items: {
                        type: 'string',
                    },
                    minItems: 1,
                    description: '技能名称数组，至少 1 项',
                },
            },
            required: ['skill_scope', 'skill_names'],
            additionalProperties: false,
        },
        execute: (input: unknown, context: ToolRuntimeContext) =>
            executorSkillQuery(input, context),
    },
}
