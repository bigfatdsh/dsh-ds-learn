#!/usr/bin/env python3
"""Regenerate the small synthetic import-quality fixtures.

All content is synthetic and contains no real personal data. This script is a
fixture-generation helper only: the committed Node test never invokes Python.

Requirements for generation: Python 3.10+ with python-docx and openpyxl.
Usage (from the repository root):
    python3 test/fixtures/import-quality/generate-fixtures.py
"""

from __future__ import annotations

import shutil
from pathlib import Path

from docx import Document
from docx.enum.section import WD_ORIENT
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Inches, Pt
from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

HERE = Path(__file__).resolve().parent

DOCX_TITLE = '导入质量回归练习（合成夹具）'
DOCX_TABLE_HEADER = ['题号', '题干', '选项A', '选项B', '选项C', '选项D', '正确答案']
DOCX_TABLE_ROWS = [
    ['1', '（多选）下列属于输入设备的是（ ）', '键盘', '显示器', '鼠标', '打印机', 'A、C'],
    ['2', '（多选）下列属于输出设备的有（ ）', '键盘', '显示器', '鼠标', '打印机', 'BD'],
    ['3', '（多选）下列属于存储设备的有（ ）', '硬盘', '显示器', 'U盘', '键盘', 'A、\nC'],
    ['4', '（多选）下列属于输出设备的是（ ）', '显示器', '键盘', '鼠标', '摄像头', 'A'],
    ['5', '（判断）计算机内部采用二进制表示数据。', '正确', '错误', '—', '—', '对'],
    ['6', '（填空）一个字节（Byte）等于 ____ 个二进制位（bit）。', '—', '—', '—', '—', '8'],
    ['7', '（简答）请简述输入设备与输出设备的主要区别，并各举一例。', '—', '—', '—', '—',
     '输入设备负责把外部信息送入计算机，例如键盘；输出设备负责把计算机的处理结果呈现给使用者，例如显示器。'],
]
DOCX_PARAGRAPH_QUESTIONS = [
    ('8.（单选）下列属于输入设备的是（ ）', ['A. 显示器', 'B. 扫描仪', 'C. 打印机', 'D. 音箱']),
    ('9.（多选）下列属于输出设备的有（ ）', ['A. 音箱', 'B. 键盘', 'C. 显示器', 'D. 扫描仪']),
    ('10.（判断）在计算机中，1 KB 通常等于 1024 字节。', []),
]
DOCX_ANSWER_KEY = '参考答案：8.B 9.AC 10.对'

QUESTION_HEADER = ['题号', '题型', '题干', '选项A', '选项B', '选项C', '选项D', '答案']
QUESTION_ROWS = [
    [1, '单选题', '下列属于输入设备的是（ ）', '显示器', '键盘', '打印机', '音箱', 'B'],
    [2, '多选题', '下列属于输出设备的有（ ）', '显示器', '键盘', '打印机', '鼠标', 'AC'],
    [3, '多选题', '下列属于存储设备的有（ ）', '显示器', '硬盘', '键盘', 'U盘', 'B、D'],
    [4, '判断题', '计算机内部采用二进制表示数据。', '正确', '错误', '—', '—', '对'],
    [5, '填空题', '一个字节等于 ____ 个二进制位。', '—', '—', '—', '—', '8'],
    [6, '简答题', '请列举两种输入设备并说明其用途。', '—', '—', '—', '—',
     '键盘用于输入文字，鼠标用于定位和选择。'],
]

GBK_LINES = [
    '导入质量回归题（GB18030 合成夹具）',
    '说明：以下题目均为合成内容，仅用于编码识别测试。',
    '',
    '1. 单选题',
    '下列属于输入设备的是（ ）',
    'A. 显示器',
    'B. 键盘',
    'C. 打印机',
    'D. 音箱',
    '正确答案：B',
    '',
    '2. 多选题',
    '下列属于输出设备的有（ ）',
    'A. 音箱',
    'B. 键盘',
    'C. 显示器',
    'D. 扫描仪',
    '正确答案：AC',
    '',
    '3. 判断题',
    '计算机内部采用二进制表示数据。',
    '正确答案：对',
    '',
    '4. 多选题',
    '下列属于存储设备的有（ ）',
    'A. 硬盘',
    'B. 显示器',
    'C. U盘',
    'D. 鼠标',
    '正确答案：A、C',
]

