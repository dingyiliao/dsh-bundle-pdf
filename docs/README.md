# 文档维护约定

本文列出项目文档的受众、权威来源与同步边界。版本、兼容范围和产品语义只在一个位置定义，其他文档引用而不复制完整契约。

| 文档 | 受众 | 权威语言 | 更新触发条件 |
| --- | --- | --- | --- |
| [`README.md`](../README.md) / [`README.zh.md`](../README.zh.md) | 安装与使用者 | 英文；中文同步翻译 | 用户可见能力、限制、安装方式或安全后果变化 |
| [`docs/spec.md`](spec.md) | 产品与实现人员 | 中文 | 产品范围、交互或验收语义变化 |
| [`docs/architecture.md`](architecture.md) | 实现与维护人员 | 中文 | 模块职责、数据所有权或运行时边界变化 |
| [`docs/working-copy-model.md`](working-copy-model.md) | Working Copy 维护人员 | 英文 | 基线、操作集、内容上下文或生命周期契约变化 |
| [`docs/native-pdf.md`](native-pdf.md) | 原生层与协议维护人员 | 中文 | PDFium 分发、帧协议、调度或原生能力边界变化 |
| [`docs/agent-tools.md`](agent-tools.md) | 工具实现与使用者 | 中文 | 模型工具输入、输出、授权或失败语义变化 |
| [`docs/engine-extensions.md`](engine-extensions.md) | 扩展插件开发者 | 英文 | OCR、图像理解、翻译、embedding 公开 SDK 变化 |
| [`docs/retrieval.md`](retrieval.md) | 检索与索引维护人员 | 英文 | 索引缓存身份、检索流程或资源限额变化 |
| [`docs/dsh-compatibility.md`](dsh-compatibility.md) | 宿主兼容与升级维护人员 | 英文 | DSH 版本窗口、peer 依赖或兼容门禁变化 |
| [`docs/testing.md`](testing.md) | 开发与验证人员 | 中文 | 测试分层、覆盖率口径或跨边界验证流程变化 |
| [`docs/performance.md`](performance.md) | 性能验证人员 | 中文 | 组件基准结果或解释边界变化（运行协议见 [`bench/README.md`](../bench/README.md)） |
| [`docs/typography.md`](typography.md) | 前端维护人员 | 中文 | 阅读器与面板排版规范变化 |
| [`docs/releasing.md`](releasing.md) | 发布维护人员 | 英文 | 构建、验证、打包或发布流程变化 |
| [`CHANGELOG.md`](../CHANGELOG.md) | 升级用户与发布维护人员 | 英文 | 每项用户可观察变化；发布时冻结版本段 |

子目录紧耦合文档保留在对应代码旁：[`native/pdfium/README.md`](../native/pdfium/README.md)（补丁版 PDFium SDK 构建）、[`examples/README.md`](../examples/README.md)（扩展插件示例）和 [`bench/README.md`](../bench/README.md)（基准协议）。

## 单一事实源

- 版本号：`package.json`。
- DSH 兼容范围：`package.json` 的 `engines.dsh`。
- 产品语义：`docs/spec.md`。
- Working Copy 实现契约：`docs/working-copy-model.md`。
- 发布摘要：`CHANGELOG.md`，只记录用户影响和迁移动作，并链接权威契约。

## 同步规则

- 两份 README 必须在同一变更中保持相同标题顺序和功能项。
- 签名、加密、保存审批或数据生命周期变化必须同时检查 README、`docs/spec.md`、Working Copy 契约和 CHANGELOG。
- 工程文档不强制逐篇双语；非权威翻译若落后，必须显式标注，不能无声漂移。
- 冻结的基准记录保存在 `docs/benchmarks/` 下并在标题附近标明快照状态，不能冒充当前实时 SLA。
