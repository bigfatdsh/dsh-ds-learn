# DS Learn 设计系统：晨光书房 × 学习仪表

> 基线：DSH 0.3.0-rc.5 · DS Learn 1.0 · 2026-12-26  
> 范围：全屏 Learning Shell 的视觉、布局、交互与文案契约。数据模型、宿主 API、组卷与统计服务另见同目录 `data-model.md` 等专项文档，业务口径以其为准；本文不授权改动宿主 DSH。

> **2026-12-26 第二轮壳层更新（以此为准）**：初版「`shell.overlay` 全屏壳 + 自绘侧栏」已作废（与 DSH 原生侧栏/顶部 52px 收起条冲突）。现行结构是：DS Learn 注册在 DSH 原生 `main` 槽位（key `ds-learn`），使用**页内顶栏**（学习区=科目切换器、新建科目、功能 tab、AI 导师、返回 DSH、新对话）和移动端 top bar/bottom nav；DSH 原生侧栏始终可见，是唯一全局导航。AI 导师/新对话直接进入 DSH 原生 conversation；会话切换、归档、重命名都在 DSH 原生侧栏完成。正文中关于「全屏独立壳层 / 280px 自绘侧栏 / 侧栏底部导航 / overlay 悬浮审批条」的段落属于历史设计稿，不再作为实现依据。

## 0. 不可协商的约束

- **原生主区域壳层（现行）**：Learn 是 `main` 槽位里的 `.dsl-root.dsl-embedded` 页面；DSH 原生侧栏保持可见、不遮挡、不测量其宽度。页内顶栏承载学习区/科目切换、功能页签和「返回 DSH」；移动端用 top bar + bottom nav。AI 导师是 DSH 原生 conversation，不在其上叠加自绘侧栏或全屏 overlay；Dsh 原生审批/追问/设置模态天然压在 Learn 页面之上。作答中先走退出确认。
- **样式隔离**：只定义、读取 `--dsl-*`。禁止读写或覆盖 `--dsh-*`、宿主 class 与全局主题；不写 `html` / `body` 级主题选择器。主题挂在 `.dsl-root[data-dsl-theme]`，所有弹层也 portal 到 `.dsl-root` 内。
- **学习区隔离**：每个页面状态与请求都带当前学习区 `spaceId`；切区时清空勾选、筛选、打开的知识抽屉/弹层，取消在途请求，回到目标区「今日学习」；作答进行中或导入预览有未保存改动时先确认。题库、错题、知识树、测验、报告、导入队列、AI 会话仅取当前区；主题与无障碍偏好是全局的，不按区隔离。
- **主行动唯一**：同一可见交互层最多一个实心主按钮（或主行动卡内一个）；其余为次按钮、幽灵按钮或文字链接；无必要行动时允许为 0。破坏性动作永远不用玉青主按钮，用 `.dsl-btn--danger`。
- **状态用属性**：区域状态 `data-state="loading|empty|error|partial|ready"`；交互态用 `aria-selected/current/expanded/pressed` 与 `disabled`；不能只换 class 而丢语义。
- **先读后看**：正文、题干、对话与解析永远在无纹理、无渐变的纸面上；装饰、仪表、动效在阅读内容前让路。

## 1. 视觉概念与三条原则

**晨光书房**管阅读面：低饱和米纸、暖墨、宋体页标题、玉青与朱砂。**学习仪表**管决策面：清晰大数字、掌握度环、可解释的进度和唯一行动。配比约 **70% 纸面留白 / 20% 墨色结构 / 10% 信号色**；只用暖、静、可久读的颜色。

| 原则 | 落地规则（编码时直接执行） |
|---|---|
| **1 纸面优先** | 阅读内容用 `--dsl-surface` / `--dsl-bg`；题干和正文行宽 ≤36em，左对齐、不两端对齐；纸纹只在根层且不透明度 ≤.04；只有今日主行动卡（`.dsl-primary-action--hero`）与引导页顶部可用 `--dsl-mist`；公式不截断。 |
| **2 一屏一主行动** | 今日、题库、测验报告、知识抽屉、空态各只有一个主按钮或主行动卡；选择条、表头、行尾只放次按钮/链接；弹窗打开时底层主按钮已 inert，不计入。 |
| **3 可解释的仪表** | 每个数字都有范围、分母、时间窗；掌握度直接用服务端 `score`（0–100）与 `color` 四档（未掌握 red / 入门 orange / 熟悉 yellowgreen / 掌握 green），同时给分数、档位数字与文字；不在前端重算颜色；`evidenceCount=0` 的已确认节点标「待检验」并按服务端先验显示，`status=pending` 节点不显示掌握度；不做排名、不做羞耻化提示、不编造精度。 |

**与宿主 DSH 的区别**：宿主是冷灰蓝、等宽、工具面板式的工程控制台；DS Learn 是暖米纸底（`#F4EFE5` / `#161813`）、玉青强调、朱砂错题、宋体页标题、16px 卡片圆角与纸感留白。AI 导师可以复用 DSH 原生会话能力，但不得嵌入宿主聊天 DOM 或继承其样式，只使用本文 token 重画。学习区内不出现“兼容 DSH 风格”的混搭页。

## 2. Token

**启用**：JS 把「主题」解析成实际值写给 `.dsl-root` 的 `data-dsl-theme="light|dark"`（默认 light，深色仅做覆盖块）；仅当偏好为「跟随系统」时监听 `prefers-color-scheme` 变化，并同步 `color-scheme`。主按钮用 `accent` + `on-accent`，焦点环统一 `--dsl-focus`；不要给 `html`/`body` 写主题。

### 2.1 色彩（完整 light / dark）

| Token | 语义 | Light | Dark |
|---|---|---|---|
| `--dsl-bg` | 应用底、阅读区底 | `#F4EFE5` | `#161813` |
| `--dsl-bg-sunken` | 下沉区、作答页外底 | `#ECE5D7` | `#10120E` |
| `--dsl-surface` | 卡、纸、输入框 | `#FFFDF8` | `#20231D` |
| `--dsl-surface-2` | 悬停、次级填充 | `#F8F2E7` | `#282B24` |
| `--dsl-surface-raised` | 菜单、浮层 | `#FFFDF8` | `#2D3028` |
| `--dsl-ink` | 主文字 | `#22251E` | `#F3ECDE` |
| `--dsl-ink-2` | 次文字、正文强调 | `#3B3E34` | `#D8D0C0` |
| `--dsl-muted` | 说明、meta、placeholder | `#5E6153` | `#B0A898` |
| `--dsl-subtle` | 禁用、装饰刻度；不承载信息 | `#7E8172` | `#938D7E` |
| `--dsl-border` | 发丝分隔、静默边界 | `#D9D1C0` | `#3C3E35` |
| `--dsl-border-strong` | 控件边界、次按钮 | `#8B826E` | `#777768` |
| `--dsl-accent` | 玉青：主按钮、链接、选中 | `#176C62` | `#7CCFC0` |
| `--dsl-accent-hover` | accent 悬停 | `#115B52` | `#97DBCF` |
| `--dsl-accent-pressed` | accent 按下 | `#0D4B44` | `#60B8A9` |
| `--dsl-on-accent` | accent 上的文字/图标 | `#FFFDF8` | `#0D2521` |
| `--dsl-accent-soft` | 选中底、提示底 | `#DDEFE8` | `#1F3933` |
| `--dsl-accent-line` | 装饰线、边 | `#8CC8BD` | `#3D6B62` |
| `--dsl-error` | 朱砂：错题、错误、危险 | `#B44231` | `#F18B77` |
| `--dsl-error-hover` | error 悬停 | `#9C3526` | `#F6A492` |
| `--dsl-error-soft` | 错误提示底 | `#F9E6E0` | `#452620` |
| `--dsl-on-error` | error 上的文字 | `#FFFDF8` | `#2B0F0A` |
| `--dsl-warning` | 到期、限时将尽、提醒 | `#8A5310` | `#E7B15E` |
| `--dsl-warning-soft` | 提醒底 | `#F5E7CE` | `#41331B` |
| `--dsl-on-warning` | warning 上的文字 | `#FFFDF8` | `#2B1C06` |
| `--dsl-success` | 正确、已完成、已攻克 | `#2F6F49` | `#86CD9F` |
| `--dsl-success-soft` | 成功提示底 | `#DEECDD` | `#1F3A2B` |
| `--dsl-on-success` | success 上的文字 | `#FFFDF8` | `#0D2617` |
| `--dsl-mastery-0` | 未掌握（红） | `#B64033` | `#EF8A77` |
| `--dsl-mastery-1` | 入门（橙） | `#B35C22` | `#E6A05A` |
| `--dsl-mastery-2` | 熟悉（黄绿） | `#647720` | `#C8CF70` |
| `--dsl-mastery-3` | 掌握（绿） | `#2F6F49` | `#82CD9B` |
| `--dsl-on-mastery` | 节点内档位数字（0–3） | `#FFFDF8` | `#17190F` |
| `--dsl-mastery-track` | 环、分布条空轨 | `#E7DFD0` | `#3C3E33` |
| `--dsl-focus` | 焦点环 | `#0B5D55` | `#A6E7DB` |
| `--dsl-scrim` | 遮罩 | `rgba(21,23,18,.46)` | `rgba(0,0,0,.64)` |

- 对比度基线（sRGB 已核算，以下按 Light/Dark 排列）：`ink` 对 `bg` 13.56 / 15.21；`muted` 对 `bg` 5.53 / 7.58；`border-strong` 对最不利底 3.04 / 3.16；`error` 对 `error-soft` 4.63 / 5.61。主文本、按钮文字与标签文字 ≥4.5:1，控件边界 ≥3:1；`subtle` 只用于禁用或装饰。
- **语义**：`accent` 是行动与选中，不按学科换色；`error` 是错题/错误/危险；`warning` 是到期、限时将尽等提醒；`success` 是正确、已完成、已攻克；`mastery-*` 只给掌握度，不与 success 混用。错题库的朱砂主题只染身份与错误信息（见 §5.4），开始/重练按钮仍用玉青。
- **掌握度口径**：直接使用服务端 `mastery` 投影的 `score`（0–100，保留 1 位小数）与 `color`。颜色映射固定为 red→「未掌握」、orange→「入门」、yellowgreen→「熟悉」、green→「掌握」，对应 `mastery-0..3`；**前端不按分数重新分档或换色**（服务端会因未攻克错题强制 red、因证据不足把 green 降为 yellowgreen）。界面显示四舍五入的整数分，并与档位文字同时出现；详细档位只展示服务端下发的档位，不在前端另算一遍。

### 2.2 材质、圆角、阴影、模糊、纸纹

