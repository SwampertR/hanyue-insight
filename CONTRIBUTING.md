# 参与贡献 · Contributing to Hanyue Insight

感谢关注并参与 **越界问数（Hanyue Insight）**！无论是修复 Bug、补充金融指标语义规则、增强 SQL 安全护栏，还是完善文档，我们都非常欢迎。

## 本地验证流程

在提交 Pull Request 之前，请确保本地通过以下两项离线检查（无需私有数据库或 LLM Key）：

```bash
# 1. 运行离线黄金金融基准与安全护栏评测（自动更新 eval/BENCHMARK_REPORT.md）
python eval/run_benchmark.py

# 2. 运行核心编译器、SQL 沙箱与 PII 脱敏单元测试
python -m unittest discover -s tests -v
```

## 分支与提交规范

请遵循 [Conventional Commits](https://www.conventionalcommits.org/) 规范：

- `feat(scope): ...` — 新增功能（如 `feat(chatbi)`、`feat(rag)`、`feat(web)`）
- `fix(scope): ...` — 缺陷修复或安全加固（如 `fix(security)`）
- `test(eval): ...` — 评测用例与单元测试补充
- `docs: ...` — 文档与示例更新
- `ci: ...` — GitHub Actions 与构建配置更新

## 安全红线

- **严禁提交** `.env`、真实 API Key、数据库密码、私钥文件或包含生产数据的 `.sqlite3/.sql` 文件。
- 所有新增配置项必须通过环境变量读取，并同步在 `.env.example` 中补充脱敏占位符。