UTF16LE_LINES = [
    'UTF-16LE 编码题（BOM 合成夹具）',
    '说明：本文件以 FF FE BOM 与 UTF-16LE 保存，仅用于编码识别测试。',
    '',
    '1. 单选题',
    '下列属于输出设备的是（ ）',
    'A. 键盘',
    'B. 鼠标',
    'C. 显示器',
    'D. 摄像头',
    '正确答案：C',
    '',
    '2. 多选题',
    '下列属于存储设备的有（ ）',
    'A. 硬盘',
    'B. 显示器',
    'C. U盘',
    'D. 键盘',
    '正确答案：A、C',
    '',
    '3. 判断题',
    '一个字节由 8 个二进制位组成。',
    '正确答案：对',
]

UTF8_BOM_LINES = [
    'UTF-8 BOM 编码题（合成夹具）',
    '说明：本文件以 EF BB BF BOM 与 UTF-8 保存，仅用于编码识别测试。',
    '',
    '1. 多选题',
    '下列属于输入设备的有（ ）',
    'A. 扫描仪',
    'B. 键盘',
    'C. 打印机',
    'D. 鼠标',
    '正确答案：ABD',
    '',
    '2. 单选题',
    '下列属于输出设备的是（ ）',
    'A. 鼠标',
    'B. 音箱',
    'C. 摄像头',
    'D. 扫描仪',
    '正确答案：B',
    '',
    '3. 填空题',
    '一个字节等于 ____ 个二进制位。',
    '正确答案：8',
]

WINDOWS_KEY_LINES = [
    '参考答案（Windows CRLF 合成夹具）',
    '1.A、C',
    '2.BD',
    '3.AC',
    '4.A',
    '5.对',
    '6.8',
    '7.略',
    '8.B',
    '9.AC',
    '10.对',
]


def write_table_docx(path: Path) -> None:
    """Write a landscape DOCX whose first seven questions live in one 7-column table."""
    doc = Document()
    props = doc.core_properties
    props.title = DOCX_TITLE
    props.subject = 'Synthetic import-quality regression fixture'
    props.author = 'dsh-ds-learn fixtures'
    props.last_modified_by = 'dsh-ds-learn fixtures'
    props.comments = 'Small synthetic fixture for import parser regression tests. No real personal data.'

    normal = doc.styles['Normal']
    normal.font.name = 'Arial'
    normal.font.size = Pt(10.5)
    normal.element.rPr.rFonts.set(qn('w:eastAsia'), 'SimSun')

    section = doc.sections[0]
    section.orientation = WD_ORIENT.LANDSCAPE
    section.page_width = Inches(11)
    section.page_height = Inches(8.5)
    section.left_margin = Inches(0.6)
    section.right_margin = Inches(0.6)
    section.top_margin = Inches(0.6)
    section.bottom_margin = Inches(0.6)

    doc.add_heading(DOCX_TITLE, level=0)
    doc.add_paragraph('说明：本文件全部为合成题目，不含真实个人信息，仅用于导入解析回归测试。')
    doc.add_heading('一、表格题（题干、选项与答案均在 Word 表格中）', level=1)

    table = doc.add_table(rows=1, cols=len(DOCX_TABLE_HEADER))
    table.style = 'Table Grid'
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    for index, text in enumerate(DOCX_TABLE_HEADER):
        cell = table.rows[0].cells[index]
        cell.text = text
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
        for paragraph in cell.paragraphs:
            paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER
            for run in paragraph.runs:
                run.font.bold = True

    for values in DOCX_TABLE_ROWS:
        cells = table.add_row().cells
        for index, value in enumerate(values):
            cell = cells[index]
            lines = value.split('\n')
            cell.text = lines[0]
            for line in lines[1:]:
                cell.add_paragraph(line)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER

    widths = [Inches(0.55), Inches(2.15), Inches(0.8), Inches(0.8), Inches(0.8), Inches(0.8), Inches(2.6)]
    for row in table.rows:
        for index, cell in enumerate(row.cells):
            cell.width = widths[index]
    for index, column in enumerate(table.columns):
        column.width = widths[index]

    doc.add_heading('二、普通段落题', level=1)
    for stem, options in DOCX_PARAGRAPH_QUESTIONS:
        paragraph = doc.add_paragraph(stem)
        paragraph.paragraph_format.space_before = Pt(6)
        for option in options:
            doc.add_paragraph(option)

    doc.add_heading('三、文末集中答案区', level=1)
    doc.add_paragraph(DOCX_ANSWER_KEY)
    doc.save(path)


