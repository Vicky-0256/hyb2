# HYB2 0.1.9 跨平台验收报告

2026 年 12 月 14 日 · [验收提交 `c313e4d4112c3dda792bc9d79d6653931dcd98ef`](https://github.com/Vicky-0256/hyb2/commit/c313e4d4112c3dda792bc9d79d6653931dcd98ef)

**Windows x64、Linux x64 和 macOS arm64 安装包均通过 CI 验证，可继续内部测试。macOS 本地测试包未通过 Gatekeeper，暂不建议公开分发。** 本报告只覆盖上述提交，后续变更需另行验证。

## 三个平台的安装包均通过 CI

| 环境 | 已核实的结果 | 验收范围与限制 |
| --- | --- | --- |
| Windows x64 | [Windows Server 2022](https://github.com/Vicky-0256/hyb2/actions/runs/49222951323/job/151428577579) 通过运行时预检、真实后端集成测试和安装包验证 | 本地 Windows 回归及打包补测均无失败，符号链接权限受限 |
| Linux x64 | [Ubuntu 22.04](https://github.com/Vicky-0256/hyb2/actions/runs/49222951323/job/151428577806) 通过运行时预检、集成测试及 DEB、tar.gz 两种安装包验证 | Eddie 独立运行 8 个计算任务，全部正常退出，含 ZAFR 读段管线回归 |
| macOS arm64 | [macOS 15](https://github.com/Vicky-0256/hyb2/actions/runs/49222951323/job/151428577782) 打包任务成功。另在 macOS 26.7.3 实测应用和 DMG | 本地选定的 221 个独立测试通过，Gatekeeper 另计 1 项失败 |
| macOS x86_64 | Rosetta 执行 144 个 Go 测试，全部通过 | 未验证 Intel Mac 实机及 Intel 安装包 |
| Web | [构建与部署](https://github.com/Vicky-0256/hyb2/actions/runs/49222951323)成功。Mac 上 7 个检查脚本和 3 个浏览器交互场景通过 | Windows 另核对了三种浏览器的页面、重复样本提示及高坐标 SVG |

[独立的 Python 验证工作流](https://github.com/Vicky-0256/hyb2/actions/runs/49222951244)也在 Ubuntu 22.04 上成功。两条工作流共 6 个成功作业，0 个失败作业。11 个条件步骤跳过，涉及版本标签检查、桌面产物上传及发布条件说明，均未计为通过。网页部署成功不能证明桌面安装包已公开发布。

## Windows 与 Eddie 的常规套件均无失败

2026 年 12 月 14 日的源码快照 `051897e0a31a28354592f959adc4b7a7b5940e86` 与 `git rev-parse 'c313e4d^{tree}'` 一致。下表按常规套件首次运行统计，补测单列。Go 只计顶层用例，Python 的类级跳过单独列出，避免重复扣减。

| 套件 | Windows 通过 | 失败 | 跳过 | Eddie 通过 | 失败 | 跳过 |
| --- | ---: | ---: | --- | ---: | ---: | --- |
| Desktop Go | 438 | 0 | 7 | 492 | 0 | 3 |
| Desktop Python | 426 | 0 | 13 项 + 1 类 | 437 | 0 | 2 项 + 1 类 |
| Desktop 协议 | 3 | 0 | 0 | 3 | 0 | 0 |
| CLI Pipeline | 163 | 0 | 1 | 164 | 0 | 0 |

Windows 的 Python 运行时报告 `Ran 439 tests`，Eddie 四组分别运行 91、89、90、169 项，合计也是 439 项。Windows 有 14 条跳过记录，Eddie 有 3 条，其中各有 1 条是 `ZikvRegression.setUpClass`。该类的两个方法都未进入 439 项计数。Eddie 的 ZAFR FASTQ 和 SAM 回归通过，不能替代这两个用例。

两端重新打包后，`TestRealStackHeadless`、`TestBatchEnergyRefreshRealStack`、`TestPackedRuntime` 和 Python 原生资源检测均通过。Windows 另补跑 Java VARNA 并通过。Eddie 覆盖了 mfold、POSIX 进程组、脚本迁移和符号链接，Windows 特权环境下的符号链接行为仍未验证。macOS 内存统计见下文。

两端均通过 CPLfold 的 211 项单测、真实 JIT 和编译内核对照，以及 CPLcofold 的 6 组参考向量和 Python/JIT 对照。Windows 另通过 34 个 Web 语法检查、33 个验证脚本、内核和运行包一致性检查。Chromium、Firefox、WebKit 各通过两组高坐标 SVG 测试。结构结果页截图使用替身，计算结果由独立测试验证。

### 五项导出在 Web、Desktop 和 CLI 间一致

[真实后端集成测试](../desktop/app/integration_test.go)使用相同 HYB 输入核对三端导出。两份 `stack.log` 第 10–14 行均记录以下子测试通过。它们已包含在 `TestRealStackHeadless` 内。

| `web-cli-export-parity` 子测试 | Windows | Eddie |
| --- | --- | --- |
| `contact` | 通过 | 通过 |
| `viewpoint-local` | 通过 | 通过 |
| `viewpoint-reference` | 通过 | 通过 |
| `viewpoint-terminal` | 通过 | 通过 |
| `region-fasta` | 通过 | 通过 |

### 17 项修复与核验依据

下表按问题编号组织，同一个测试可覆盖多项输入。B7 为文档核对，其余各项可按测试名或验证脚本定位。

| 编号 | 验收行为 | 依据 |
| --- | --- | --- |
| A1 | Desktop 拒绝重复文件，Web 拦截参与比较且指纹相同的样本 | `test_duplicate_hyb_alias_and_independent_same_name`、`test_duplicate_contact_only_input`、`verify-analysis-data.cjs`、`verify-deseq.cjs` |
| A2 | 异步差异结果保留启动时的分组、RNA 和标签，过期结果不自动送至 Arc Map | `verify-deseq.cjs` |
| A3 | 恢复任务时检查保留的 SAM，丢失时重建 | `test_resume_checks_retained_sam_after_cleanup` |
| A4 | 输入或持久输出等长改写后不复用旧缓存 | `test_resume_checks_content_and_requires_digests` |
| A5 | 缺失、部分已知和真实零值分开表示，摘要失败不报零记录 | `TestReportSourceReads`、`TestReportSummaryFailureIsNotZero`、`verify-results.cjs`、`verify-data-provider.cjs` |
| B1 | 拒绝多断点及与元数据冲突的 DBN | `test_dbn_requires_one_aligned_interior_break_or_none` |
| B2 | 拒绝用字符串代替证据数组 | `test_evidence_row_types_and_exact_integer_bounds` |
| B3 | 判断整数上限时不因浮点舍入而误收 | `test_evidence_row_types_and_exact_integer_bounds` |
| B4 | IRIS 候选数至少为 `max(2, K)` | `test_parameter_object_and_candidate_minimum`、`TestStructureIrisKRange` |
| B5 | 拒绝非对象 IRIS 参数 | `test_parameter_object_and_candidate_minimum` |
| B6 | 拒绝布尔和小数坐标 | `test_internal_coordinates_are_not_coerced` |
| B7 | 说明 IRIS 的可用平台和旧配置迁移方式 | [IRIS CLI 说明](iris-cli.md) |
| B8 | 越界累计明确失败，不发布回绕后的计数 | `test_contact_overflow_across_indexes`、`test_read_overflow_does_not_publish_wrapped_counts` |
| B9 | 磁盘估算失败时保留失败阶段和结果文件 | `test_disk_estimate_error_records_first_stage_and_result` |
| B10 | SAM 首条以后的非法名称也会报错 | `test_later_invalid_sam_name_is_rejected` |
| B11 | 区分第 17、18 列和推断类型，报告注明同一 RNA 与重叠条件 | `test_unicode_fields_match_cli_web_and_desktop`、`TestInteractionRecordDrawerMatchesWeb`、`verify-parser.cjs`、`verify-results.cjs` |
| B12 | 多样本错误报告和 CSV 保留数据集 ID 及文件名 | `verify-report-render.cjs`、`verify-data-provider.cjs` |

### 原始日志索引

原始日志保留在测试机的 `full14/` 归档，Linux 副本位于 `eddie/` 子目录。Windows 的 85 份和 Eddie 的 18 份 `.status` 均为 0，文件数按命令统计。Eddie 作业为 `63739047`（任务 1–6）、`63739048`（任务 7）及 `63739049`（打包）。原始日志含本地路径及样本信息，仓库仅收录核验结果和定位信息。

| 核验内容 | Windows 日志 | Eddie 日志 |
| --- | --- | --- |
| Python 运行时汇总起始行 | `runtime.log:2227` | `runtime0.log:167`、`runtime1.log:160`、`runtime2.log:1186`、`runtime3.log:174` |
| 管线及协议汇总起始行 | `pipeline.log:276`、`spec.log:15` | `pipeline.log:206`、`spec.log:6` |
| Go 顶层及打包补测 | `go.log`、`stack.log`、`resource.log`、`varna.log` | `go.log`、`stack.log`、`resource.log` |
| 核心计算 | `cplfold.log`、`cplcofold.log` | `cplfold.log`、`cplcofold.log` |
| 浏览器交互 | `ui.log`、`firefox.log`、`webkit.log`、`svg.log`、`check17.log` | 本轮在 Windows 执行 |

## macOS 本地通过 221 个独立测试

按测试名去重，Go 只统计顶层测试，排除两项子进程辅助入口。复跑、子测试、脚本、浏览器场景、签名及安装检查不重复计入总数。

| 测试 | 通过 | 失败 | 跳过 | 主要覆盖 |
| --- | ---: | ---: | ---: | --- |
| Python 桌面运行时 | 76 | 0 | 0 | 项目读写、路径安全、并发写入、内存统计、打包预检 |
| Go 桌面核心 | 93 | 0 | 0 | 任务取消与恢复、资源预算、子进程、偏好设置、归档恢复 |
| Go 桌面界面 | 51 | 0 | 0 | 启动页、导航、快捷键、窗口布局、错误反馈 |
| DMG 集成测试 `TestPackedRuntime` | 1 | 0 | 0 | 解压、依赖加载、桌面桥接及运行时识别 |
| **合计** | **221** | **0** | **0** | |

Go 1.27.4 的 x86_64 复测 144 项、竞态检测 46 项和 GUI 专项复测 22 项均通过，均包含在上述 144 个 Go 核心和界面测试中。`gofmt`、`go vet` 和 `mygo vet` 检查通过。

初次使用 Python 3.9 时，一个测试类因缺少依赖初始化失败，4 个用例未执行。换用原生 Python 3.11.18 后，76 项全部重跑通过。安装包内 Python 为 3.11.17。

Chromium 148.0.7778.96、Firefox 150.0.2 和 WebKit 26.4 均完成首页加载、系统减少动画偏好识别、深色模式切换、表格密度调整、Esc 关闭抽屉及刷新后偏好恢复。未单独手测 Safari。

## macOS 本地安装成功，公开分发仍受 Gatekeeper 限制

11 月的旧运行时未通过源码清单检查。在隔离目录重建后，打包前和从最终应用解包后的发布预检均通过，清单提交号与验收基准一致。后续打包仍需核对资源版本。

- DMG 校验、只读挂载、Applications 链接、复制前后文件一致性、弹出镜像及含中文和空格的安装路径均通过检查。测试使用独立目录，未覆盖在用的 0.1.8。
- 从 DMG 复制后，首次窗口出现用时 1.66 秒，运行时缓存就绪用时 5.51 秒。第二次窗口出现用时 0.81 秒，复用了缓存。两次退出码均为 0。这些单次观测不代表平均启动耗时或后台工作全部完成的时间。
- 快速退出后短暂留存的 Python 进程在复查时于 5 秒内结束。两个实例可以同时显示。诊断记录与手动最小化操作一致，已关闭多实例窗口冲突疑点。
- `codesign --verify --deep --strict` 通过。`spctl` 返回 `rejected`，退出码 3。该包使用临时签名，未完成 Developer ID 签名及 Apple 公证。

本地测试包 `HYB2 Desktop 0.1.9 arm64.dmg` 共 137,782,998 字节。其 SHA-256 为 `f35eecfa68a2057fcad8f57222a85dc38ab077b47888227dc8abbf864b6b462b`，仅用于识别本地测试包。

## 两项历史回归各通过两次，验收提交仍未复验

| 用例 | `c313e4d` 状态 | 依据 |
| --- | --- | --- |
| `PeakMemoryTests.test_peak_includes_memory_macos_does_not_keep_resident` | 通过 | 真实 macOS 上原生 arm64 和 Rosetta 均通过，已计入 Python 测试 |
| `ZikvRegression.test_windows_and_validated_pairs` | 未验证 | 两份历史日志均记录为 `ok` |
| `ZikvRegression.test_genome_wide_counts_track_hybrid_min` | 未验证 | 两份历史日志均记录为 `ok` |

2026 年 11 月 30 日的两份运行日志分别记录了两项用例的结果。下表中的总数属于各自的历史测试套件。

| 日志文件 | 用例及汇总行号 | 通过 | 失败 | 跳过 |
| --- | --- | ---: | ---: | ---: |
| `python-runtime.log` | 1573–1581 | 452 | 0 | 0 |
| `desktop-python.log` | 1620–1628 | 455 | 0 | 0 |

两份日志都早于 [12 月 9 日对测试文件的修改](https://github.com/Vicky-0256/hyb2/commit/509c20d)。6 份历史文件的 SHA-256 与 11 月 30 日记录一致，但未找到 `c313e4d` 实际执行这两个方法的记录。Windows 和 Eddie 各记录一次类级跳过，macOS 独立测试通过数仍为 221。

## 发布前仍需补齐分发验证与历史记录

- [x] 核对 Windows 与 Eddie 原始日志，补录分平台统计、17 项修复对照表和五项三端导出记录。
- [ ] 对拟分发的 macOS 包完成 Developer ID 签名、Apple 公证和票据装订，重新验证 Gatekeeper。在干净环境验证带下载隔离标记的首次打开、Finder 拖拽安装和升级。
- [ ] 在取得对应版本的可审阅结果前，保留两项历史回归的未验证状态。若宣称支持 Intel Mac 原生运行，另补实机验收。