| Token | Light | Dark | 用途 |
|---|---|---|---|
| `--dsl-radius-xs` | `4px` | `4px` | checkbox 内框、小色块 |
| `--dsl-radius-sm` | `8px` | `8px` | 按钮、输入框、菜单项 |
| `--dsl-radius-md` | `12px` | `12px` | 菜单、气泡、提示块 |
| `--dsl-radius-lg` | `16px` | `16px` | 卡片、面板、题纸 |
| `--dsl-radius-xl` | `24px` | `24px` | 模态、底部面板上缘、引导面板 |
| `--dsl-radius-pill` | `999px` | `999px` | tag、chip、掌握度状态 |
| `--dsl-shadow-1` | `0 1px 2px rgba(47,38,23,.06), 0 4px 12px rgba(47,38,23,.06)` | `0 1px 2px rgba(0,0,0,.30), 0 4px 12px rgba(0,0,0,.22)` | 小地图、轻浮层；普通卡片不用 |
| `--dsl-shadow-2` | `0 8px 24px rgba(47,38,23,.12), 0 2px 6px rgba(47,38,23,.08)` | `0 10px 28px rgba(0,0,0,.38)` | popover、菜单、浮层抽屉 |
| `--dsl-shadow-3` | `0 20px 56px rgba(35,28,16,.22), 0 4px 12px rgba(35,28,16,.10)` | `0 24px 64px rgba(0,0,0,.52)` | 模态 |
| `--dsl-blur-bar` | `12px` | `12px` | 仅吸顶/吸底栏的 backdrop-filter；失败时回退纯 surface |
| `--dsl-blur-overlay` | `16px` | `16px` | 仅遮罩可选；内容层永不使用 |
| `--dsl-paper-grain-opacity` | `.035` | `.04` | 纸纹叠层不透明度 |

```css
.dsl-root {
  --dsl-paper-noise: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='160'%20height='160'%3E%3Cfilter%20id='n'%3E%3CfeTurbulence%20type='fractalNoise'%20baseFrequency='.8'%20numOctaves='2'%20stitchTiles='stitch'/%3E%3CfeColorMatrix%20type='saturate'%20values='0'/%3E%3C/filter%3E%3Crect%20width='100%25'%20height='100%25'%20filter='url(%23n)'/%3E%3C/svg%3E");
  --dsl-mist: radial-gradient(58% 80% at 8% 0%, rgba(229,170,95,.22), transparent 68%), radial-gradient(46% 72% at 92% 2%, rgba(102,170,156,.20), transparent 70%), linear-gradient(180deg,#F7F1E6 0%,rgba(247,241,230,0) 100%);
}
.dsl-root[data-dsl-theme="dark"] { --dsl-mist: radial-gradient(58% 80% at 8% 0%, rgba(201,135,69,.16), transparent 68%), radial-gradient(46% 72% at 92% 2%, rgba(82,157,144,.16), transparent 70%), linear-gradient(180deg,#1B1E18 0%,rgba(27,30,24,0) 100%); }
```

- **纸纹**挂 `.dsl-root::before`：fixed、inset 0、`pointer-events:none`、z-index 0，背景图 `var(--dsl-paper-noise)` 以 160px tile 平铺，浅色 `mix-blend-mode:multiply`、深色 `soft-light`；内容层在 z-index 1 之上。只作纹理，不承载信息；不铺在题目、消息、公式所在的纸面上（由不透明 surface 自然遮住）。
- **晨雾**先铺 `--dsl-surface` 或 `--dsl-bg` 再叠 `--dsl-mist`，只用于今日的 `.dsl-primary-action--hero` 底层与 `.dsl-onboarding` 顶部（容器高度 ≤480px），文字所在处仍必须达到 4.5:1；题干/聊天/弹窗内容区禁止使用。
- **阴影**只给真正悬浮的层；静态卡片默认 `1px border`，不叠阴影。**模糊**只用于 `.dsl-topbar` / `.dsl-bottom-nav` 与遮罩，卡片、菜单、抽屉内容一律不毛玻璃。系统 `prefers-reduced-transparency: reduce` 或不支持 `backdrop-filter` 时，栏改用不透明 `--dsl-surface`。

### 2.3 高对比（`data-dsl-contrast="high"` 或系统 `prefers-contrast: more`）

系统开启高对比时 JS 强制 `data-dsl-contrast="high"`，用户只能再主动开启、不能关闭系统要求；主题仍分 light/dark。高对比下禁用 `--dsl-mist`、纸纹、阴影与模糊，层级改用 **1px `border-strong` + 2px 选中边 + 文字**，所有列出的文字/底色组合 ≥4.5:1。

| Token 组（按列出顺序） | Light HC | Dark HC |
|---|---|---|
| `bg / bg-sunken / surface / surface-2 / surface-raised` | `#FFFFFF / #EFEEE8 / #FFFFFF / #F1EFE8 / #FFFFFF` | `#000000 / #000000 / #121510 / #1C2019 / #1C2019` |
| `ink / ink-2 / muted / subtle` | `#11150F / #252B22 / #3F4438 / #5A5E51` | `#FFFFFF / #F2EEE3 / #DAD5C9 / #B9B4A8` |
| `border / border-strong` | `#8A8578 / #3F3D35` | `#918D80 / #C8C2B4` |
| `accent / accent-hover / accent-pressed / on-accent / accent-soft / accent-line` | `#0A564D / #08463F / #063A34 / #FFFFFF / #D8F0E9 / #2F9789` | `#A8F1E3 / #C0F8ED / #8FE0D2 / #06211D / #163832 / #71B5A8` |
| `error / error-hover / error-soft / on-error` | `#912B1D / #7A2216 / #FBE4DE / #FFFFFF` | `#FFB1A1 / #FFC5B8 / #3E1B17 / #2B0905` |
| `warning / warning-soft / on-warning` | `#704302 / #F8EBCF / #FFFFFF` | `#FFD18A / #3B2C12 / #2A1A04` |
| `success / success-soft / on-success` | `#1F5C38 / #DFF0E1 / #FFFFFF` | `#B3EEC3 / #163323 / #092213` |
| `mastery-0 / mastery-1 / mastery-2 / mastery-3 / on-mastery` | `#9E2F24 / #985018 / #526615 / #1F5C38 / #FFFFFF` | `#FFAC9C / #F6B57E / #D9DF8F / #A2E6B8 / #0A120C` |
| `mastery-track / focus / scrim` | `#D8D4C9 / #063A34 / rgba(0,0,0,.60)` | `#44483D / #C0F8ED / rgba(0,0,0,.72)` |

- `@media (forced-colors: active)`：改用系统色（`Canvas/CanvasText`、`ButtonFace/ButtonText`、`Highlight/HighlightText`、`LinkText`、`GrayText`），关闭背景图、渐变、纸纹、阴影与 `backdrop-filter`；所有控件边界用 1px 实线，选中态用系统高亮底 + 勾选图标/下划线 + 文字，不只靠底色。
- Canvas 图谱命中 `forced-colors` 或高对比时，用黑白图案 + 档位数字/掌握分（或直接用系统色）并默认露出「列表视图」按钮，具体见 §8。

## 3. 字体、间距、描边与层级

```css
--dsl-font-sans: system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", "Segoe UI", sans-serif;
--dsl-font-serif: "Songti SC", "STSong", "Noto Serif CJK SC", "Noto Serif SC", "Source Han Serif SC", "SimSun", serif;
--dsl-font-mono: ui-monospace, "SFMono-Regular", "Cascadia Code", "Roboto Mono", "Noto Sans Mono", monospace;
```

| 阶梯 | 类 / 字号变量 | 字族 | 桌面 字号/行高 | 手机 字号/行高 | 字重 | 用途 |
|---|---|---|---|---|---|---|
| Display | `.dsl-display` / `--dsl-fs-display` | 衬线 | 40/48 | 32/40 | 600 | 每页最多 1 处：主行动卡标题、报告得分、首次引导标题 |
| Title L | `.dsl-title-l`（`h1`） | 衬线 | 28/36 | 24/32 | 600 | 页面 h1、知识点名、大弹层标题 |
| Title M | `.dsl-title-m`（`h2`） | 无衬线 | 18/26 | 18/26 | 600 | 区块标题、面板/抽屉标题 |
| Label | `.dsl-label` | 无衬线 | 13/20 | 13/20 | 500 | 表单标签、表头、分组标题 |
| Body L | `.dsl-body-l` | 无衬线 | 17/29 | 16/28 | 400 | 题干、长文解析、空态说明 |
| Body | `.dsl-body` | 无衬线 | 15/25 | 15/25 | 400 | 正文、列表、聊天、按钮中号 |
| Caption | `.dsl-caption` | 无衬线 | 12/18 | 12/18 | 400 | meta、时间、辅助说明；不用于主要操作 |
| Mono | `.dsl-mono` | 等宽 | 13/20 | 13/20 | 400 | 代码、英文 ID、计时；数字用 `tabular-nums` |

- **中文衬线策略**：衬线只给 Display 与 Title L（≥24px）；表单、按钮、题干、表格、聊天、图谱标签一律无衬线。macOS 优先 Songti SC；Windows/Linux/Android 依次找 Noto Serif CJK、Source Han Serif、SimSun，缺失时自然回退系统黑体。**不下载网络字体**，不把衬线当作唯一层级信号；字重只用 400 / 500 / 600，不用 700+ 假粗。
- 所有数字（分数、题量、计时、统计、表头）加 `font-variant-numeric: tabular-nums`；倒计时用 `.dsl-mono` 15/24、600。中文正文 `letter-spacing:0`，不用两端对齐；行宽 ≤36em（长英文 ≤68ch），标题可 `text-wrap: balance`。中文标点用全角，数字与中文单位之间留空格（如 `12 题`）。
- **KaTeX**：`output:"htmlAndMathml"`、`throwOnError:false`，外层只用 `.dsl-math`（行内，`vertical-align:-.12em`）与 `.dsl-math--block`（块级，`display:block; overflow-x:auto; padding-block:var(--dsl-space-2);`）。不改 `.katex` 字族，不加衬线覆盖；块级公式不 clamp、不裁切，超宽时容器内横滑；错误输出原始文本 + `--dsl-error` 色。不得用图片替代公式，不把整块公式 `aria-hidden`。
- **间距**：严格 4 的倍数。`--dsl-space-1/2/3/4/5/6/8/10/12/16 = 4/8/12/16/20/24/32/40/48/64px`。卡片 padding 24（手机 16）；页头与正文间距 24（手机 16）；区块间距 24（手机 16）；表单行距 16；图标与文字 8。不要随手用 10/14/18px。
- **描边**：`--dsl-stroke-1:1px; --dsl-stroke-2:2px; --dsl-stroke-3:3px`。分隔线 1px `border`；控件边 1px `border-strong`；选中 2px `accent` + `accent-soft` 底；焦点 2px `focus` + `outline-offset:2px`；Canvas 选中环 3px `ink`；其余不超过 2px。
- **层级**（只用这些变量，禁止 9999）：`--dsl-z-sticky:100`（吸顶页头、作答上下栏）→ `--dsl-z-nav:200`（侧栏、移动底栏）→ `--dsl-z-canvas:300`（图例、小地图、缩放控件）→ `--dsl-z-scrim:400` → `--dsl-z-sheet:500`（modal / drawer / sheet）→ `--dsl-z-popover:600`（菜单、筛选浮层、tooltip）→ `--dsl-z-toast:700`。禁止嵌套模态弹层；模态内的菜单/popover 归该层，z 仍为 600。

## 4. 布局规格

**布局 token**：`--dsl-sidebar-w:240px; --dsl-rail-w:72px; --dsl-page-pad:32px; --dsl-content-max:1200px; --dsl-topbar-h:56px; --dsl-bottom-nav-h:64px; --dsl-tree-drawer-w:380px; --dsl-answer-rail-w:264px; --dsl-tutor-sessions-w:248px;`。断点：手机 `<768px`、平板 `768–1279px`、桌面 `≥1280px`；用 `@media (max-width:1279px)` 与 `@media (max-width:767px)` 向下覆盖，支持最小 320px。

