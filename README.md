# DPKGS Workbench

DPKGS Workbench 是用于阅读、编辑和运行项目的桌面工作台。打开项目后，可以在同一个窗口浏览文件、审阅改动、运行终端命令，并通过对话处理当前工作区中的任务。

- **工作区**：浏览和搜索文件，编辑与预览内容，使用终端和源代码管理。
- **对话**：连接本地或云端模型，支持只读问答、方案审阅和执行任务。
- **编排**：管理角色、技能、任务链及工具连接。
- **运维**：查看运行日志、定时任务、执行日报和项目图谱。

## 启动

开发环境依赖安装完成后，在仓库根目录选择一种启动方式。

```bash
npm run web:dev:full
npm run desktop
```

Web 工作台默认在 `http://127.0.0.1:5188` 打开。桌面版从仓库根目录运行 `npm run desktop:pack` 构建。

- [开发环境与启动说明](README-SETUP.md)
- [工作台页面与功能](docs/claude-orchestrator-apps.md)
- [桌面应用说明](desktop/README.md)

## 验证

```bash
npm run check:dev-gates
```
