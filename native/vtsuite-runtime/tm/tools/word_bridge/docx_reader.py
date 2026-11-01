from __future__ import annotations

import base64
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

from docx import Document
from docx.document import Document as DocumentObject
from docx.table import Table
from docx.text.paragraph import Paragraph
from docx.oxml.table import CT_Tbl
from docx.oxml.text.paragraph import CT_P


_SYMBOL_SOURCE_PREFIX = "VTMS_SOURCE:"


@dataclass(frozen=True)
class DocumentBlock:
    kind: str
    index: int
    value: Paragraph | Table


def normalized_text(value: str) -> str:
    return " ".join(value.replace("\u3000", " ").split()).strip()


def read_blocks(path: str | Path) -> tuple[DocumentObject, list[DocumentBlock]]:
    document = Document(str(path))
    blocks: list[DocumentBlock] = []
    paragraph_index = 0
    table_index = 0
    for child in document.element.body.iterchildren():
        if isinstance(child, CT_P):
            blocks.append(DocumentBlock("paragraph", paragraph_index,
                                        Paragraph(child, document)))
            paragraph_index += 1
        elif isinstance(child, CT_Tbl):
            blocks.append(DocumentBlock("table", table_index, Table(child, document)))
            table_index += 1
    return document, blocks


def table_rows(table: Table) -> Iterator[list[str]]:
    for row in table.rows:
        yield [_cell_text(cell) for cell in row.cells]


def _cell_text(cell: object) -> str:
    for paragraph in cell.paragraphs:
        for run in paragraph.runs:
            if run.font.hidden and run.text.startswith(_SYMBOL_SOURCE_PREFIX):
                encoded = run.text[len(_SYMBOL_SOURCE_PREFIX):]
                try:
                    return base64.urlsafe_b64decode(encoded.encode("ascii")).decode("utf-8")
                except (ValueError, UnicodeDecodeError):
                    pass
    return normalized_text(cell.text)
