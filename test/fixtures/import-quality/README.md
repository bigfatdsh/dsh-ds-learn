# import-quality 导入解析回归夹具

本目录全部为**小型合成数据**，不含真实个人信息，也不依赖真实 AI、GUI 或数据库；仅用于导入解析回归测试。所有夹具均小于 200KB。

## 文件与覆盖场景

| 文件 | 覆盖场景 |
| --- | --- |
| `table-multiselect.docx` | 1 个真实 Word 表格（7 列：题号、题干、选项A–D、正确答案；表头 + 7 题）：多选答案 `A、C`、`BD`、跨行 `A、`+`C`（同一单元格两个段落）；1 道「（多选）但只有单答案 A」的故意冲突题（表格第 4 题）；判断题、填空题、简答题各 1 道；另有 3 道普通段落题（单选、多选、判断）及文末集中答案区「参考答案：8.B 9.AC 10.对」。当前线性提取只按 `w:t`/`w:p` 产出文本，会丢失表格行列边界；第 4 题必须报冲突，不能进入 ready。 |
| `android-content.bin` | 与 `table-multiselect.docx` **逐字节相同**，文件名故意使用占位扩展名 `.bin`（模拟 Android content:// 无可靠扩展名），用于内容魔数/结构识别。 |
| `question-bank.xlsx` | 2 个 sheet：`题目表`（题号、题型、题干、选项A–D、答案，含多选答案 `AC`、`B、D`）与 `答案区`（题号、答案，与题目表一致，共 6 题）。 |
| `questions-gbk.txt` | GB18030 编码中文题 4 道，含「多选题」「正确答案」、`A、C`；不是合法 UTF-8，可用于编码探测。 |
| `questions-utf16le.txt` | `FF FE` BOM + UTF-16LE 中文题 3 道，含「多选题」「正确答案」。 |
| `questions-utf8-bom.txt` | `EF BB BF` BOM + UTF-8 中文题 3 道，含「多选题」「正确答案」。 |
| `windows-answer-key.txt` | UTF-8 + Windows CRLF 逐行答案（对应 `table-multiselect.docx` 第 1–10 题），无孤立 CR/LF。 |
| `two-column.pdf` | 可选生成的最小**文字型**两栏 PDF（ASCII/Helvetica、未压缩内容流、1 页、无位图；左栏 x=50、右栏 x=330），用于两栏文字坐标/阅读顺序回归；由生成脚本内的最小 PDF 写入器生成。 |
| `generate-fixtures.py` | 可重复生成上述夹具（生成时使用 `python-docx` 与 `openpyxl`；测试运行时不依赖 Python）。 |

现有 `test/fixtures/sample.pdf`（1 页单栏英文题）通过相对路径 `../sample.pdf` **引用**，没有复制进本目录；测试只校验其存在且为 PDF。

## 校验

在仓库根目录运行：

```bash
node --test test/import-quality-fixtures.test.mjs
```

测试只使用 Node 内置模块（`node:fs`、`node:path`、`node:url`、`node:zlib` 与 `TextDecoder`），不调用 Python、不导入尚未完成的 `src/` 源码。DOCX/XLSX 的 ZIP 条目由测试内的最小中央目录读取器解压（支持 stored/deflated），再校验 `word/document.xml`、`xl/workbook.xml`、各 sheet XML 的结构与关键中文串。

## 重新生成

```bash
python3 test/fixtures/import-quality/generate-fixtures.py
```

生成脚本只写入本目录，内容全部为合成题目；重新生成后请再运行上面的 Node 测试。
