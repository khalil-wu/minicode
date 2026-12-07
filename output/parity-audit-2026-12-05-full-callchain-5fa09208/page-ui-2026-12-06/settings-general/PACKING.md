# 证据压缩与复跑

四份超过 1 MiB 的原始 JSON 无损 gzip 交付。原始字节内容不改写、不删字段；`compressed-evidence.json` 同时记录原始文件 SHA-256、gzip SHA-256 和解压后 SHA-256，原始 SHA 与解压 SHA 必须相同。参考 PNG 和其他原图不再压缩或重编码。

`DELIVERY_FILES.txt` 是精确交付清单，`SHA256SUMS` 仅校验清单中的交付文件（不含其自身）。下面四个大 JSON 只留本地、不能重复提交：

- `general-result.json`
- `details/general-result.json`
- `current-recheck/general-result.json`
- `interaction-validation/interaction-result.json`

采集脚本仍先写原始 JSON，不自动重跑或改变产品行为。需要重新采集时，运行对应脚本，随后运行本目录的 `python3 pack-evidence.py` 更新 gzip、交付清单与 hash；本次压缩过程没有重跑 UI。

`summarize-general.py` 优先读取本地原始 JSON；在仅有交付文件的 checkout 中自动解压 `.json.gz`。其他摘要已作为普通小 JSON 保留，完整测量可通过 Python 的 `gzip.decompress` 后交给 `json.loads`，无需手工展开文件。

交付目录重新运行 `pack-evidence.py` 时也支持仅存在 gzip 的状态，按解压结果重建校验记录。原始 capture JSON 的字节与已保存截图证据保持不变。