def write_question_bank_xlsx(path: Path) -> None:
    """Write a two-sheet workbook: 题目表 and 答案区."""
    workbook = Workbook()
    workbook.properties.creator = 'dsh-ds-learn fixtures'
    workbook.properties.title = '导入质量回归题库（合成夹具）'
    workbook.properties.description = 'Synthetic fixture for import parser regression tests. No real personal data.'

    questions = workbook.active
    questions.title = '题目表'
    questions.append(QUESTION_HEADER)
    for row in QUESTION_ROWS:
        questions.append(row)

    answers = workbook.create_sheet('答案区')
    answers.append(['题号', '答案'])
    for row in QUESTION_ROWS:
        answers.append([row[0], row[7]])

    header_fill = PatternFill('solid', fgColor='DCE6F1')
    thin = Side(style='thin', color='BFBFBF')
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    def style_sheet(sheet, widths):
        for cell in sheet[1]:
            cell.font = Font(bold=True)
            cell.fill = header_fill
            cell.alignment = Alignment(horizontal='center', vertical='center')
        for row in sheet.iter_rows():
            for cell in row:
                cell.border = border
                if cell.row > 1:
                    cell.alignment = Alignment(vertical='top', wrap_text=True)
        for index, width in enumerate(widths, 1):
            sheet.column_dimensions[get_column_letter(index)].width = width
        sheet.freeze_panes = 'A2'

    style_sheet(questions, [6, 10, 34, 14, 14, 14, 14, 36])
    style_sheet(answers, [6, 40])
    workbook.save(path)


def write_text_fixtures() -> None:
    def lines(items: list[str]) -> str:
        return '\n'.join(items) + '\n'

    (HERE / 'questions-gbk.txt').write_bytes(lines(GBK_LINES).encode('gb18030'))
    (HERE / 'questions-utf16le.txt').write_bytes(b'\xff\xfe' + lines(UTF16LE_LINES).encode('utf-16-le'))
    (HERE / 'questions-utf8-bom.txt').write_bytes(b'\xef\xbb\xbf' + lines(UTF8_BOM_LINES).encode('utf-8'))
    (HERE / 'windows-answer-key.txt').write_bytes(('\r\n'.join(WINDOWS_KEY_LINES) + '\r\n').encode('utf-8'))