| 档位 | 壳层线框（文字） | 侧栏 | 主区 / 栅格 | 底部导航 |
|---|---|---|---|---|
| 桌面 ≥1280 | `[侧栏] │ [主区：页头 → 内容]` | 240px 展开；可折叠为 72px（持久化） | padding 32；内容 max 1200 居中；12 列，gap 24 | 无 |
| 平板 768–1279 | `[72 图标轨] │ [主区：页头 → 内容]` | 固定 72px 轨，无折叠按钮；名称用悬停/聚焦 tooltip + aria-label | padding 24；8 列，gap 20；无 max | 无 |
| 手机 <768 | `[顶栏 56] / [内容滚动] / [底栏 64 + safe-area]` | 无 | padding 16；4 列，gap 16；内容 max 640 居中 | 固定五项：今日 / 导师 / 题库 / 测验 / 更多 |

```css
.dsl-root { height:100dvh; overflow:hidden; background:var(--dsl-bg); color:var(--dsl-ink); }
.dsl-shell { position:relative; z-index:1; display:grid; grid-template-columns:var(--dsl-sidebar-w) minmax(0,1fr); height:100%; }
.dsl-shell--rail { --dsl-sidebar-w: var(--dsl-rail-w); }
.dsl-main { min-width:0; overflow-y:auto; overscroll-behavior:contain; scrollbar-gutter:stable; }
.dsl-page { box-sizing:border-box; width:min(100%,calc(var(--dsl-content-max) + 2 * var(--dsl-page-pad))); margin-inline:auto; padding:var(--dsl-space-8) var(--dsl-page-pad) var(--dsl-space-12); }
.dsl-grid { display:grid; grid-template-columns:repeat(12,minmax(0,1fr)); gap:var(--dsl-space-6); }
@media (max-width:1279px) { .dsl-root { --dsl-sidebar-w:var(--dsl-rail-w); --dsl-page-pad:24px; } .dsl-grid { grid-template-columns:repeat(8,minmax(0,1fr)); gap:var(--dsl-space-5); } }
@media (max-width:767px) { .dsl-root { --dsl-page-pad:16px; --dsl-content-max:640px; } .dsl-shell { grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(0,1fr) auto; } .dsl-grid { grid-template-columns:repeat(4,minmax(0,1fr)); gap:var(--dsl-space-4); } }
```

- **侧栏**：顶部品牌 64px（`DS Learn`；折叠只留 32px 日升/书页线标）；下方学习区切换器（12px 标签「学习区」+ 当前区名 15/22 600 单行省略 + chevron，打开 `dsl-menu`；72px 轨只留区名前 2 字，菜单向右浮出）。主导航顺序：今日学习、AI 导师、题库、测验、导入中心、学习报告；底部：设置、返回 DSH、折叠按钮。项高 44、左右 12，图标 20 + 间距 12 + 文字 15/22；激活为 `accent-soft` 底 + 3px 左玉青条 + `aria-current="page"`，仅 hover 改为 `surface-2`。高度不够时只让导航段滚动，底部固定。
- **平板轨**：72px 图标轨，项居中 icon 20，标签视觉隐藏但保留可访问名；hover/focus tooltip 显示名称。底部「返回 DSH」与「设置」不省略。
- **手机**：顶栏 56px 吸顶，左为页面 `h1`（Title L 手机 24/32，单行省略）或返回按钮，右为学习区 chip（完整区名单行截断，最多约 6 个汉字）与必要的图标按钮；**此 `h1` 即该页唯一 h1，内容区不再重复渲染同名标题**，页头只保留日期/说明/主行动。底部导航 64px + safe-area，每项 48×48（图标 24 + 12px 文字），当前项 accent + `aria-current`。第 5 项「更多」打开底部 sheet：导入中心、学习报告、设置、返回 DSH；处于其中三页时「更多」高亮。安全区用 `env(safe-area-inset-bottom)`，全屏高度用 `100dvh`，不依赖 `100vh`。
- **专注模式**：作答中 `.dsl-shell--focus` 隐藏全局侧栏与移动底栏，全宽；任何模态/覆盖抽屉打开时背景设 `inert`，并锁住背景滚动。AI 导师、知识树、导入中心保留主导航。
- **内容宽度**：今日、题库、学习报告、设置 max 1200；创建向导 max 760 居中；作答专注页 max 1120（题纸 760 + gap 32 + 答题卡 264）；对话正文 max 760、会话栏 248；知识树占满剩余宽度。
- **弹层族**：统一头 56、内容独立滚动、底 64 + safe-area；主按钮只放 footer（或头部），`.dsl-scrim` 在 z 400、面板 z 500、popover z 600、toast z 700。

| 组件 | 桌面 / 平板 | 手机 | 约束 |
|---|---|---|---|
| `dsl-drawer--tree`（知识抽屉） | 桌面内联 380px；平板右覆层 360px + scrim | 76dvh 底 sheet | 内联时用 `<aside>`，覆盖态用 dialog 语义 + 焦点陷阱 |
| `dsl-drawer`（题目详情等） | 右侧覆盖：桌面 480px / 平板 440px + scrim | 92dvh 底 sheet | 只放上下文详情，不挤主列；输入只读或简单编辑 |
| `dsl-sheet` | 不用（改用 popover） | 底部，min(max-height 88dvh)，顶部圆角 24 + 36×4 把手 | 筛选、答题卡、草稿纸、更多；必须有显式关闭按钮，支持下拉关闭但不是唯一方式（阈值 96px） |
| `dsl-modal` | 居中 S 420 / M 560 / L 880px，max-height 88dvh，圆角 24px | 底部全宽 sheet，max-height 90dvh，顶部圆角 24 | 只做确认、阻断与预览；不放长表单或连续步骤；可点遮罩关闭（确认框等同取消） |
| `dsl-popover` / `dsl-menu` | 锚点浮层，宽 ≤340px，自动翻转不溢出 | 改底部 sheet | 筛选、下拉、行尾菜单；不嵌套打开 |
| `dsl-toast` | 底部居中，宽 ≤420px，距底 24px | 底部居中，底栏上方 8px + safe-area | 不承载唯一结果；5s 自动收起，带撤销 8s，hover/focus 暂停计时 |

- 所有 modal / drawer（覆盖态）/ sheet：`role="dialog"`、`aria-modal="true"`、`aria-labelledby` 指向标题；打开时焦点到标题（`tabindex="-1"`）或安全动作，背景 `inert`，Tab 循环，Esc / 关闭按钮关闭，关闭后焦点回触发元素；关闭按钮 44×44。确认框初始焦点放安全选项（取消 / 继续作答）。同一时间只允许一个模态级弹层；模态内的菜单/popover 可以存在，但需要再确认时先关闭当前层再开确认模态。
- 页面切换把焦点移到该页 `h1`；滚动位置只在返回列表时恢复（搜索、筛选、批次、展开行保留），切学习区不恢复旧区状态。

## 5. 页面信息架构与关键状态

**通用（所有页面）**：`h1` 每页一次（桌面/平板在内容页头，手机在壳层顶栏），`main` 滚动，标题/说明/唯一主行动组成 `.dsl-page-head`。首载用与最终结构同尺寸的 `.dsl-skeleton`，不整页转圈；失败用就地 `.dsl-banner` +「重试」，保留页头和非依赖区；后台刷新保留旧内容；空态用 `.dsl-empty`；部分可用标 `.dsl-tag--warning`「批改中」等，不把局部失败变成整页错误。以下未单列的加载/错误态均按此处理。

### 5.1 今日学习 `/today`

- 页头：h1「今日学习」+ 日期（例：12月26日 周六）；页头不放主按钮，主行动在主行动卡里。桌面 12 列：主行动卡通栏 → 到期复习 8 列 + 薄弱点 4 列 → 最近学习通栏；平板/手机按「主行动卡 → 到期复习 → 薄弱点 → 最近学习」单列堆叠。
- **主行动卡（`.dsl-primary-action.dsl-primary-action--hero`）是全页唯一主按钮**，按顺序只取第一条命中：① 有未完成的测验 →「继续作答」；② 到期复习 → 标题「到期复习」，说明「12 题 · 约 15 分钟」，CTA「开始复习 · 12 题」，直接进入复习作答（复用 §5.5.2 的共享作答壳层，不走测验向导；题源 `review.today/due`）；③ 有 `mastery.color` 为 red / orange 的已确认知识点 →「开始巩固 · 5 题」，直接进入 5 题练习；④ 有题目但无作答记录 →「自测 10 题」，直接进入 10 题练习；⑤ 无内容 → 引导空态（5.9）。预计时长由组卷服务给出，没有就不显示；不要同时摆两个同权重 CTA。
- **到期复习面板**：最多显示 4 行，超出「查看全部」在面板内展开；行 = 章节/知识点名 + `N 题 · 今天到期` /「逾期 1 天」+ warning 标签。只做信息摘要，不放大按钮；空时面板内显示「今天没有到期复习」。数量与主卡一致，由同一查询派生。
- **薄弱点面板**：最多 3 个，按掌握分升序、近 30 天错误次数降序；行 = 32px 掌握环 + 知识点名 +「入门 52 · 错 3 次」+ 文字链接「巩固」（直接进入 5 题练习，预置该知识点）。底部链接「查看知识树」。
- **最近学习**：最多 5 条，按最近活动倒序；行 = 类型（练习/测验/导入/导师）+ 标题 + 相对时间 + 结果或进度；未完成给文字链接「继续」，已完成给「查看」；行间 hairline，不做小卡片。
- **状态**：新学习区用 5.9 的引导空态替换以上内容；导入后出现待确认节点时，页头下加 `.dsl-banner`「有 3 个知识点待确认」+「去确认」；全空不显示空面板，部分为空只隐藏空区；错误/加载沿用通用规则。

### 5.2 AI 导师 · 对话 `/tutor?view=chat`

- **工作区顶栏**：桌面/平板 56px 吸顶：`h1 AI 导师` → `dsl-segmented`「对话｜知识树」→ 当前会话名（单行省略，仅对话视图）→ 右侧「返回 DSH」`dsl-icon-btn`（tooltip + `aria-label="返回 DSH"`）。手机：壳层顶栏 56 显示「AI 导师」+ 学习区 chip；下面 48px 工具行＝「会话」图标按钮 + 分段切换 +「…」菜单（含「返回 DSH」）。切换视图保留各自输入草稿、滚动位置与选中节点；「返回 DSH」不能只靠浏览器后退。
- **会话列表**（`.dsl-session-list`）：桌面 248px 固定列，顶部搜索 + 次按钮「新对话」，分为「今天 / 近 7 天 / 更早」；行 = 标题单行省略 + 相对时间；标题是触发会话的 `button`，行尾「…」是并列的菜单 `button`（行容器不设 click/role），激活行 `accent-soft` + 3px 左线 + `aria-current`；「…」桌面上 hover/键盘聚焦出现，触屏常驻；菜单为「重命名」「删除」。删除先确认；删除当前会话后回最近会话，没有则回空态。平板/手机收进左抽屉（320px / `min(88vw,340px)`），由「会话」打开；抽屉底部保留「新对话」。
- **对话区**：最大 760px 居中；用户消息靠右，`surface-2` 气泡、最大宽 78%；AI 回答不套气泡，直接落在纸面上，正文 ≤36em，Markdown / KaTeX / 代码块 / 列表照常渲染。每条 AI 消息下方的操作条（桌面 hover/focus 出现，触屏常驻）只放「复制」「重试」（最后一条）；不显示拟人头像、不伪造进度文案。流式输出末尾显示 1.5px 光标 +「停止生成」；屏幕阅读器用节流后的 `aria-live="polite"` 播报完整句或完成态。用户贴近底部时才自动滚动。
- **输入区**（`.dsl-composer`）：贴对话列底，位于移动底栏上方；textarea 自动增高至 6 行（约 160px）后内部滚动；键盘 Enter 发送、Shift+Enter 换行（输入法组合期间不发送），触屏 Enter 换行、只点「发送」按钮发送且保持可见。生成中变「停止生成」，空输入或上传中禁用。发送失败保留原文与焦点，行内「发送失败，请重试」；请求中断显示「回答中断」+「重试」，不丢已发出的文字和草稿。
- **状态**：会话列表与消息加载用 skeleton；首会话空态标题「从一个问题开始」、说明「问错题、概念或解题方法。」、三个建议 chip「讲讲这道错题」「帮我梳理这一章」「出 3 道同类题」（点击只填入输入框，不自动发送）；空会话不显示假的 AI 消息。所有错误就地重试并保留草稿。

