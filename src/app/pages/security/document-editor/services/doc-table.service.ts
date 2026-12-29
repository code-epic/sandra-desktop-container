import { Injectable } from '@angular/core';
import { TableStylePreset } from '../models/document-model';

interface VirtualCellSlot {
  cell: HTMLTableCellElement;
  originRow: number;
  originCol: number;
  isOrigin: boolean;
}

@Injectable({ providedIn: 'root' })
export class DocTableService {

  createTableHtml(rows: number, cols: number, preset: TableStylePreset = 'institutional'): string {
    const rCount = Math.max(1, Math.min(20, rows));
    const cCount = Math.max(1, Math.min(10, cols));
    const colWidth = (100 / cCount).toFixed(1);

    const headerStyle =
      preset === 'institutional'
        ? 'border: 1px solid #334155; padding: 8px 11px; background-color: #1e293b; color: #ffffff; text-align: left; font-weight: 700;'
        : preset === 'minimal'
          ? 'border-bottom: 2px solid #0f172a; padding: 8px 10px; background-color: transparent; color: #0f172a; text-align: left; font-weight: 700;'
          : 'border: 1px solid #94a3b8; padding: 8px 10px; background-color: #f1f5f9; color: #0f172a; text-align: left; font-weight: 700;';

    let theadHtml = '<thead><tr>';
    for (let c = 0; c < cCount; c++) {
      theadHtml += `<th style="width: ${colWidth}%; ${headerStyle}">Encabezado ${c + 1}</th>`;
    }
    theadHtml += '</tr></thead>';

    let tbodyHtml = '<tbody>';
    for (let r = 1; r < rCount; r++) {
      const rowBg = preset === 'zebra' && r % 2 === 0 ? 'background-color: #f8fafc;' : '';
      const cellBorder =
        preset === 'minimal'
          ? 'border-bottom: 1px solid #e2e8f0;'
          : 'border: 1px solid #cbd5e1;';
      tbodyHtml += '<tr>';
      for (let c = 0; c < cCount; c++) {
        tbodyHtml += `<td style="${cellBorder} padding: 7px 11px; ${rowBg}"><br></td>`;
      }
      tbodyHtml += '</tr>';
    }
    if (rCount === 1) {
      tbodyHtml += '<tr>';
      for (let c = 0; c < cCount; c++) {
        tbodyHtml += `<td style="border: 1px solid #cbd5e1; padding: 7px 11px;"><br></td>`;
      }
      tbodyHtml += '</tr>';
    }
    tbodyHtml += '</tbody>';

    return `<table class="sdc-styled-table sdc-table-${preset}" style="width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 13px;">${theadHtml}${tbodyHtml}</table><p><br></p>`;
  }

  /**
   * Construye una matriz 2D virtual que resuelve exactamente cualquier combinación de colspan y rowspan.
   * Garantiza que plantillas institucionales como PUNTO_CUENTA (<td colspan="3">) jamás se corrompan.
   */
  private buildVirtualMatrix(table: HTMLTableElement): {
    matrix: (VirtualCellSlot | null)[][];
    rows: HTMLTableRowElement[];
    colCount: number;
  } {
    const rows = Array.from(table.rows);
    const matrix: (VirtualCellSlot | null)[][] = rows.map(() => []);
    let maxCols = 0;

    for (let r = 0; r < rows.length; r++) {
      const tr = rows[r];
      let cCursor = 0;

      for (const cell of Array.from(tr.cells)) {
        while (matrix[r][cCursor]) {
          cCursor++;
        }
        const colspan = Math.max(1, cell.colSpan || 1);
        const rowspan = Math.max(1, cell.rowSpan || 1);

        for (let dr = 0; dr < rowspan; dr++) {
          const targetRow = r + dr;
          if (targetRow >= rows.length) break;
          for (let dc = 0; dc < colspan; dc++) {
            const targetCol = cCursor + dc;
            matrix[targetRow][targetCol] = {
              cell,
              originRow: r,
              originCol: cCursor,
              isOrigin: dr === 0 && dc === 0,
            };
            maxCols = Math.max(maxCols, targetCol + 1);
          }
        }
        cCursor += colspan;
      }
    }

    return { matrix, rows, colCount: maxCols };
  }

