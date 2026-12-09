# YesAPI Model Catalog

YesAPI 客户端用的**模型思考强度（reasoning effort）档位清单**。

上游 `/v1/models` 只返回 `id / type / display_name`，**不返回推理能力**；
客户端又读不到 DSH 安装包内的模型目录。所以档位只能"抄一份"下来。
放在这里，客户端首次配置时拉取，**调整档位就不必重新编译客户端**。

## 文件

| 文件 | 说明 |
| --- | --- |
| `catalog/catalog.json` | 档位主表（约 58 KB），客户端运行时读取 |
| `catalog/conflicts.json` | 两个数据源对同一模型档位不一致的记录，供人工复核 |

## 数据来源

| 来源 | 用途 | 链接 |
| --- | --- | --- |
| OpenRouter | `reasoning.supported_efforts` —— 兼容网关实际接受的字面量，**优先采信** | https://openrouter.ai/api/v1/models |
| models.dev | `reasoning_options[].values` + `canonical_model_id`，补齐与归并 | https://models.dev/api.json |

两份上游数据都会**持续变化**。本仓库由脚本自动生成，不要手改。

## catalog.json 结构

```jsonc
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-09T04:49:00.000Z",
  "sources": ["openrouter", "models.dev"],
  "stats": { "models": 711, "nonReasoning": 706, "conflicts": 2 },
  "models": {
    "openai-gpt-5":          ["minimal", "low", "medium", "high"],
    "openai-gpt-5-pro":      ["high"],
    "anthropic-claude-opus-4-7": ["low", "medium", "high", "xhigh", "max"],
    "deepseek-deepseek-v4-pro":  ["off", "low", "high", "xhigh", "max"]
  },
  "nonReasoning": ["openai-text-embedding-3-large"]
}
```

### 约定

* **`models` 的 key 是归一化 id**，不是原始模型名。客户端查表前必须做同样的归一化：

  1. 小写、去空白
  2. `.` `_` `/` 空格 → `-`
  3. 去尾部日期 `-20250716`、`-2025-07-16`、`-0716`
  4. 去掉尾部 4 位年份
  5. 折叠连续 `-`、去首尾 `-`

  例：`openai/gpt-5.4-2025-07-16` → `openai-gpt-5-4`

  刻意**不删** `-thinking` / `-reasoning` / `-pro` 等后缀 —— 它们是能力信号。

* **`value` 是档位数组**，按升级顺序：`minimal < low < medium < high < xhigh < max`，
  `off`（若有）排在最前。

* **wire 值恒等于档位名**。两源都如此，所以不单独存映射：
  档位 `low` 就发 `reasoning_effort: "low"`。

* **`off` = 允许关闭思考**，发请求时**不带** `reasoning_effort` 参数。
  源里的 `none` / `disabled` 等词一并归一到 `off`。

* **`nonReasoning`** = 两个源都明确 `reasoning: false` 的模型。
  客户端可据此**不显示**思考强度菜单。

* 一个模型**不在** `models` 也不在 `nonReasoning` → 未知，
  客户端应沿用本地目录判断，**不要瞎猜档位**。

## 匹配顺序（客户端实现参考）

1. 原始 id 精确匹配
2. 归一化 id 精确匹配
3. 去 provider 前缀后再匹配（`openai-gpt-5` → `gpt-5`）
4. 命中 `nonReasoning` → 明确无菜单
5. 都不命中 → 交给本地/内置目录兜底

## 重新生成

```bash
# 需要联网；默认复用 /tmp 缓存，加 --fetch 强制重下
node tools/build-catalog.cjs --fetch
```

生成后提交 `catalog/catalog.json`（`conflicts.json` 供人看，可一起提交）。

## 更新节奏

* 上游出现新模型时手动重跑；
* 或按需在 GitHub Actions 里定期重跑并提 PR。

## License

数据来自 OpenRouter 与 models.dev 的公开接口，仅作元数据镜像。