### 5.3 知识树 `/tutor?view=tree`

- **导航与线框**：共用 5.2 的顶栏（h1 + 分段「对话｜知识树」），右侧在树视图换为搜索输入、「筛选」、「适应画布」、「返回 DSH」。「知识树」是 AI 导师的子视图，不另占一级导航。桌面：`[顶栏 56] → [画布 minmax(0,1fr) | 知识抽屉 380（选中时）]`；平板：抽屉为右覆层 360 + scrim；手机：顶栏下多一行 48px 工具行（分段 + 搜索图标 + 筛选按钮 +「…」），画布占满，节点抽屉为 76dvh 底 sheet，`…` 里放图例、小地图、适应画布、返回 DSH。
- **画布**（`.dsl-tree-canvas`）：Canvas 2D 占满剩余高度，不整页滚动；底色 `--dsl-surface` + 24px 点阵（随缩放/平移的内容坐标，低对比）。DPR 上限 2；ResizeObserver 只重绘、不重算布局；初始 fit 全部节点留白 48px，缩放范围 0.4–2.2；节点坐标由布局服务提供，选择、筛选、主题切换都不移动节点；不跑持续力导向动画。指针命中半径 ≥24px，密集时取最近节点中心；触屏按 44px 命中。
- **节点编码**：主图只放未归档的 `concept` / `skill` 主节点（`status=confirmed`；主节点 `pending` 也入画但用虚线）；`mistake` / `technique` / `formula` / `pitfall` / `example` / `link` 等附类子节点只在抽屉分组里渲染，不占主图。主节点为圆形，直径 28 / 34 / 40px 对应关联题量 1–5 / 6–20 / >20；圆心数字是**档位索引**：`mastery.color` red→0、orange→1、yellowgreen→2、green→3，填充用对应 `mastery-N`，数字用 `on-mastery`；颜色与档位只读服务端，不在前端按分数重算。**待检验**（已确认但 `evidenceCount=0`）：仍按服务端先验 mastery 填色（通常 50 / orange），圆外右上角加 6px 空心小点，抽屉头标「待检验 · 0 条依据」；**待确认**（`status=pending`）：surface 底 + 2px 虚线 `muted` 边 + 中心「?」+ 状态标签，不显示也不计入 mastery。**选中**：2px surface 间隔 + 3px `ink` 外环；**键盘焦点**：`focus` 色 2px 环；hover 只加 1px `border-strong` 外圈。标签在圆下方 13/18，最多两行、每行约 8 个汉字（128px）省略；完整名在桌面 tooltip、抽屉和列表视图；缩放 <0.7 隐藏普通标签，仅保留选中/悬停节点的标签与圆心数字。章节用浅 `surface-2` 圆角分区块 + 左上 14/20 600 章节名（按布局服务的章节/父节点分组），不画学科大圆。
- **边编码**（对应 `knowledge_edges.relation`，方向一律 from → to）：`prerequisite 先修` = 1.5px `ink-2`（60% 不透明度）实线 + 实心箭头；`contains 包含` = 1.25px `border-strong` 实线 + 空心箭头；`applies 适用` = 1.25px `muted` 点划线 6/3/2/3 + 空心箭头；`related 关联` = 1.25px `muted` 虚线 4/4、无箭头；`contrast 易混` = 2px `warning` 点线 1/4、无箭头、中点小菱形。边标签只在悬停/选中或缩放 ≥1.1 时生成纸色 pill；未选中边整体弱化。父子归属不画边，由章节分组表达；`contains` 是跨树语义边，不改变 `parent_id` 分组。图例与绘制共用同一份 relation 映射表，未识别的 relation 忽略而不是硬画。
- **图例 / 小地图 / 缩放 / 筛选**：桌面图例左下常驻（196px，四档掌握色 + 待检验/待确认标记 + 五种关系线，带文字）；平板折叠成「图例」按钮；手机放`…`底 sheet。小地图桌面右下 168×112（节点概览 + 视口矩形，点击/拖动平移，仅作指针辅助），平板 140×96，手机默认隐藏、从「…」打开为 120×80 浮层；都可收起。缩放控件 `+` / `−` / `适应` 在右上竖排，40px（触屏 44px）。筛选在桌面/平板为顶栏 popover、手机为底 sheet：掌握度多选（未掌握/入门/熟悉/掌握）、开关「只看待检验」「只看待确认」「只看有错题的」；底部「重置」+「查看 N 个」。筛选只把不匹配节点降到 25% 不透明度（相关边 10%），不重排；图例旁写「显示 8 / 24」；无结果用画布中央 `.dsl-empty--inline`「没有符合条件的内容」+「清除筛选」。搜索按知识点名，250ms 防抖，匹配节点高亮，Enter 聚焦第一个，清除按钮 44px。
- **画布操作**：拖空白 = 平移（pointer capture）；滚轮以指针为中心缩放（画布内阻止页面滚动）；触屏单指拖平移、双指捏合缩放；双击/双点放大一档；不启用惯性。点节点 = 选中并开抽屉；桌面内联抽屉挤窄画布时，只做最小平移保证选中节点可见，不自动 fit 全图。点空白或 Esc 清空选择并关抽屉；点另一节点只更新抽屉内容并把抽屉滚动重置到顶部。平板/手机覆盖态点 scrim 关闭。
- **键盘与读屏**：canvas 设 `tabindex="0"`、`role="group"`、`aria-roledescription="知识树画布"`、`aria-label` 报「知识树，共 24 个知识点，当前选中……」；方向键按空间方向移动选中节点，Enter/Space 开抽屉，Esc 清空/关闭，`+`/`-` 缩放，`0` 适应画布，`aria-live="polite"` 播报节点名 + 掌握分 + 档位文字。画布在 Tab 顺序中只占一个停靠点，其后紧接「列表视图」按钮；`.dsl-tree-list` 按章节分组用真实按钮列出全部知识点（名称、掌握分/档位、状态），是完整可达路径，必须实现。
- **知识抽屉**：头 = 面包屑（学科 / 章节）+ 知识点名 Title L + 56px 掌握环（整数分 + 档位文字，可再加「依据 N 条」）+ 状态标签 + 关闭；body 独立滚动；footer sticky。**待确认节点**不显示六组，写「这个知识点由导入内容识别，确认后纳入复习。」，主按钮「确认加入」；确认后进入待检验态（服务端先验 50 / orange、0 条证据，头标「待检验」），第一次练习产生证据后才更新档位。**已确认节点**按固定顺序显示非空分组：**错题 → 技巧 → 公式 → 易错点 → 典型例题 → 关联考点**。分组数据映射：错题 = 该节点错题记录（未攻克优先）+ `mistake` 子节点；技巧 = `technique`；公式 = `formula`；易错点 = `pitfall`；典型例题 = `example`；关联考点 = `link` 子节点 + 相关边。组头 18/26 600 + 数量 + 折叠按钮（默认展开，`aria-expanded`），每组默认最多 3 条 +「展开全部（N）」，行间 hairline，不套小卡。
  - 错题：题干 2 行省略 + 错因 tag +「重做」文字链接；技巧：不超过 2 行要点；公式：KaTeX 块级（可横滑）；易错点：warning 标记 + 一句话；典型例题：题干 + 默认折叠的「查看解析」；关联考点：带关系类型（先修/包含/适用/关联/易混）的 chip，点击切换选中节点并把画布平移过去，不重开抽屉。
  - 六组全空显示 inline 空态「还没有学习记录」，主按钮仍可用（无题则禁用并写「暂无练习题」）。footer 左为文字链接「问 AI 导师」（切回对话，把当前知识点作为上下文填入输入框，不自动发送），右为主按钮「开始专项练习」（直接进入该知识点的练习流，不走测验向导）。覆盖态抽屉打开时焦点进入标题，关闭后回原节点或列表行。
- **状态**：空学习区在画布区显示 `.dsl-empty`（导入资料）；首载 skeleton +「正在加载知识树…」；失败时画布区显示「知识树加载失败」+「重试」+「列表视图」，导航仍可用；导入后新节点以待确认虚线进入且不自动选中；筛选/搜索无结果不含糊地隐藏所有节点，必须给空态或计数。

### 5.4 题库 `/bank?tab=basic|mistakes`

- 页头：h1「题库」；下方 `dsl-tabs`「基础题库 128」「错题库 24」，`aria-controls` 指向列表，左右方向键切换。基础页签主按钮「开始练习」（无勾选时 disabled +「先勾选题目」；有勾选时改由选择条承载并隐藏页头按钮）；错题页签对应「重练错题」。页签切换清空搜索、筛选、勾选、已加载页并回到页签顶部。
- **工具条**：搜索（placeholder「搜索题干或知识点」，有字时显示清除）；「筛选」按钮带已选数量角标；激活筛选以单行横向滚动的 chip 展示、可点 × 移除；排序（最近添加 / 错误最多 / 最近做错）放筛选面板内。筛选在桌面/平板是锚定 popover、手机是底 sheet：学科/章节、题型（单选/多选/判断/填空/数值/简答/解答/计算）、难度、掌握度（四档）；错题库另有错因（来自本区 `error_tags` 的 label）、攻克状态（待攻克/已攻克）、最近做错时间。底部「重置」+「查看 N 题」；筛选与搜索防抖 250ms，只重绘列表，不闪整页。
- **列表**：桌面用表格式列表，不用卡片：checkbox、题干、题型、知识点、掌握度、上次作答/错误次数、chevron；行高 ≥56，题干最多 2 行省略，hover/focus 整行 `surface-2` + 左 3px 玉青条；视觉上整行可点开详情抽屉，但 DOM 上行容器不是 button：checkbox 与题干 `button` 并列（文案覆盖其余信息列），checkbox 单独 44×44 命中。错题库列改为 checkbox、题干、错因、错误次数、最近做错、chevron；错因用 `dsl-tag--error`，已攻克用 `dsl-tag--success`。手机隐藏表头与多列，行 = checkbox + 两行题干 + meta「题型 · 知识点 · 错 3 次」。每批 20 条，底部「加载更多」+ 计数「已显示 20 / 128」；表头「选择本页」checkbox 支持 indeterminate；勾选跨批次保留，选择条写「已选 3 题」+「清空」+ 主按钮「开始练习 · 3 题」/「重练错题 · 3 题」。**选择条主按钮直接进入练习流**（按选中的 questionId，练习/重练上下文提交，不经测验创建向导）。
- **题目详情抽屉**（`.dsl-question-drawer.dsl-drawer`）：桌面 480 / 平板 440 右覆盖、手机 92dvh 底 sheet；头「题目详情」+ 关闭。meta 行（学科/章节/题型/难度/来源）→ 完整题干与选项（KaTeX 不截断）。基础题库默认折叠「答案与解析」，点按钮展开（避免剧透）；错题库默认展开，答案区同时标「正确答案」（success + 对勾）与「上次作答」（error + 叉号 + 文字）。
  - **错因**：标签与说明来自当前学习区 `error_tags` 的 label（不在前端写死五项；标签管理不在本题详情内）；已标注时显示标签 + 来源（AI 建议 / 手动 / 规则）+「修改」；未标注显示「还没有错因」+「让导师分析」；分析中 inline loading，失败显示「分析失败」+「重试」。修改时从本区标签选择，保存到该 Attempt 的 `attempt_error_tags`，成功后就地刷新，不重载整页。
  - **已攻克**：由服务端 `v_wrong_book.cleared` 派生，不提供手动切换攻克状态的按钮；提示「8 小时后重做答对，或答对变式题，自动记为已攻克」。未攻克错题存在时，相关知识点由服务端强制 red，前端不把红色改成其他档。底部 sticky 只保留右主按钮「练同类题」（基础，直接进入同类题练习流）/「重练这道题」（错题，直接进入 redo 作答）；不提供手动「加入错题库」（错题库只由 accepted 错答派生）。