  private locateCell(
    matrix: (VirtualCellSlot | null)[][],
    target: HTMLTableCellElement
  ): { row: number; col: number } | null {
    for (let r = 0; r < matrix.length; r++) {
      for (let c = 0; c < matrix[r].length; c++) {
        const slot = matrix[r][c];
        if (slot && slot.cell === target && slot.isOrigin) {
          return { row: r, col: c };
        }
      }
    }
    return null;
  }

  insertRow(anchorCell: HTMLTableCellElement, position: 'above' | 'below'): void {
    const table = anchorCell.closest('table') as HTMLTableElement | null;
    if (!table) return;
    const { matrix, rows, colCount } = this.buildVirtualMatrix(table);
    const loc = this.locateCell(matrix, anchorCell);
    if (!loc) return;

    const spanRows = Math.max(1, anchorCell.rowSpan || 1);
    const insertRowIdx = position === 'above' ? loc.row : loc.row + spanRows;
    const refRowIdx = Math.min(rows.length - 1, Math.max(0, position === 'above' ? loc.row : loc.row + spanRows - 1));
    const refRow = rows[refRowIdx];

    const parentSection = (refRow.parentElement as HTMLTableSectionElement | HTMLTableElement) || table;
    const localIdx = Array.from(parentSection.querySelectorAll(':scope > tr')).indexOf(refRow);
    const newRow = (parentSection as HTMLTableSectionElement).insertRow(
      position === 'above' ? Math.max(0, localIdx) : localIdx + 1
    );

    // Incrementar rowspan de celdas que atraviesan la frontera de inserción
    const incremented = new Set<HTMLTableCellElement>();
    let c = 0;
    while (c < colCount) {
      const slotAbove = insertRowIdx > 0 ? matrix[insertRowIdx - 1]?.[c] : null;
      const slotAt = insertRowIdx < matrix.length ? matrix[insertRowIdx]?.[c] : null;

      if (slotAbove && slotAt && slotAbove.cell === slotAt.cell) {
        if (!incremented.has(slotAbove.cell)) {
          slotAbove.cell.rowSpan = (slotAbove.cell.rowSpan || 1) + 1;
          incremented.add(slotAbove.cell);
        }
        c++;
        continue;
      }

      // Clonar estructura visual (colspan y bordes) de la fila de referencia sin copiar datos viejos
      const refSlot = matrix[refRowIdx]?.[c];
      const td = document.createElement('td');
      const refStyle = refSlot?.cell.getAttribute('style') || 'border: 1px solid #cbd5e1; padding: 7px 11px;';
      td.setAttribute('style', refStyle);
      if (refSlot?.cell.tagName === 'TH') {
        td.style.backgroundColor = '';
        td.style.color = '#0f172a';
        td.style.fontWeight = '400';
      }
      const span = refSlot && refSlot.isOrigin ? Math.max(1, refSlot.cell.colSpan || 1) : 1;
      if (span > 1) td.colSpan = span;
      td.innerHTML = '<br>';
      newRow.appendChild(td);
      c += span;
    }
  }

