<div align="center">
  <img src="../../assets/app-icon.svg" alt="Lore Client 应用图标" width="112" height="112">
  <h1>Lore Client</h1>
  <p><strong>专为 <a href="https://github.com/EpicGames/lore">Epic Games Lore</a> 打造的原生可视化桌面工作区。</strong></p>
  <p>在一个专注的原生工作区中浏览修订、准备更改，并管理大型游戏工程与二进制资产。</p>
  <p>
    <img src="https://img.shields.io/badge/状态-预览版-d99a2b" alt="项目状态：预览版">
    <img src="https://img.shields.io/github/package-json/v/ArnoChenFx/lore-client?color=78a4ff&amp;label=%E7%89%88%E6%9C%AC" alt="从 package.json 读取的版本">
    <img src="https://img.shields.io/badge/桌面框架-Native%20Shell%20(NSH)-78a4ff" alt="桌面框架：Native Shell (NSH)">
    <img src="https://img.shields.io/badge/平台-Windows%20%7C%20Linux%20%7C%20macOS-59636e" alt="支持平台：Windows、Linux 和 macOS">
    <a href="../../LICENSE.txt"><img src="https://img.shields.io/badge/许可证-MIT-3f8f6b" alt="许可证：MIT"></a>
  </p>
  <p><a href="../../README.md">English</a> · 简体中文</p>
</div>

---

![默认紧凑布局下的修订历史](../img/lore-client-history-zh.png)

## 开始使用

1. 从[发布页](https://github.com/ArnoChenFx/lore-client/releases)下载适用于 Windows、Linux 或 macOS 的原生客户端。桌面应用已内置 Lore。
2. 打开本地仓库，在已有目录中初始化仓库，或连接 Lore 服务器浏览并克隆项目。
3. 在 **浏览** 中查看本地文件，在 **历史** 中查阅修订，在 **变更** 中准备提交。

## 切换仓库和工作视图

打开 **当前仓库**，按名称或本地路径查找仓库，拖动列表项即可调整顺序；右击顶部当前仓库按钮或列表项可重命名、定制图标与颜色或关闭标签。**同步** 和 **推送** 旁的数字分别表示当前分支落后和领先的修订数。

默认使用双栏布局。点击 **当前分支** 可查找分支和标签。需要反复对照历史时，在 **视图** 菜单中勾选 **显示分支和标签侧栏**。左侧展开两棵树后，顶部会隐藏分支下拉框，收起侧栏即可恢复。客户端会记住布局、历史列、语言、主题与代码配色方案偏好。

[查看仓库切换和侧栏操作图解](manual/03-工作区与导航.md)

## 浏览文件与预览资产

展开本地目录并直观区分与 Lore 一致、有本地变更以及仅本地的文件，并实时显示协作文件锁徽章。支持多语言代码语法高亮（含 Godot GDScript 与 GDShader）与自定义 TextMate 配色方案，支持 Markdown 文档在渲染预览与原文之间一键切换。你可以查看文件历史、用默认应用打开文件，或从已修改的文件直接跳到 **变更** 查看差异。

![在 Lore Client 中旋转和缩放 3D 模型](../img/lore-client-model-zh.png)

客户端支持预览纹理、3D 模型、音频、字体、PDF、CSV 表格和压缩包目录。无需启动编辑器即可查看支持的 Unreal、Unity、Godot 和 Blender 资产信息。大型项目还可以查看文件依赖图、设置选择性同步规则、管理 Layer 和链接仓库。

## 检查并提交更改

按文件或目录暂存更改，借助差异总览标尺与上/下一个差异跳转快速定位改动，用内置统一/分栏视图（支持展开全文）或直接拉起外部工具比较差异，再一键提交修订（可选提交后自动推送）。文件行与差异标题栏实时显示协作锁归属，支持右键一键获取或释放协作锁。遇到冲突时，可以直接在客户端处理，也可以调用已配置的合并工具。

![未暂存和已暂存文件，以及当前文件的差异](../img/lore-client-changes-zh.png)

## 查阅历史与管理分支

沿当前分支平铺浏览修订，或切换到拓扑图谱查看合并关系。每条修订都可以查看作者、Markdown 提交说明、变更文件和完整文件树。你还可以比较分支、拣选或撤销修订，并为重要版本创建标签。

![筛选和固定分支选择器](../img/lore-client-picker-zh.png)

## 与团队协作

浏览远端项目、发布本地仓库，在操作记录中跟踪进度。通过 **客户端设置 → 账户** 管理登录身份，为不同仓库指定不同账户。通过 **仓库 → 设置** 管理当前仓库的服务器地址、同步规则、协作工具和维护功能。

Lore Client 仍处于预览阶段。用于生产仓库前，请先验证关键工作流。

## 文档

- [使用手册](manual/README.md)
- [开发者指南](DEVELOPMENT.md)
- [English user guide](../../README.md)
- [English user manual](../en/manual/README.md)
- [English developer guide](../en/DEVELOPMENT.md)
