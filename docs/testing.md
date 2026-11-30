# 测试指南

## 测试分层

| 位置 | 验证范围 | 命令 |
| --- | --- | --- |
| `tests/layers/` | 工作副本、文档与派生内容、facade 用例规则 | `npm test` |
| `tests/surfaces/` | Client viewer 与远程适配、Host routes/tools/io | `npm test` |
| `tests/engines/` | OCR、图像、翻译、embedding 的 SDK、后端与路由 | `npm test` |
| `tests/capabilities/` | PDFium 能力适配 | `npm test` |
| `tests/native-boundary/` | Native 协议、Host 与 Client 边界 | `npm test` |
| `tests/plugins/` | 插件装配、注册与资源清理 | `npm test` |
| `tests/shared/`、`tests/contracts/` | 纯共享逻辑与跨端契约 | `npm test` |
| 根目录 `contracts-*`、`settings-*`、`pdf-*` 等 | 跨模块契约、设置和文档生命周期 | `npm test` |
| `tests/browser/e2e/*.e2e.ts` | 按功能划分的 Chromium Reader 和面板交互 | `npm run test:web` |
| `tests/native-*.test.ts` | PDFium 协议、渲染、文字及保存集成 | `npm test` |
| `tests/browser/ocr-local-worker.test.ts` | 构建后的浏览器 OCR Worker 启动 | 项目覆盖率流程 |

`tests/fixtures/`、`tests/expected/` 和 `native-fixture.ts` 提供共享测试数据；Viewer 的浏览器 fixture 位于 `tests/surfaces/client/viewer/fixtures/`。`tests/support/` 统一临时 DOM 环境的创建和恢复，各场景保留自己的 mock。`tests/browser-coverage.ts` 是采集辅助代码。`bench/` 衡量性能，运行方式见[基准指南](../bench/README.md)。

## 运行

```sh
npm run check                 # 类型检查、DSH 兼容、架构门禁、构建和 Node 测试
npm run test:web              # 浏览器交互
npm run test:coverage:project # Node、Browser 和 native 合并覆盖率
node --import tsx --test tests/<path>.test.ts
```

覆盖率的 Web 通道在每个交互失败后重试一次，以吸收 Chromium 布局/栅格时序抖动；普通 `npm run test:web` 不重试并直接报告第一次失败。

浏览器测试需要相邻的 `deepseek-harness` 仓库及其已构建产物、Playwright Chromium 和本地 HTTP 监听权限。测试宿主版本须与被验证的 SDK 对齐，CI 的固定提交见[工作流](../.github/workflows/native.yml)。原生测试需用[补丁版 PDFium SDK](../native/pdfium/README.md) 构建助手。

使用非默认位置的 Chromium 时，将 `DSH_PDF_BROWSER_EXECUTABLE` 设为其可执行文件的绝对路径。

## 项目覆盖率口径

项目覆盖率要求 Node 26.7+、Chromium、LLVM 工具链和[补丁版 PDFium SDK](../native/pdfium/README.md)。将 `DSH_PDFIUM_ROOT` 指向补丁版 SDK，重新构建 `dist/native`，再用 `DSH_PDF_REQUIRE_NATIVE_EXTENSIONS=1` 运行 `npm run test:coverage:project`。采集期间保持源码和构建配置一致，报告写入 `.test-output/project-coverage-*/report.json`，同目录保留 Node、Browser、Native 的 LCOV 输入及原生 HTML 报告；无论通过或失败，结束时都会恢复常规 Client 构建产物。

- **TypeScript / TSX 分母**：`src/` 下所有被 TypeScript 编译映射为实际 JavaScript 语句的源码行，排除无独立执行语义的单独右花括号及构建期静态解析的 `import` 声明（排除行会逐文件列入报告供审计）。注意 `src/` 下生产文件不得使用 `*-test.*`、`*_test.*` 或 `*.spec.*` 命名，以免被 Node 实验覆盖率收集器默认跳过。
- **Browser 映射与跨端合并**：浏览器报告将 V8 字节区间经 DSH bundle sourcemap 映射回源码，并将未执行位置置零；Node 通道必须携带 `--enable-source-maps` 以对齐源码行号。当 V8 记录到函数调用但未记录函数声明头行号，且同文件无同名函数歧义时，合并器才采纳匹配的 LCOV 函数命中作为声明头证据。
- **Native / C++ 分母**：取自 worker 及当前补丁版 SDK 编译单元的 LLVM 行汇总（链接进来的预编译 PDFium 库及补丁本身不在 LLVM 插桩范围内；缺失源码会直接报错 `uninstrumented`，不会静默计为 100%）。
- **门禁边界**：这是 **100% 生产代码行覆盖率门禁**，不等同于 100% 分支、函数、交互、跨平台或行为覆盖率；单通道报告不能替代三端合并报告，需结合 LLVM 分支报告与 Web E2E 结果共同审阅。

## 跨边界验证

- **SDK 和卸载**：运行 `runtime-compatibility` 与版本准入测试，验证实际 SDK 调用、Fiber 注销和存储边界；支持新版本还需验证 Loader 装配。
- **Desktop 安装兼容性**：在 macOS 上使用系统安装的 DeepSeek Harness Desktop 及其自带 CLI，在临时 Desktop profile 中从 npm 安装精确版本的 PDF 插件，检查安装准入、原生依赖和 bundle 配置。这项检查独立于使用源码宿主的 CI 浏览器测试。
- **退出与更新**：被动订阅须及时返回，取消及卸载排空任务；更新锁既要结束观察请求，也要等待已接纳写入。真实安装更新另外检查旧 Host 退出、安装器交接和新进程启动。
- **模型功能**：受控模型流验证请求、协议、截断和展示；真实 Runtime 集成验证适配边界；在线模型验收验证识别、翻译及解释质量，分别报告结果。
- **翻译**：原选区和有界上下文须实际经过 Host 适配器；由模型判断残缺内容及修复，不以固定残词规则拒绝输入。浏览器测试走完整请求链，在线验收核对原文、修复说明和结果。
- **文件互操作**：用外部阅读器核对保存后的标注、回复、书签及表单值和外观；自动化协议测试不能代替文件互操作。

报告区分完整运行、过滤运行、跳过和失败。缺失宿主或测试夹具导致的失败不得记为通过；单一通道的覆盖率不代表全项目覆盖率。

验证系统安装的 Desktop 能否安装已发布的 PDF 插件时，指定插件的 npm 版本。应用默认取自 `/Applications/DeepSeek Harness.app`，也可以通过 `--app` 指定另一个已安装的应用：

```sh
node scripts/smoke-dsh-compatibility.mjs --package @dylanl1/dsh-plugin-pdf@0.1.11
```