- **错题红主题**：`.dsl-bank--mistakes` 用朱砂表示身份与错误信息——页头上方 4px 朱砂线、激活页签 2px 朱砂底边 + `error-soft` 底、错因/错误答案/「待攻克 24」用 `error`；页面底色仍是纸白，主按钮、焦点环、勾选框、选择条仍用玉青。基础题库不设主题色，保持墨 + 玉青。红主题不是危险模式。
- **状态**：首载 skeleton 行；加载失败用 `.dsl-banner`「题目加载失败」+「重试」；空态见 §7；错因修改等请求失败时保留抽屉内容与焦点，就地报错可重试；关闭抽屉焦点回原行 checkbox 或行本身。

### 5.5 测验 `/quiz`

- **入口**：h1「测验」。有未完成作答时，顶部主行动卡是唯一主行动（CTA「继续作答」+ 剩余时间/已答数），「创建测验」降为次按钮；否则「创建测验」为唯一主按钮，列表非空时才放页头。下方「最近测验」列表（标题、日期、得分或「批改中」、模式），点开报告；空态见 §7，空态时由空态提供唯一「创建测验」。
- **创建 `/quiz/new`**：四步固定顺序：① 科目与范围 → ② 题量与限时 → ③ 基础/智能 → ④ 确认。桌面居中单列 max 760，顶部 stepper（数字 + 名称，当前 accent，已完成带对勾，不可跳步）；手机只显「2/4 · 题量与限时」+ 细进度条。一次只显示一步，切换时焦点移到该步 `h2`，并用 `aria-live` 播报「第 2 步，共 4 步」。
  - ①：学科单选必填（选项取当前区可选学科）；章节/知识点可选多选（不选 = 不限，只列 confirmed 节点）。②：题量 5 / 10 / 15 / 20 / 30 或自定义 1–50 整数步进器（上限读配置），超过可用题数禁用下一步并说明「该范围只有 6 题」；「限时」开关默认关，开启后 10 / 20 / 30 / 45 分钟或自定义 1–180。③：两个 `.dsl-radio-card`：「基础」只用基础题库的 active 且 `auto_gradable` 题，不含 AI 变式与简答/论述/计算等主观题（错题优先配额由服务端处理）；「智能」支持全题型，可加入少量 AI 变式题（生成失败回退基础题库）；每卡说明不超过两句，不加“推荐”角标，选中用 2px accent 边 + 单选点 + 文字。④：确认摘要（范围/题量/限时/模式，每行有「修改」回对应步）+「答错会自动收进错题库。」；主按钮「开始测验」，次按钮「上一步」。提交中「正在组卷…」；失败 `.dsl-banner`「组卷失败，请重试」，不清空选择。
  - 入口边界：本向导只服务「测验 → 创建测验」；今日复习/巩固、题库勾选练习、知识抽屉专项练习和报告下一步都直接进入 §5.5.2 的共享作答壳层（`practice/review/redo`），不套本向导、不生成 quiz 记录。关闭（X）回 `/quiz`；没有可选题或组卷为空时，不静默降级，停在本步并说明。
- **作答（专注模式）**：确认后调用 `quiz.start` 进入作答并计时（`timeLimitSec=null` 则不限时）。`.dsl-shell--focus` 隐藏全局侧栏与移动底栏；顶栏 64/56px 吸顶：退出（icon-btn，tooltip「退出」）、测验标题、「第 3 / 12 题」+ 进度条、计时。桌面正文 max 1120 居中：题纸 760 + gap 32 + 答题卡 264；平板把答题卡收进右抽屉（顶栏按钮「答题卡」触发）；手机单列满宽，底部固定操作栏「答题卡｜上一题｜下一题或交卷」并加 safe-area。**线框**：`[顶栏：退出｜进度｜计时] / [题纸：题干→作答→信心→草稿纸/图片] + [答题卡：格子、已答/未答、提前交卷]`。
  - **进度/计时**：顶栏进度是题号进度（第 3 / 12 题），不是已答数；答题卡写「已答 3 · 未答 9」，格子状态：已答 = `accent-soft` + ✓，当前 = 2px 墨/玉青外框，未答 = surface + 1px 边；格子 36×36（触屏 44×44）可跳题。限时显示倒计时「剩余 14:32」，剩余按服务端 `remainingMs` / `deadlineAt` 推进，到期判断以服务端为准；不限时显示正计时「已用 06:12」，用 tabular/mono，不闪烁；剩 2 分钟变 `warning` + 时钟图标，到 0 立即禁用所有作答控件，显示「时间到，正在交卷…」，由服务端自动交卷，前端只重取报告、不再提交答案。读屏只在剩 5 分钟、1 分钟、交卷阈值播报，不逐秒播报；计时器本身 `aria-live="off"`。
  - **题纸**：meta（题号/题型/知识点）→ 题干（Body L，KaTeX 完整）→ 按 `question.type` 渲染作答控件：single 单选整行 radio（行高 ≥52）；multiple checkbox +「选出所有正确项」；true_false「正确 / 错误」radio；fill 按 blank 顺序的多输入框；numeric 数字输入 + unit 后缀；short / essay / calculation 为 3–10 行自适应 textarea（可配图片上传）→「作答信心（可选）」三个最多选一的 toggle「没把握 / 不确定 / 有把握」，再点已选项取消，不影响答案；不预选。**写入映射**：没把握=1、不确定=3、有把握=5，未选=null（符合 1–5 标度，不写 2/4）。答题卡不显示草稿状态。切换题目自动保存，已保存状态低调显示在题干下方，不用 toast。
  - **草稿纸** `.dsl-scratchpad`：题纸工具条入口；桌面右 360 抽屉，手机 72dvh 底 sheet；`手写 / 文字` 两个 tab。手写 canvas 用 24px 点阵纸，笔 1.5px `ink`、橡皮、撤销栈、清空（有内容先确认）；文字为普通 textarea。只在本次作答内存中按题保留（切题回来仍在），不提交、不计分、不是作答必经步骤；草稿纸打开时焦点入内、Esc 关闭回题纸。
  - **图片上传** `.dsl-answer-upload`：解答题输入框下；最多 4 张、单张 ≤10 MB、接受 `image/*`（上限从配置读，此处为默认）。桌面「上传图片」+ 拖入整块；手机「拍照」（带 `capture="environment"`）与「选图」两个入口。先本地预览，缩略图 72px 可删除；上传中显示进度，失败项就地「重试 / 移除」；图片不替换文字答案。有上传中或失败时阻止交卷并就地提示「等待图片上传完成」/「有图片上传失败」。
  - **导航与提交**：底部主按钮在 1..N−1 为「下一题」，第 N 题为「交卷」；「上一题」首题 disabled；「提前交卷」是答题卡/底栏的次按钮，打开确认 modal：有未答时标题「还有 X 题未答」，全答时「确认交卷？」；统一说明「交卷后不能修改。」+ 次按钮「继续作答」+ 主按钮「交卷」。初始焦点在「继续作答」。提交中「正在交卷…」锁控件；失败保留全部答案并就地报错「交卷失败，请重试」。时间到先禁用控件与输入，显示「时间到，正在交卷…」；由服务端自动交卷，前端只重取报告，不能用客户端答案重试覆盖。
  - **退出/返回**：X 或 Android 返回键弹确认「先离开一下？」；限时补「计时不会暂停。」，不限时补「已答内容会保留。」；主按钮「继续作答」，次按钮「退出」。退出后 quiz 保持 active、可由入口继续；限时再次进入按服务端截止时间恢复倒计时，不重置。未保存切换题目/退出前不丢答案；不需要二次确认自动保存。
  - **共享作答壳层（practice / review / redo）**：今日「开始复习/开始巩固/自测」、题库勾选及「练同类题/重练这道题」、知识抽屉「开始专项练习」、报告「开始重练/开始巩固/继续练习」都直接进入本节的题纸、进度、信心、草稿纸、图片上传与专注布局，**不经过创建向导、不显示「交卷」**；练习默认不限时，计时位可显示已用时间或隐藏。数据源按上下文：到期复习 = `review.today/due` 队列 + `review` Attempt，练习 = 所选/推荐题目 + `practice` Attempt，错题 = `redo` Attempt；最后一题按钮写「完成」，提交后进「练习小结」：复用 §5.5.3 的摘要（去掉“得分/限时”）、知识点表现、逐题回顾和唯一「下一步」结构，标题按来源写「复习小结 / 练习小结」。没有 QuizReport 的复习/练习不伪造“报告”和分数，也不生成 quiz 记录。
- **报告 `/quiz/report/:quizId`**：顶部返回「测验」、标题、完成时间。桌面 12 列：摘要 8 + 下一步主行动卡 4；下一行知识点表现通栏；再下一行逐题回顾通栏。手机顺序：摘要 → 下一步 → 知识点 → 逐题。全页只有下一步卡一个实心主按钮，页头不放其它主按钮。
  - 摘要：分数取 `scorePct`（Display，如「80」+ 小字「/ 100」）、「答对 8 / 10」（`correctCount / itemCount`）、「用时 18:42」。批改中（主观题，`provisionalCount > 0`）分数标「暂定」+ `warning`「批改中」，下一步卡暂不启用并写「批改完成后给出下一步」。
  - 知识点表现：按本次涉及知识点分组；行 = 知识点名 +「答对 2 / 3」+ 当前掌握度（环 + 整数分 + 档位文字 + 证据数，只读服务端 `mastery`）+ 正确率条；按错误多、掌握分低排序；最多先显示 6 行，超出「展开全部」；点行去知识树聚焦该点。报告里的掌握度用 `QuizReport.mastery`（或重取最新 `mastery`），不在前端推导“前后变化”。
  - **下一步**（`.dsl-primary-action`，唯一 CTA）：① 有错题/未答 → 标题「下一步：重练 3 道错题」，说明「针对 2 个未掌握知识点。」，CTA「开始重练」；② 无错题但存在 `color` 为 red / orange 的相关知识点 → 标题「巩固 最弱知识点」，CTA「开始巩固 · 5 题」；③ 否则 → 标题「再练一组」，CTA「继续练习」；没有可用题则「暂无合适练习」+「返回测验」。点击直接进入共享作答壳层（重练 / 巩固 / 继续练习），完成后显示练习小结；不新建测验。
  - 逐题回顾：顶部 `dsl-segmented`「全部 / 只看错题」筛选；每行是整行 `button`（`aria-expanded`）：题号、状态图标 + 文字（正确 / 错误 / 未答 / 部分正确 / 批改中）、题干单行省略、知识点；展开后显示你的答案、正确答案、解析（KaTeX）、错因与「已收进错题库」标签（不重复放入口）；未答写「未作答」。题干摘要、知识点与错因取自题目快照/作答投影，不重算判分；接口暂缺时按空字段省略，不编造。可同时展开多行，行内不嵌套卡片。
  - 状态：报告不可用/已删除用 `.dsl-empty` +「返回测验」；加载失败 `.dsl-banner` +「重试」；批改完成时只更新受影响区域，不整页刷新或跳动。