  insertColumn(anchorCell: HTMLTableCellElement, position: 'left' | 'right'): void {
    const table = anchorCell.closest('table') as HTMLTableElement | null;
    if (!table) return;
    const { matrix, rows, colCount } = this.buildVirtualMatrix(table);
    const loc = this.locateCell(matrix, anchorCell);
    if (!loc) return;

    const spanCols = Math.max(1, anchorCell.colSpan || 1);
    const insertColIdx = position === 'left' ? loc.col : loc.col + spanCols;
    const expandedCells = new Set<HTMLTableCellElement>();

    for (let r = 0; r < rows.length; r++) {
      const tr = rows[r];
      const leftSlot = insertColIdx > 0 ? matrix[r]?.[insertColIdx - 1] : null;
      const rightSlot = insertColIdx < colCount ? matrix[r]?.[insertColIdx] : null;

      // Si una celda con colspan (ej. cabecera <td colspan="3"> de PUNTO_CUENTA) cruza esta columna,
      // simplemente incrementamos su colspan en 1 manteniendo la plantilla perfecta.
      if (leftSlot && rightSlot && leftSlot.cell === rightSlot.cell) {
        if (!expandedCells.has(leftSlot.cell)) {
          leftSlot.cell.colSpan = (leftSlot.cell.colSpan || 1) + 1;
          expandedCells.add(leftSlot.cell);
        }
        continue;
      }

      const refSlot = position === 'left' ? rightSlot : leftSlot;
      if (refSlot && refSlot.originRow !== r) {
        // Esta fila está cubierta por un rowspan iniciado arriba; la celda nueva debe tener el mismo rowspan
        continue;
      }

      const isHeaderRow = tr.parentElement?.tagName === 'THEAD' || (r === 0 && tr.querySelector('th'));
      const newCell = document.createElement(isHeaderRow ? 'th' : 'td');
      const baseStyle = refSlot?.cell.getAttribute('style') || 'border: 1px solid #cbd5e1; padding: 7px 11px;';
      newCell.setAttribute('style', baseStyle);
      newCell.style.removeProperty('width');
      if (refSlot && (refSlot.cell.rowSpan || 1) > 1) {
        newCell.rowSpan = refSlot.cell.rowSpan;
      }
      newCell.innerHTML = isHeaderRow ? 'Columna' : '<br>';

      if (rightSlot && rightSlot.cell.parentElement === tr) {
        tr.insertBefore(newCell, rightSlot.cell);
      } else {
        tr.appendChild(newCell);
      }
    }
  }

  deleteRow(anchorCell: HTMLTableCellElement): void {
    const table = anchorCell.closest('table') as HTMLTableElement | null;
    const row = anchorCell.closest('tr') as HTMLTableRowElement | null;
    if (!table || !row) return;
    if (table.rows.length <= 1) {
      table.remove();
      return;
    }

    const { matrix } = this.buildVirtualMatrix(table);
    const loc = this.locateCell(matrix, anchorCell);
    if (loc) {
      const handled = new Set<HTMLTableCellElement>();
      for (const slot of matrix[loc.row]) {
        if (!slot || handled.has(slot.cell)) continue;
        handled.add(slot.cell);
        if (slot.originRow < loc.row && (slot.cell.rowSpan || 1) > 1) {
          slot.cell.rowSpan -= 1;
        }
      }
    }
    row.remove();
  }

  deleteColumn(anchorCell: HTMLTableCellElement): void {
    const table = anchorCell.closest('table') as HTMLTableElement | null;
    if (!table) return;
    const { matrix, colCount } = this.buildVirtualMatrix(table);
    if (colCount <= 1) {
      table.remove();
      return;
    }
    const loc = this.locateCell(matrix, anchorCell);
    if (!loc) return;

    const targetCol = loc.col;
    const handled = new Set<HTMLTableCellElement>();

    for (let r = 0; r < matrix.length; r++) {
      const slot = matrix[r][targetCol];
      if (!slot || handled.has(slot.cell)) continue;
      handled.add(slot.cell);

      if ((slot.cell.colSpan || 1) > 1) {
        slot.cell.colSpan -= 1;
      } else {
        slot.cell.remove();
      }
    }
  }

