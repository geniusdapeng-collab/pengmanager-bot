# Pinned DeepSeek-V4.1 Flash 1214 tokenizer

The historical path `deepseek-v4-tokenizer.json` contains the unmodified official 1214 tokenizer, byte-identical to the 1017 tokenizer. The asset and public prompt recipe come from the same upstream revision.

- Model revision `1589ebaad349c28fa53ee02584ff0b48c1728522`
- [Official tokenizer](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/resolve/1589ebaad349c28fa53ee02584ff0b48c1728522/tokenizer.json), SHA-256 `c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b`
- [Official encoding reference](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214/blob/1589ebaad349c28fa53ee02584ff0b48c1728522/encoding/encoding.py), SHA-256 `bd194ea0bb5f65f0ceb16d9c7264edcc78e7abfee39b3722d943813626c5487f`
- [MIT license](deepseek-v4.1-1214.LICENSE)

The shared planner tokenizes the public chat prompt and accounts for the documented maximum of 1,024 tokens per image. It separately records the HTTP body byte count and a conservative hosted framing allowance. The hosted API's returned usage is authoritative. [DeepSeek token usage](https://api-docs.deepseek.com/quick_start/token_usage/) · [DeepSeek vision limits](https://api-docs.deepseek.com/guides/vision/)