### 5.6 导入中心 `/import`

- 页头 h1「导入中心」+ 说明「资料只进入当前学习区。」；页头不放按钮，拖放区是主入口。**拖放区** `.dsl-import-dropzone`：桌面高 208、1.5px 虚线 `border-strong`、圆角 16、`surface` 底；拖入时整块切 `accent-soft` + 2px `accent` 实线并写「松手导入」（不能只靠变色）。内容：标题「把资料拖到这里」+ 支持格式与上限（读配置，默认「PDF、图片、Word、Markdown，单文件 ≤50 MB」）+ 主按钮「选择文件」。整块可点击/拖入打开同一文件选择器，但只有内部的「选择文件」按钮进入 Tab 顺序并响应 Enter/Space；容器不设 `role="button"`，避免嵌套交互。手机无拖放，隐藏拖放句，主按钮改「选择文件或拍照」。另设次级文字按钮「导入链接」（`sourceKind=link`，后端开放时显示），打开单字段弹层，复用同一队列/预览/撤销。
- **队列** `.dsl-import-queue` 放在拖放区下：每行 = 文件图标或缩略图 + 文件名（单行省略，title 全名）+ 大小 + 状态 + 进度条 + 动作。状态：等待 / 上传中 NN% / 识别中（parsing）/ 待确认（preview）/ 已完成（applied）/ 失败（failed）/ 已撤销（undone），必须图标 + 文字；最多 3 个并行，其余等待。行内动作：等待或上传中「取消」；失败「重试」「移除」；待确认或已完成「预览」；已完成批次「撤销导入」。解析成功后不自动入库，先变「待确认」；失败行内写一句原因 +「重试」，不弹模态。队列空时写「还没有文件在导入」+「拖入资料后，进度会显示在这里。」；手机把动作换到第二行。
- **预览** `.dsl-import-preview`：L 模态 880px（平板 90vw；手机全宽 92dvh sheet）。标题「核对识别结果」；顶部/左侧「识别结果」按「题目」「知识点」分组，每条 checkbox 默认勾选（只可勾选/取消，不在此编辑原文），显示题干片段、题型、识别到的知识点标签；低置信度项带 `warning`「待检查」标签但不自动取消；命中已有题/节点的 `merge` 项标「已存在」并说明只补充来源，不重复创建；`error/skip` 项不可勾选并显示原因。右侧是原文预览（PDF/图片可缩放翻页）；手机用「识别结果 / 原文」分段切换。底部次按钮「稍后确认」（保留队列与勾选）、主按钮「确认导入 N 题」；N=0 时禁用并写「至少选择 1 项」。
- **完成与撤销**：确认后预览关闭，行变「已完成」+ 导入结果条「已导入 12 题」+「新增 3 个知识点」+ 链接「查看知识树」+「撤销导入」。每个 `status=applied` 批次都保留「撤销导入」；最新一次同时弹出 toast「已导入 12 题」带「撤销」8 秒（hover/focus 暂停）。点撤销先确认：「撤销这次导入？」+「将移除本次新增的题目和知识点。」+ 次按钮「保留」+ 危险按钮「撤销导入」。若服务端 `undo` 返回冲突（新建实体已修改、已有 Attempt / QuizItem / 证据 / 子节点或边 / 被引用等），整批不撤销，禁用确认并就地列出冲突摘要（如「已有学习记录，不能撤销」）。确认后该行变「已撤销」、可「重新导入」，题库/知识树/报告失效重取；撤销失败 toast「撤销失败，请重试」。
- **状态**：队列恢复中 skeleton 行；单文件失败不影响其它行；导入后待确认节点在知识树显示虚线，今日显示确认 banner；全部操作保留键盘焦点（如关闭预览回原「预览」按钮，撤销确认后回队列标题），队列状态变化用 `aria-live="polite"` 汇总播报，不逐百分比播报。

### 5.7 设置 `/settings`

- 页头 h1「设置」+「只影响 DS Learn，不改动 DSH 外观。」；**无主按钮**，选项即改即存。分组纵排，不做卡片墙：外观、学习区、关于。
- **外观**：主题三选一「跟随系统 / 浅色 / 深色」；「高对比度」开关（系统 `prefers-contrast: more` 时强制开启并禁用，写「已跟随系统」）；「减少动效」开关（系统 `prefers-reduced-motion` 时强制开启并禁用，写「已跟随系统」）。改动写 `.dsl-root` 的 `data-dsl-theme` / `data-dsl-contrast` / `data-dsl-motion`，立即作用、不刷新页面；保存中 `aria-busy`，失败回滚控件并就地「保存失败，请重试」。
- **学习区**：显示当前区名 +「题库、知识树、测验和报告按学习区独立保存。」+ 次按钮「切换学习区」（与侧栏切换同一行为）；不在此提供删除/清空数据。**关于**：`DS Learn 1.0 · DSH 0.3.0-rc.5`、设计主题「晨光书房 × 学习仪表」。
- 行高 ≥56，标签文字用 `<label for>` 关联 `button[role="switch"]`（或原生 checkbox 样式化），点击标签只切换一次；不为整行再挂点击，避免双重触发。主题/开关改动的预览立即应用，失败时回滚可见状态。移动端开关在右、说明在标签下；行间 hairline 而非卡片。

### 5.8 学习报告 `/reports`

- 页头 h1「学习报告」+ 时间范围分段「近 7 天 / 近 30 天 / 全部」+ 副标题「仅统计当前学习区」；**无页头主按钮**。空数据用整页 `.dsl-empty`；仅当前范围为空时用面板内 `.dsl-empty--inline` +「查看全部」。桌面：摘要条通栏（4 个统计卡各 3 列）→ 作答趋势 8 列 + 下一步主行动卡 4 列 → 掌握度分布 4 列 + 薄弱知识点 8 列；平板/手机全部单列，DOM 顺序为摘要 → 下一步 → 趋势 → 掌握度 → 薄弱，手机摘要 2×2。
- **摘要条 `.dsl-stat-card`**：固定四项「学习时长 / 完成作答 / 正确率 / 掌握知识点」，取 `LearningReport.totals.durationMs / attempts / accuracyPct` 与 `masteryDist.green`。只有存在上期同长度数据时才显示 delta（箭头 + 文字「较上期 +8%」，不只颜色），否则显示「—」；「全部」不显示 delta。口径：正确率 = 答对 / 已计分作答（未作答没有 Attempt，不计入）；学习时长按 `totals.durationMs`（作答时长汇总，不含后台停留）；掌握知识点 = green 档；页面底或 info tooltip 写明口径，不显示无分母的百分比。
- **作答趋势**（8 列，`.dsl-chart`）：SVG 堆叠柱，用 `byDay` 按天聚合（「全部」按月），`success` = `correct`、`error` = `attempts − correct`；y 轴刻度、x 轴稀疏标签、悬停/聚焦 tooltip「日期 · 答对 / 答错」，无入场动画。图表本身 `aria-hidden`，旁边一句摘要（「近 7 天答对 32 题，答错 9 题」）+「查看数据表」按钮，展开真实 `<table>`（日期 / 答对 / 答错 / 正确率）；不只为鼠标提供数据。
- **掌握度分布**（4 列）：四行按 `masteryDist` 的 red / orange / yellowgreen / green 写「未掌握 / 入门 / 熟悉 / 掌握」+ 色点 + 档位数字 + 知识点数 + 占比条；下方单列「待确认 M 个（不计入四档）」；待检验已按服务端先验计入 orange，报告摘要不另造颜色。每行是按钮，点进知识树并预置该掌握度筛选；条与文字并存，不靠颜色区分。
- **薄弱知识点**（8 列）：按掌握分升序、错误次数降序取前 5；行 = 32px 掌握环 + 知识点名 +「入门 52 分 · 错 3 次」+ 文字链接「去巩固」；底部「查看知识树」。同面板下方用 `errorTags` 前三列「错因 Top 3」（标签 + 次数条），无数据隐藏。**下一步主行动卡**（全页唯一实心主按钮）：有薄弱点 →「巩固最弱知识点」/ CTA「开始巩固 · 5 题」；无薄弱点但有记录 →「保持手感」/ CTA「自选 10 题」；点击直接进入共享练习壳层（不新建测验）。
- 状态：加载 skeleton；失败 `.dsl-banner`「学习报告加载失败」+「重试」；切换时间范围时旧数据保留到新数据到齐，避免闪空；范围为空用上文 inline 空态。不出现排行榜、同侪对比、连续学习羞耻提示。

### 5.9 首次引导与新学习区空态

- **无学习区**：全屏 `.dsl-onboarding`（无侧栏、无底导航，右上角保留「返回 DSH」），内容 max 480 居中：Display「先建一个学习区」+ 说明「题目、知识树和报告按学习区独立保存。」+ 字段「学习区名称」（2–20 字，去首尾空格；错误「名称需为 2–20 个字」）+ 主按钮「创建学习区」。顶部一角可叠薄晨雾与纸纹，不放插画。提交中「正在创建…」，失败就地「创建失败，请重试」；成功后进该区今日并聚焦 `h1`。
- **有学习区无内容**：今日显示 `.dsl-empty--onboarding` 取代普通面板（标题「从一份资料开始」+ 说明「导入后生成题库和知识树。」+ 主按钮「导入学习资料」+ 三步引导「① 导入资料　② 确认知识点　③ 开始第一次复习」，仅第 ① 步 accent 高亮，不做跳过）。其它页各自显示本节 §7 空态，不互相阻塞；不做全屏遮罩教程。
- **导入后**：今日与知识树显示待确认 banner/虚线节点；点待确认节点 → 抽屉主按钮「确认加入」→ 服务端先验 50 / orange / 0 条证据，标「待检验」，第一次练习后才更新。待确认不计入 `masteryDist`；待检验按服务端 mastery 计入四档，不另造颜色。
- **空态插画**：`.dsl-empty__art` 为 96–140px 内联 SVG 线稿（1.5px、`currentColor` + `accent-soft` 两色），只用于空态，全部 `aria-hidden="true"`；不用位图、不拟物，不承载唯一信息。手机缩到 80–96px。

## 6. 组件、类名、动效

