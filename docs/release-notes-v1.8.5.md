# Eagle MultiView 1.8.5

这一版重点补齐 AI 生成元数据模型识别、大资料库虚拟化与增量性能重构、快捷搜索与整理工具，以及 HEIC 全尺寸预览和触控/双栈网页体验。

## AI 生成元数据与模型识别

- 检查器「生成元数据 → 参数」列表前两行固定展示 `Model` 与 `Model family`（系列为空或与模型名相同时自动省略第二行），覆盖桌面端、网页端以及像素隐写直读。
- 合并 33 个 NovelAI 模型哈希映射与多字段提取优先级（`Source` → `Comment` → `v4_prompt` → `Software`），兼容 CasRand Forge 导出的带 EXIF/XMP JPG、WebP 与仅保留模型的稀疏记录，同时兼容大端/小端 UTF-16 `UserComment` 与 ExtendedXMP 分片拼接。
- 完整支持现代 ComfyUI 工作流与界面图解析（含子图、停用/绕过节点、`Reroute`/`Get`/`Set`/`Primitive` 解包及条件连线开关），覆盖 `TextEncodeQwenImage21`、`MiniMaxH3ImageConditioning`、`ConditioningZeroOut`、`SamplerCustomAdvanced` + `CFGGuider`、`Power Lora Loader (rgthree)`、`Seed (rgthree)` 及云端 API 生图节点，并支持 A1111/Forge、Civitai、SwarmUI 与 InvokeAI 模型提取。
- 生成提示词改用界面字体显示并按逗号分隔标签整词换行，复制仍保留原文。

## 性能与大库流畅度

- 自适应、网格、瀑布流与详细列表四种视图全部改为网格虚拟化，显著降低大图库首屏、滚动与刷新耗时。
- 侧栏文件夹树支持就地增量更新、屏幕外分支按需排版与文件夹拖拽乐观响应；拖动素材前在子进程异步预备拖动缩略图。
- 批量移动/归类/打标签合并为单次批量写入并即时更新源视图；跨窗口内容变化仅原地替换受影响的卡片；导入查重改照 Eagle 原版规则（大文件毫秒级查重）；缩略图路径按 Eagle 规则本地计算；后台轮询改用轻量化 `stat` 核对，全文搜索索引改为分片节流写盘与增量更新。
- 桌面端视频和音频预览直接读取原文件，图片预览先显示缩略图再无缝切入高清原图；搜索框与文本筛选在输入法组字期间暂缓触发查询。

## 导航、搜索与整理

- 新增 `⌘J` 快速切换面板（文件夹 / 标签 / 智能文件夹 / 文档，支持名称与拼音匹配）；侧栏底部新增「筛选」输入框（`⌥⇧F`）；工具栏搜索支持按素材所在文件夹的名称与描述命中，并在结果顶部展示命中的文件夹卡片。
- 新增居中的「添加至文件夹…」对话框（`⌘⇧J` / 右键 / 整理菜单），支持最近使用、拼音筛选、多选打勾与「添加后从当前文件夹移除」。
- 多窗口标题按各分栏视图自动命名并避免重名编号，Dock 右键菜单新增「打开新窗口」；排序菜单新增全局开关「顺序应用到文件夹」；恢复按名称等非手动排序下拖动调整素材顺序；多选检查器新增批量「名称」输入框；点击网格空白处自动将焦点移出输入框。

## 预览、触控与网页端

- macOS 下 HEIC/HEIF 预览改用系统 `sips` 转为全尺寸 JPEG（保留 Display P3 色域与 EXIF 方向，带 1 GB 最近使用缓存），不再只显示约 480 px 的模糊小图。
- 新增「显示 › 触控尺寸」（自动 / 始终 / 关闭）：触控操作时自动放大常用按钮、行高与卡片间距，支持触屏 Mac、平板与手机。
- 支持触屏长按直接拖拽素材与文件夹卡片，优化长按拿起与右键菜单触发时序；双栏触屏全屏预览支持各自保留独立选区并同步滑动翻页；点击右键菜单外任意区域即可关闭菜单；修复触屏收起侧栏或检查器后按钮残留高亮。
- 内置 Web 服务改为双栈监听，同时支持 IPv4 与公网 IPv6（带方括号访问地址与二维码）；修复 iPhone 添加到主屏幕后的状态栏与抽屉底部遮挡问题。

完整列表见 [CHANGELOG](https://github.com/khkjdfkjhdsfakhds/eagle-multiview/blob/v1.8.5/CHANGELOG.md)。

## 下载与升级

- macOS Apple silicon：`Eagle-MultiView-1.8.5-arm64.dmg`。临时本机签名，未经 Apple 公证；首次打开请在 Finder 中右键选择“打开”。1.8.2 及以后的版本可在 App 内更新。
- Android：`Eagle-MultiView-1.8.5-android.apk`。不可调试的 release 构建，签名证书与之前版本相同，可直接覆盖安装并保留数据；1.8.2 及以后的 App 可在 App 内更新。
- 校验文件：`SHA256SUMS.txt`。
- 编辑 TXT 仍需在 Eagle 中启用 App 随附的后台保存插件，见[启用说明](https://github.com/khkjdfkjhdsfakhds/eagle-multiview/blob/v1.8.5/eagle-plugin/text-save-service/README.md)。
- 内置 Web 服务为 HTTP，仅用于可信局域网，不要直接映射到公网。
- 不提供 Windows 桌面版。
