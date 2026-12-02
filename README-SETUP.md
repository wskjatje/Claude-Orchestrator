# DPKGS Workbench 开发环境

仓库根目录使用 Node.js 22 和 npm 安装依赖。

```bash
npm install
npm run web:install
npm run vendor:install
```

## Web 工作台

```bash
npm run web:dev:full
```

打开 `http://127.0.0.1:5188`。该命令同时启动前端和本机服务。需要单独调试时，在两个终端分别运行 `npm run bridge` 和 `npm run web:dev`。本机服务默认使用 HTTP 端口 `18790` 和 WebSocket 端口 `18789`。

## 桌面工作台

```bash
npm run desktop:install
npm run desktop
```

桌面打包及运行目录见 [桌面应用说明](desktop/README.md)。

## 首次使用

1. 在「工作目录」选择要操作的项目。
2. 在「应用设置」启用已配置的模型。使用本地模型时，先启动本地模型运行服务。
3. 在聊天中选择只读问答、方案或执行模式。管理角色、技能和任务链时，使用「编排与运维」。