- **技术边界**：React + 手写 CSS，无 UI 库；图标是自有 `.dsl-icon` 内联 SVG（默认 20px、底栏 24px，1.75px 圆头描边、`currentColor`，不用 emoji 当图标）；图谱用 Canvas 2D，图表用 SVG；不引入图表库或图标字体。
- **命名**：BEM + `dsl-` 前缀：`dsl-block__element--modifier`（如 `dsl-btn--primary`、`dsl-question-row__stem`）；禁止无前缀类、`.dsl-btn-primary` 式写法、元素选择器当组件钩子。状态走 `data-state` 与 ARIA；动态值只用 CSS 变量（如 `--dsl-fill`）或 canvas 几何，不写内联视觉样式。CSS 组织顺序：reset → tokens → base → components → pages；`!important` 只允许出现在 reduced-motion 降级块。
- **主行动卡 `.dsl-primary-action`**：整卡 `surface` + `1px border` + 3px 左 accent 条；仅今日的 `.dsl-primary-action--hero` 变体可叠 `--dsl-mist` 底层；内含 eyebrow（12/18）、Display 或 Title L 标题、一句理由、meta 行、一个主按钮；整卡不可点，只有按钮可点；一屏最多一个。
- **统计卡 `.dsl-stat-card`**：label（12/18 muted）→ value（Title L 或 Display，tabular）+ unit（13/20，跟随数字不拆行）→ context（12/18）；可带 delta。只做一层，不再嵌 `.dsl-card`；无数据写「—」，不写 0。
- **掌握度环 `.dsl-mastery-ring`**：32 / 48 / 56px（`--sm`/默认/`--lg`），SVG 弧长 = 服务端 `score / 100`，弧色 = 服务端 `color` 对应的 `mastery-N`（red 0 / orange 1 / yellowgreen 2 / green 3），轨道 `mastery-track`；中心显示四舍五入的整数分（颜色用对应 `mastery-N`，在 surface 上可读），旁边（或 48/56 环内下方）必须给档位文字 `未掌握 / 入门 / 熟悉 / 掌握`。32px 小环只放分数，档位文字由同一行文本承担。只有待确认节点用虚线空环 +「?」（无 mastery）；已确认但 `evidenceCount=0` 的待检验节点仍按服务端 50 / orange 画半弧 + 分数，并在旁边标「待检验」。**不在前端用 score 反推颜色或档位**。`role="img"` + `aria-label="掌握度 71 分，熟悉"`；数值变化才走 280ms 动画。
- **进度条 `.dsl-progress`**：`role="progressbar"` + `aria-valuemin/max/now` 与可见数值；高 4/6/8px，圆角 pill，轨道 `surface-2`（错误主题内 `mastery-track` 或 error-soft），填充默认 accent，结果态用 success/error，掌握度场景用 mastery-N；首渲染不动画，值更新才 280ms；不确定态用条纹/文字「处理中…」，reduced-motion 用静态条 + 文本。
- **标签 `.dsl-tag`**：高 24、圆角 pill、左右 8、12/18；变体 `--neutral` / `--jade` / `--warning` / `--success` / `--error` / `--mastery-0..3`（底色可用 soft 或 mastery 填充 + `on-mastery` 文字）；每行最多 2 个，必须文字或图标 + 文字；不设成就徽章墙、不用 `.dsl-badge` 另造一套。

| 类别 | 组件 / 类名 | 关键规则 |
|---|---|---|
| 操作 | `.dsl-btn`（`--primary / --secondary / --ghost / --danger`，`--sm / --md / --lg`）、`.dsl-icon-btn`、`.dsl-link` | 高 32/40/48；触屏 ≥44；primary = accent 底 + on-accent；secondary = surface + 1px border-strong；ghost 仅 hover/focus 有底；danger 用 error 底 + on-error，只给删除/放弃/撤销；加载中用 spinner + 原文案，`aria-busy`；纯图标按钮必须有 `aria-label` 和 tooltip |
| 表单 | `.dsl-field`、`.dsl-label`、`.dsl-input`、`.dsl-textarea`、`.dsl-select`、`.dsl-search`、`.dsl-field__help`、`.dsl-field__error` | label 常显在上方，不拿 placeholder 当标签；高 40（触屏 44）；手机字号 16；错误在字段下方 `error` 色 + 图标 + `aria-describedby`；校验失败时焦点到第一个错误 |
| 选择 | `.dsl-checkbox`、`.dsl-radio`、`.dsl-radio-card`、`.dsl-switch`、`.dsl-segmented`、`.dsl-tabs`、`.dsl-chip` | 原生 input 或等价 role + 键盘；命中区 ≥44；选中不只靠色：边框/勾/点/字重；segmented 用 `aria-pressed` 或 tab 语义二选一，不混用；可移除 chip 用并列的 label 按钮 + × 按钮，不嵌套 |
| 菜单/提示 | `.dsl-menu`、`.dsl-menu__item`、`.dsl-popover`、`.dsl-tooltip` | menu 支持上下键、Home/End、Esc 回触发；当前项 `aria-checked` + 对勾；tooltip 只作补充、不承载唯一说明，hover/focus 都触发 |
| 容器 | `.dsl-card`、`.dsl-panel` | 最多一层卡；`.dsl-card` radius 16、padding 24/16、border 1px、无默认阴影；`.dsl-panel` 用区块标题 + 分隔线而非再套卡；`.dsl-card__head/body/foot` 三段 |
| 弹层/反馈 | `.dsl-scrim`、`.dsl-modal`、`.dsl-drawer`、`.dsl-sheet`、`.dsl-toast`、`.dsl-banner`、`.dsl-skeleton` | 见 §4；toast `role="status"`（错误 `alert`）不抢焦点；banner 内联留在内容流；skeleton 尺寸与最终内容一致、无 shimmer 也可；关闭按钮始终存在 |
| 空态 | `.dsl-empty`、`.dsl-empty--onboarding`、`.dsl-empty--inline`、`.dsl-empty__art` | 标题 + 一句说明 + 至多一个动作；插画可选且 aria-hidden；inline 变体不占满整页 |
| 测验域 | `.dsl-question-row`、`.dsl-question-drawer`、`.dsl-option`、`.dsl-answer-sheet`、`.dsl-quiz-topbar`、`.dsl-quiz-footer`、`.dsl-timer`、`.dsl-confidence`、`.dsl-scratchpad`、`.dsl-answer-upload`、`.dsl-quiz-stepper`、`.dsl-quiz-report` | 结构/状态见 §5.5；`.dsl-option` 整行 label，键盘方向键按类型原生工作；`.dsl-timer` 不闪烁；`.dsl-quiz-footer` 安全区 + 只有一个主按钮 |
| 知识树域 | `.dsl-tree`、`.dsl-tree-canvas`、`.dsl-tree-list`、`.dsl-tree-hud`、`.dsl-tree-legend`、`.dsl-tree-minimap`、`.dsl-tree-filters`、`.dsl-tree-drawer`、`.dsl-kp-group`（`data-group="mistakes / techniques / formulas / pitfalls / examples / related"`） | Canvas 节点/边颜色在 JS 里从 computedStyle 读 token，不写死色值；主题切换重读并重绘；HTML 列表与抽屉使用同一数据源；HUD 全部位于 `--dsl-z-canvas` |
| 导师/导入/设置 | `.dsl-tutor-topbar`、`.dsl-session-list`、`.dsl-chat`、`.dsl-message`、`.dsl-composer`、`.dsl-import-dropzone`、`.dsl-import-queue`、`.dsl-import-row`、`.dsl-import-preview`、`.dsl-settings`、`.dsl-setting-row`、`.dsl-onboarding` | 见 §5.2、5.6、5.7、5.9；`.dsl-message` 只有用户消息带气泡；导入与设置的行高 ≥56、触屏 ≥64 |

```css
--dsl-dur-press:90ms; --dsl-dur-hover:120ms; --dsl-dur-fast:160ms; --dsl-dur-enter:220ms; --dsl-dur-slow:280ms;
--dsl-ease-std:cubic-bezier(.2,0,0,1); --dsl-ease-out:cubic-bezier(.16,1,.3,1); --dsl-ease-in:cubic-bezier(.4,0,1,1);
```

| 场景 | 时长 / 缓动 | 变化属性与限制 |
|---|---|---|
| hover、focus 底色/边界 | hover 120ms `ease-std`；焦点环 0ms | 只动 color、background、border-color、opacity；焦点环即时出现，不淡入；hover 只包在 `@media (hover:hover) and (pointer:fine)` 里 |
| 按钮按下 | 90ms `ease-out` | `translateY(1px)`，不缩放文字；释放 120ms；disabled/加载中不做位移动画 |
| 选项、页签、分段切换 | 160ms `ease-std`（fast） | 底色/边框/文字色；勾选图标即时出现；不弹跳 |
| popover、menu、tooltip | 进 160ms / 出 100ms，`ease-out` | opacity + `translateY(4px)`；不做缩放 |
| modal、覆盖抽屉、底 sheet | 进 220ms `ease-out`；出 160ms `ease-in` | 遮罩同步淡入；modal `translateY(12px)`、抽屉 X 轴 24px、sheet Y 轴 24px；无回弹/弹簧 |
| toast | 进 220ms（enter）、出 160ms（fast） | opacity + `translateY(8px)`；不自动抢焦点 |
| 进度/掌握环/树选中 | 280ms `ease-std`（slow） | 值更新才动；首次绘制 0ms；知识树只做相机 fit/缩放与抽屉过渡，节点坐标不连续重排 |
| spinner / 不确定进度 | 800ms linear infinite / 1.2s | 只有必要时；reduced-motion 换成静态点 +「加载中…」文字 |

- 任何页面级入场动画、循环呼吸、闪烁、视差、自动轮播都禁止。树布局更新不播连续补间：新节点 160ms 淡入即可。
- **降级**：`prefers-reduced-motion: reduce` 时，以下规则必须生效；用户在设置里打开「减少动效」时，JS 给 `.dsl-root` 设 `data-dsl-motion="reduce"` 并应用同一效果。Canvas / JS 动画同样要 `matchMedia('(prefers-reduced-motion: reduce)').matches` 短路：相机直接 setViewport、关闭自动滚动，spinner 换静态文案；不要只靠 CSS。
```css
@media (prefers-reduced-motion: reduce) {
  .dsl-root *, .dsl-root *::before, .dsl-root *::after { animation-duration:.01ms !important; animation-iteration-count:1 !important; transition-duration:.01ms !important; scroll-behavior:auto !important; }
}
.dsl-root[data-dsl-motion="reduce"] *, .dsl-root[data-dsl-motion="reduce"] *::before, .dsl-root[data-dsl-motion="reduce"] *::after { animation-duration:.01ms !important; animation-iteration-count:1 !important; transition-duration:.01ms !important; scroll-behavior:auto !important; }
```
- 键盘/读屏的反馈不等动效：保存状态用文字（「已保存 14:32」）、错误用 `aria-invalid` + 关联说明、异步按钮用 `aria-busy` + 原文案；toast 之外必须在发起处保留可见结果（导入行、聊天条、抽屉内状态）。

## 7. 文案规范

- 简体中文，直给，像同桌提醒：动词开头、一句只做一件事、先结果后原因。用「你」不用「您」；不用「啦/哦/哟」、感叹号轰炸、颜文字、emoji 头像。
- 禁止油腻/打鸡血/贩卖焦虑：不写「开启你的…之旅」「一键逆袭」「轻松提分」「学霸秘籍」「再接再厉」「加油哦」「你太棒了」；不承诺提分，不比较别人，不归罪用户（写「第 3 题算错了」，不写「你怎么又错」）。AI 相关不写「AI 都说你对」。
- 数字用阿拉伯数字，数字与中文单位间留空格（`12 题`、`3 道`）；时间写「12月26日 周六」「14:32」；分数写法统一「答对 8 / 10」；标签不写句号，按钮不加句号，提示句加句号。
- **关键操作和空态标题 / 说明每条 ≤20 字**（含空格与标点；数字按字符计）。下方表内所有文案已按此约束写，可直接作为验收字符串；不得为“更活泼”加长。错误文案给下一步（「保存失败，请重试」），不只说失败。

