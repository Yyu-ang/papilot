## 打开或导入文档

点击 **New document**（新建文档）或 **Import or open**（导入或打开；侧边栏顶部的文档菜单随时可以添加或切换文档）。同一个对话框包含 **Blank**、**Import or open** 和 **Templates** 三个标签页，切换标签页时会自动保留已填写的名称、保存位置和链接。

### 选择引入文档的方式

| 方式 | 文件保存位置 | 是否保持远端同步？ | 适用场景 |
| --- | --- | --- | --- |
| **Open existing folder**（`File › Open Document…`，`⌘O` / `Ctrl+O`） | 直接使用你原有的本地文件夹 | 沿用该文件夹原有的 Git 远端（如有） | 本地已有 LaTeX / Typst 仓库（如 `~/documents/my-doc`）或 Markdown 文件，希望改动直接落回原目录 |
| **Import a copy**（文件夹、`.zip`、arXiv、GitHub、`.tar.gz` 或只读 Overleaf `/read/…`） | 在 Papilot 数据目录 `papers/` 下新建副本 | **否** —— 一次性源码快照 | 希望安全试验、阅读/改写某篇 arXiv 论文（如 `https://arxiv.org/abs/1706.03762`），或保留原文件不动 |
| **导入并开启 Overleaf 同步**（打开 **Keep in sync with Overleaf**） | 在 Papilot 数据目录 `papers/` 下新建副本 | **是** —— Papilot 运行期间双向实时同步 | 合作者仍在 Overleaf 中编辑，需要双方改动在约 1 秒内互通（详见 [Overleaf 同步](overleaf.md)） |

### 支持的链接格式与压缩包上限