def write_two_column_pdf(path: Path) -> None:
    """Write a tiny text-based PDF with Helvetica text blocks in two columns.

    The content stream is intentionally uncompressed and ASCII-only so the Node
    test can verify column coordinates without a PDF library. No raster images
    are used; the two columns are independent text blocks at x=50 and x=330.
    """
    blocks: list[tuple[int, int, str, int, str]] = []

    def add(x: int, y: int, text: str, font: str = 'F1', size: int = 10) -> None:
        if any(ord(ch) < 32 or ord(ch) > 126 for ch in text):
            raise ValueError(f'PDF fixture text must be printable ASCII: {text!r}')
        if any(ch in text for ch in '()\\'):
            raise ValueError(f'PDF fixture text must not contain PDF string delimiters: {text!r}')
        blocks.append((x, y, font, size, text))

    add(50, 752, 'Two-column text PDF - synthetic fixture', 'F2', 15)
    add(50, 732, 'For text-extraction reading-order regression only. No real personal data.', 'F1', 10)

    left_column = [
        (696, 'LEFT COLUMN', 'F2', 12),
        (672, '1. Which device is an input device?', 'F1', 10),
        (654, 'A. Monitor   B. Keyboard   C. Printer   D. Speaker', 'F1', 10),
        (636, 'Correct answer: B', 'F1', 10),
        (606, '2. Which device is an output device?', 'F1', 10),
        (588, 'A. Keyboard   B. Mouse   C. Monitor   D. Scanner', 'F1', 10),
        (570, 'Correct answer: C', 'F1', 10),
        (540, '3. True or false: a byte has 8 bits.', 'F1', 10),
        (522, 'Correct answer: True', 'F1', 10),
    ]
    right_column = [
        (696, 'RIGHT COLUMN', 'F2', 12),
        (672, '4. Which one is a storage device?', 'F1', 10),
        (654, 'A. Monitor   B. Mouse   C. Hard disk   D. Scanner', 'F1', 10),
        (636, 'Correct answer: C', 'F1', 10),
        (606, '5. Which one is an input device?', 'F1', 10),
        (588, 'A. Printer   B. Microphone   C. Monitor   D. Speaker', 'F1', 10),
        (570, 'Correct answer: B', 'F1', 10),
        (540, '6. Which one is an output device?', 'F1', 10),
        (522, 'A. Keyboard   B. Scanner   C. Mouse   D. Printer', 'F1', 10),
        (504, 'Correct answer: D', 'F1', 10),
    ]
    for x, column in ((50, left_column), (330, right_column)):
        for y, text, font, size in column:
            add(x, y, text, font, size)
    add(50, 72, 'Synthetic fixture generated for dsh-ds-learn import-quality tests.', 'F1', 9)

    content = ('\n'.join(
        f'BT /{font} {size} Tf {x} {y} Td ({text}) Tj ET' for x, y, font, size, text in blocks
    ) + '\n').encode('ascii')
    objects = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] '
        b'/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
        b'<< /Length ' + str(len(content)).encode('ascii') + b' >>\nstream\n' + content + b'endstream',
    ]

    out = bytearray(b'%PDF-1.4\n%\xe2\xe3\xcf\xd3\n')
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f'{number} 0 obj\n'.encode('ascii') + body + b'\nendobj\n'
    xref_offset = len(out)
    out += f'xref\n0 {len(objects) + 1}\n'.encode('ascii')
    out += b'0000000000 65535 f \n'
    for offset in offsets:
        out += f'{offset:010d} 00000 n \n'.encode('ascii')
    out += (f'trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n'
            f'startxref\n{xref_offset}\n%%EOF\n').encode('ascii')
    path.write_bytes(out)


def main() -> None:
    docx_path = HERE / 'table-multiselect.docx'
    write_table_docx(docx_path)
    shutil.copyfile(docx_path, HERE / 'android-content.bin')
    write_question_bank_xlsx(HERE / 'question-bank.xlsx')
    write_text_fixtures()
    write_two_column_pdf(HERE / 'two-column.pdf')
    for name in (
        'table-multiselect.docx',
        'android-content.bin',
        'question-bank.xlsx',
        'questions-gbk.txt',
        'questions-utf16le.txt',
        'questions-utf8-bom.txt',
        'windows-answer-key.txt',
        'two-column.pdf',
    ):
        path = HERE / name
        print(f'{name}: {path.stat().st_size} bytes')


if __name__ == '__main__':
    main()