  mergeWithRightCell(anchorCell: HTMLTableCellElement): boolean {
    const next = anchorCell.nextElementSibling as HTMLTableCellElement | null;
    if (!next || (anchorCell.rowSpan || 1) !== (next.rowSpan || 1)) return false;

    anchorCell.colSpan = (anchorCell.colSpan || 1) + (next.colSpan || 1);
    const nextContent = next.innerHTML.replace(/^<br\s*\/?>$/i, '').trim();
    if (nextContent) {
      const curContent = anchorCell.innerHTML.replace(/^<br\s*\/?>$/i, '').trim();
      anchorCell.innerHTML = curContent ? `${curContent} ${nextContent}` : nextContent;
    }
    anchorCell.style.removeProperty('width');
    next.remove();
    return true;
  }

  splitCell(anchorCell: HTMLTableCellElement): boolean {
    const tr = anchorCell.closest('tr') as HTMLTableRowElement | null;
    if (!tr) return false;

    const colspan = anchorCell.colSpan || 1;
    if (colspan > 1) {
      anchorCell.colSpan = colspan - 1;
      const newCell = document.createElement(anchorCell.tagName.toLowerCase() as 'td' | 'th');
      newCell.setAttribute('style', anchorCell.getAttribute('style') || 'border: 1px solid #cbd5e1; padding: 7px 11px;');
      newCell.style.removeProperty('width');
      newCell.rowSpan = anchorCell.rowSpan || 1;
      newCell.innerHTML = '<br>';
      tr.insertBefore(newCell, anchorCell.nextSibling);
      return true;
    }

    // Si es una celda simple 1x1, la divide en 2 columnas ajustando el resto de filas con colspan
    this.insertColumn(anchorCell, 'right');
    return true;
  }

  setCellShading(cell: HTMLTableCellElement, bgColor: string): void {
    if (!bgColor || bgColor === 'transparent') {
      cell.style.removeProperty('background-color');
      cell.style.removeProperty('background');
    } else {
      cell.style.backgroundColor = bgColor;
    }
  }

  applyTablePreset(table: HTMLTableElement, preset: TableStylePreset): void {
    table.classList.remove(
      'sdc-table-institutional',
      'sdc-table-grid',
      'sdc-table-zebra',
      'sdc-table-minimal'
    );
    table.classList.add('sdc-styled-table', `sdc-table-${preset}`);
    table.style.borderCollapse = 'collapse';
    table.style.width = '100%';

    const rows = Array.from(table.rows);
    rows.forEach((tr, rIdx) => {
      const isHeader = tr.parentElement?.tagName === 'THEAD' || (rIdx === 0 && tr.querySelector('th'));
      Array.from(tr.cells).forEach(cell => {
        if (preset === 'institutional') {
          cell.style.border = '1px solid #334155';
          if (isHeader) {
            cell.style.backgroundColor = '#1e293b';
            cell.style.color = '#ffffff';
            cell.style.fontWeight = '700';
          } else {
            cell.style.backgroundColor = '#ffffff';
            cell.style.color = '#0f172a';
          }
        } else if (preset === 'zebra') {
          cell.style.border = '1px solid #cbd5e1';
          if (isHeader) {
            cell.style.backgroundColor = '#e2e8f0';
            cell.style.color = '#0f172a';
            cell.style.fontWeight = '700';
          } else {
            cell.style.backgroundColor = rIdx % 2 === 0 ? '#f8fafc' : '#ffffff';
            cell.style.color = '#0f172a';
          }
        } else if (preset === 'minimal') {
          cell.style.border = 'none';
          cell.style.borderBottom = isHeader ? '2px solid #0f172a' : '1px solid #e2e8f0';
          cell.style.backgroundColor = 'transparent';
          cell.style.color = '#0f172a';
        } else {
          cell.style.border = '1px solid #94a3b8';
          cell.style.backgroundColor = isHeader ? '#f1f5f9' : '#ffffff';
          cell.style.color = '#0f172a';
        }
      });
    });
  }

  deleteTable(anchorCell: HTMLTableCellElement): void {
    anchorCell.closest('table')?.remove();
  }
}