- **链接与源码包**：支持 arXiv 摘要页/PDF/HTML/源码链接（支持指定版本如 `v2`）、Overleaf 项目与分享链接（`/project/…` 和 `/read/…`，请完整保留 `#` 后的片段）、公开 GitHub 仓库链接（下载默认分支快照；私有仓库请先导出 ZIP 上传），以及公开 HTTPS 的 `.zip`、`.tar`、`.tar.gz` 源码包。打开本地文件夹以及上传本地 ZIP/文件夹均流式处理，不设固定的大小或文件数上限。
- **远程浏览器选目录**：在手机或平板浏览器中通过 Tailscale 连接主机时，点击 **Browse…** 即可列出 Papilot 主机上的非隐藏文件夹。列表会随输入的路径更新，可以直接在浏览器里选择保存位置或文档目录。
- **首次编译未通过时**：导入窗口会保留已准备好的文件，你可以切换主文件或编译引擎后重试，点击 **Help fix compilation** 让已连接的智能体诊断并生成未提交的修复供你检查，或点击 **Continue later** / **Add and fix later**。详见[故障排查](troubleshooting.md#论文无法编译)。

## 从模板开始

打开 **New document → Templates**（新建文档 → 模板，或直接访问 [papilot.ai/universe/](https://papilot.ai/universe/) 并在任意模板上点击 **Open in Papilot**）：

- **模板覆盖范围**：支持在 **LaTeX**（Papilot Universe）与 **Typst**（Typst Universe）之间切换，涵盖高校学位论文、期刊与会议投稿套件、幻灯片、海报、简历和书籍，并为 **400 多个学术会议**（NeurIPS、ICML、ICLR、CVPR、ACL 等常用 AI 会议优先排列）指明官方模板。
- **创建即可编译**：填写 **Document name**（文档名称）并选择 **Save in** 父目录，点击 **Create document**（创建文档）。Papilot 会下载所选模板版本、校验 SHA-256、初始化本地 Git 历史（无需 GitHub 账号）、自动配好主文件（及对应 LaTeX 引擎）并完成首次编译，且绝不覆盖已有文件夹。
- **离线可用**：内置的 **Example project** 与 **Blank** 空白文档完全支持离线创建；模板目录暂时无法加载时点击 **Retry** 不会丢失已填信息。

![Papilot Universe 模板库](../../assets/readme-showcase/why-universe.zh-CN.png)

## Typst 文档

Papilot 也支持编译用 [Typst](https://typst.app) 编写的文档，并在右侧编辑源码时实时同步预览 PDF。请在主机上安装 `typst` 命令（例如 `brew install typst`、`winget install --id Typst.Typst` 或 `cargo install --locked typst-cli`）；Typst 文档不需要 TeX 发行版。

- **打开或从模板创建**：照常打开或导入文件夹，或者打开 **New document → Templates** 并将格式从 **LaTeX** 切换为 **Typst**，直接浏览并创建 [Typst Universe](https://typst.app/universe) 模板。文件夹里没有 LaTeX 主文档时，Papilot 会选择没有被其他 Typst 文件 include 或 import 的 Typst 文件，优先 `main.typ`；有多个候选时会请你选择要编译的文件。**Files** 列表会为这些文件显示 **Compile this document**。
- **批注、编辑源码与审阅**：Typst 不生成 SyncTeX，Papilot 通过比对 PDF 上印出的文字和源码文字，把 PDF 位置对应回源码。正文会对应到准确的源码行（包括 `#include` 的文件）；公式、表格和模板生成的文字可能对应到最近的一行，也可能没有对应。审阅会按 Typst 标题（`=`、`==`、`#heading(...)`，跨 `#include` 文件）对改动分组，**Papilot Writer** 也能直接解析 Typst 文档大纲、图表、标签与引用。
- **文献库与引用检查**：Papilot 会自动识别 `#bibliography(...)` 指定的 `.bib` 与 Hayagriva `.yml` / `.yaml` 文献文件，追踪跨 `#include` 文件的 `@key` 和 `#cite(<key>, ...)` 引用（并排除文档内部 `<label>` 交叉引用），因此**文献库**、引用核查、证据标记和审阅文献改动检查都像 LaTeX 文档一样可用。
- **问题列表**：Typst 的错误和警告会带着文件与行号显示在 **Problems** 列表中。有错误的 Typst 论文不会生成新的 PDF，因此会继续显示上一版 PDF。**Fix with an agent…** 会直接创建修复任务；编译设置诊断只适用于 LaTeX 论文。

## Markdown 文档

打开单个 Markdown 文件（`.md` 或 `.markdown`），即可以排版好的页面阅读它，并让智能体修改。无需安装任何东西，Papilot 也不会在文件所在文件夹中创建 Git 仓库或其他文件。

- **打开**：在桌面应用中选择 **File › Open Markdown File…**，或在导入对话框的 **Open existing folder** 中输入文件路径。Papilot 会在自己的数据文件夹中保存一份带版本历史的副本，并与你的文件保持同步：在 Papilot 中保存会写入你的文件，在其他编辑器中保存后，Papilot 会在一两秒内更新。如果两边同时改动，以你的文件为准。再次打开同一个文件时，会恢复它的任务和历史。
- **阅读**：文档以排版后的页面显示，支持表格、任务列表、`$…$` / `$$…$$` / `\(...\)` 公式以及原文件旁的本地图片。点击工具栏中的 **Page style** 菜单，可切换页面风格（**Paper** 学术衬线、**GitHub** 风格，或带实时字数/字符统计的 **HotCRP** rebuttal 风格）和页面宽度（**Narrow**、**Standard**、**Wide**、**Full width**）。点击段落、标题或列表项，会在源码编辑器中打开对应的行；保存后页面随之更新。点击工具栏中的打印按钮（或 **File › Print…**、`⌘P` / `Ctrl+P`）可打印或另存为 PDF。网页链接在新标签页中打开，指向其他文件的链接不会跳转，远程图片只显示其描述文字。
- **页面批注**：在排版后的页面上选中文字即可添加批注、标记删除/替换或按颜色分组高亮。批注会显示在 **My notes** 中、随文档编辑自动跟踪行号变化，并可连同引用原文、章节上下文与源码行号一起发送给智能体。
- **智能体任务与审阅**：任务像修改论文一样修改文档。审阅会以排版后的形式并排显示每段改动前后的内容，并标出改动的词语和行内格式变化；接受、拒绝、评论和撤销与论文相同，**Apply** 会把结果写入你的文件。
- **不同之处**：Markdown 文档暂不支持 AI 审阅技能、带批注 PDF 导出、Version Management、文献库和文件列表。从 Papilot 中移除文档不会改动你的文件。

<a id="管理论文与多主文档仓库"></a>
## 管理文档与多主文档仓库

- **切换编译主文档**：点击侧边栏顶部文档名右侧的**文件夹**按钮打开 **Files** 菜单（悬停可查看当前编译的主文件名，如 `main.tex` 或 `main.typ`）：自动识别的可编译主文档旁会常驻显示绿色播放按钮（**Compile this document**），悬停或聚焦到其他任意 `.tex` / `.typ` 文件行时也会显示编译按钮，方便处理包装入口文件或在同一仓库的正文、幻灯片与审稿回复信之间切换，并各自独立记住编译设置与阅读位置。
- **重命名、更改位置或移除文档**：打开侧边栏顶部的文档菜单，点击文档旁的**铅笔**图标即可修改名称、更新仓库路径或点击 **Remove document**（移除文档）。移除文档只会清理 Papilot 内的任务、对话与批注记录，磁盘上的源文件、Git 历史和工作树都会完整保留。