| 位置 | 允许的操作文案（每条 ≤20 字） |
|---|---|
| 今日 | 开始复习 · N 题；开始巩固 · 5 题；自测 10 题；继续作答；查看知识树；去确认；巩固；继续；查看 |
| 题库 | 开始练习 · N 题；重练错题 · N 题；清除筛选；导入题库；去基础题库；练同类题；重练这道题；让导师分析；重做 |
| 创建/作答 | 下一步；上一步；开始测验；正在组卷…；继续作答；退出；下一题；上一题；交卷；提前交卷；完成；草稿纸；上传图片；拍照；选图；重试；移除；正在交卷… |
| 报告/知识树 | 开始重练；开始巩固 · 5 题；继续练习；返回测验；查看数据表；去巩固；展开全部；确认加入；开始专项练习；问 AI 导师；重做；查看解析 |
| 导入/设置/引导 | 选择文件；选择文件或拍照；导入链接；松手导入；稍后确认；确认导入 N 题；撤销导入；重新导入；切换学习区；创建学习区；查看知识树；保留；重试 |

| 空态场景 | 标题 | 说明 | 动作 |
|---|---|---|---|
| 首次进入（无学习区） | 先建一个学习区 | 题目、知识树和报告按学习区独立保存。 | 创建学习区 |
| 今日 · 新学习区 | 从一份资料开始 | 导入后生成题库和知识树。 | 导入学习资料 |
| 今日 · 到期面板为空 | 今天没有到期复习 | 先巩固一个薄弱点。 | —（面板内无按钮） |
| 题库 · 基础空 | 题库还是空的 | 导入题库，或从资料中识别题目。 | 导入题库 |
| 题库 · 错题空 | 还没有错题 | 练习中答错的题会收进这里。 | 去基础题库 |
| 题库 / 知识树 · 筛选空 | 没有符合条件的内容 | 清除筛选或换个关键词。 | 清除筛选 |
| 测验 · 无记录 | 还没有测验记录 | 用一组题看看掌握情况。 | 创建测验 |
| 导入 · 队列空 | 还没有文件在导入 | 拖入资料后，进度会显示在这里。 | 无（上方拖放区） |
| 导入 · 无可用内容 | 没有识别到可用内容 | 换一份清晰些的资料，或手动整理。 | 重新选择文件 |
| AI 导师 · 首会话 | 从一个问题开始 | 问错题、概念或解题方法。 | 输入问题或点建议 |
| 知识树 · 空 | 知识树还是空的 | 导入资料后会自动生成知识点。 | 导入资料 |
| 学习报告 · 空 | 还没有学习记录 | 完成一次测验或练习后生成。 | 去今日学习 |
| 学习报告 · 区间空 | 这段时间没有记录 | 换一个时间范围看看。 | 查看全部 |
| 知识抽屉 · 六组全空 | 还没有学习记录 | 做一组题，这里会留下错题和要点。 | 开始专项练习 |

- 高频反馈短句：`已保存 14:32`、`已导入 12 题`、`已选 3 题`、`回答中断`、`发送失败，请重试`、`交卷失败，请重试`、`还有 2 题未答`、`先离开一下？`、`撤销这次导入？`、`时间到，正在交卷…`、`网络已断开，答案已暂存`。建议 chip：`讲讲这道错题`、`帮我梳理这一章`、`出 3 道同类题`（按钮/空态同样按 ≤20 字验收）。
- 禁用时说明原因（「先勾选题目」「等待图片上传完成」），不用「不可用」三个字打发；危险确认的按钮写清对象（「撤销导入」「退出测验」），不要只写「确定」。

## 8. 无障碍、高对比、移动端触控清单

**无障碍（编码完成逐项勾）**
- [ ] 语义：`nav` / `main` / `aside` / `header` 分区，每页一个 `h1`，标题层级不跳级；可点击动作是 `button` 或 `a`，不用带点击的 `div`；`.dsl-root` 设 `lang="zh-CN"`；首个 Tab 是「跳到主要内容」skip link。
- [ ] 焦点：`:focus-visible` 统一 2px `--dsl-focus` + 2px offset，任何地方不裸写 `outline:none`；路由切换聚焦新页 `h1`（`tabindex="-1"`）；覆盖弹层的焦点陷阱、Esc、关闭后回触发元素都已实现；只有最上层可交互，背景 `inert`。
- [ ] 键盘：菜单上下键/Home/End，tabs 左右键，select/menu 选中态可读；modal 初始焦点在安全项；所有 hover 才出现的动作在键盘聚焦与触屏上同样可见（触屏常驻或收入「…」菜单）。
- [ ] 表单：label 常显；错误说明用 `aria-describedby` 关联、`aria-invalid` 标注；必填写「必填」而非只放星号；手机输入框字号 ≥16px；错误焦点移到首个失败字段并保留输入。
- [ ] 颜色与对比：主文本/按钮/标签 ≥4.5:1，控件边界与焦点 ≥3:1；不用颜色单独表意（掌握度 = 色 + 数字 + 文字；正确/错误 = 色 + 图标 + 文字；选中 = 边框 + 勾）；高对比覆盖表与 `forced-colors` 规则已接；图表有数据表，图谱有列表视图。
- [ ] 动效与透明度：`prefers-reduced-motion` 在 CSS 与 JS（Canvas 相机/自动滚动）都生效；读取/写入设置后立即生效；不闪烁、不自动播放、不循环装饰；`prefers-reduced-transparency` 或不支持 backdrop-filter 时用不透明栏。
- [ ] 动态通知：保存在发起处有文字状态；toast 不抢焦点且结果在页面持久可见；`aria-live="polite"` 只播报聚合结果（如「已导入 3 个文件」），计时器不逐秒播报，只在阈值播报；错误 role/alert 只用于关键失败。
- [ ] 缩放与重排：200% 缩放不裁字；320px 宽可重排，页面无横向滚动（公式容器内横滑、知识树画布除外）；不锁定方向；文本不在图片里；标题/正文/控件在字号放大时不重叠。
- [ ] Canvas 专属：canvas 有可访问名与当前选中摘要；Tab 只有一个停靠点，方向键/Enter/Esc/±/0 可用，焦点态绘制可见；紧邻的「列表视图」是完整等价路径；高对比/强制色时用图案 + 数字或列表默认展开；读屏能读出所有节点名、掌握分/档位、状态。
- [ ] 图表/空态/图标：装饰 SVG 与 `.dsl-empty__art` 全部 `aria-hidden="true"`；纯图标按钮有 `aria-label`；空态标题/说明/动作顺序稳定；图表不依赖 hover 才可读。

**高对比专项**
- `@media (forced-colors: active)` 下不依赖 `box-shadow` 做边界：所有按钮、输入框、分段、tab 有 1px 系统色边框或下划线；选中/焦点使用 `Highlight` + `HighlightText`/描边；禁用为 `GrayText`；链接可辨；Canvas 用系统色/黑白纹理 + 档位数字/掌握分，或直接展示列表视图。
- `prefers-contrast: more` 自动启用 §2.3 的高对比 token；用户在设置开启时也必须生效；不提供“关闭系统高对比”的选项。高对比下移除 mist、纸纹、阴影、模糊，选中态仍同时有边框和图标/文字。
- 高对比下检查：错误答案/正确答案不只靠红绿；限时计时用数字 + 文本；掌握度分数、档位数字与档位文字可读；Canvas 关系边以线型 + 图例文字可辨。

**移动端 / 触控（Android 浏览器优先）**
- [ ] 宽度按 320 / 360 / 412 / 768 / 1280 / 1440 验证；<768 无侧栏、底栏五项可达；底部固定操作栏/输入框与底栏、安全区不重叠；`100dvh` 处理地址栏收缩，键盘打开时当前输入框与发送按钮不被遮挡。
- [ ] 触控目标：可点区域 ≥44×44，底栏/主按钮/列表行 ≥48–56，间距 ≥8；触屏用 `@media (pointer:coarse)` 放大，不依赖 hover；`touch-action:manipulation` 去掉点击延迟；画布设 `touch-action:none` 才能拖/捏。
- [ ] 手势都可用显式按钮替代：知识树缩放有 +/−/适应，底 sheet 有把手也有 X，草稿纸有关闭按钮；拖动/滑动不承担唯一关闭或唯一提交方式；单指平移与双指缩放互斥正常。
- [ ] Android 返回键：先关最上层弹层，再走路由返回；作答中与退出确认联动，不能直接丢答案；`popstate` 被拦截时也保留关闭弹层的优先级。侧滑返回不误触提交。
- [ ] 点击反馈及时且不依赖颜色（按钮 pressed 底/边界变化）；表格/列表行 `:active` 可见；网络慢时按钮 loading 保留文案；离线发消息/交卷失败不丢输入并有重试。
- [ ] 性能：Canvas DPR 上限 2、仅在 resize/主题/数据/视口变化时重绘；不做持续力导向；底栏/顶栏 blur 在低端机关闭仍可读；首屏大图只用 SVG 空态线稿；不加载额外字体文件。
- [ ] 横竖屏与折叠屏：平板断点（≥768）与手机断点各自不丢内容；底部 sheet 最大高度 + 内部滚动；长公式、长题干、长文件名可读可操作，不横向撑破页面。

## 9. 不做什么

1. **不满屏渐变、不叠噪点**：晨雾只出现在今日主行动卡（`--hero`）底层与引导页顶部（≤480px 高）；题干、对话、解析、弹窗内容永远是纯纸面；纸纹只在根层 ≤.04 不透明度。不做霓虹、暗黑科技蓝、极光背景。
2. **不拟物**：不做皮革、木纹、卷页、火漆印章、厚描边、手绘箭头、翻页音效或 AI 生成插画；纸色 + 宋体 + 留白已经足够。不用 emoji 当图标。
3. **不徽章成灾**：不做成就墙、连续打卡徽章墙、每行三枚 tag、导航红点雨；每行 tag 最多 2 个，标签只表达状态/错因/掌握度，不用「NEW」「热」「学霸」角标。
4. **不排名、不比较**：没有排行榜、同侪对比、班级名次、公开错题榜；不展示“你落后了”之类羞耻提示；不做虚假稀缺/倒计时营销。
5. **不堆卡片**：不卡片套卡片、不给每个列表项加阴影、不用十个统计卡铺满首页；优先用分隔线、行和留白建立层级；同层只有一个 `.dsl-card` 或 `.dsl-panel`。
6. **不抢行动**：同一可见层不放两个实心主按钮；行内启动与页头启动不并存；不用红色主按钮表达“重练/复习”；破坏性动作不用玉青；禁用不靠颜色变淡来假装还能点。
7. **不滥用弹层**：modal 只给确认、阻断、预览；不把长表单、连续步骤塞进 modal；不嵌套模态弹层；不用 toast 做唯一反馈；错误不都弹窗。
8. **不花哨动效**：不做页面入场大动画、视差、自动轮播、无限呼吸、彩带、音效、弹性弹簧；不把动效当奖励。遵循减少动效后仍然能完成全部任务。
9. **不把可读性交出去**：不拿长题干当卡片标题截断，不裁掉公式/选项，不把图表做成纯装饰；不依赖颜色、hover、Canvas 或手势作为唯一路径。
10. **不装扮成 DSH**：不沿用宿主冷色工程视觉、等宽全站字体、终端绿或宿主组件观感；也不把宿主主题变量当设计 token。DS Learn 是独立的书房，不是 DSH 的皮肤。
