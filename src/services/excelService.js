import ExcelJS from 'exceljs';

const RUPIAH_FMT = '"Rp" #,##0';

function sanitizeSheetName(name) {
  return String(name || 'Sheet')
    .replace(/[\\/*?:[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 31) || 'Sheet';
}

function autoFitColumns(worksheet, minWidths = {}) {
  worksheet.columns.forEach((col, idx) => {
    let maxLen = minWidths[idx + 1] || 10;
    col.eachCell({ includeEmpty: false }, (cell) => {
      const val = cell.value;
      let text = '';
      if (val && typeof val === 'object' && 'result' in val) {
        text = String(val.result ?? '');
      } else if (val instanceof Date) {
        text = '31 Des 2026, 23:59';
      } else {
        text = String(val ?? '');
      }
      if (text.length > maxLen) {
        maxLen = Math.min(54, text.length);
      }
    });
    col.width = Math.max(minWidths[idx + 1] || 10, maxLen + 3);
  });
}

function applyHeaderStyle(row) {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF4C1D95' }
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF3B0764' } },
      bottom: { style: 'medium', color: { argb: 'FF3B0764' } },
      left: { style: 'thin', color: { argb: 'FF6D28D9' } },
      right: { style: 'thin', color: { argb: 'FF6D28D9' } }
    };
  });
  row.height = 24;
}

function applyThinBorder(row) {
  row.eachCell((cell) => {
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
      right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
    };
  });
}

export async function buildKasReportWorkbookBuffer({
  transactions = [],
  monthlyStatus = null,
  scopeLabel = 'Semua Transaksi',
  typeLabel = 'Semua Tipe',
  generatedAt = new Date()
}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Chika Bot Bendahara';
  wb.created = generatedAt;

  // =========================================================
  // SHEET 1: MUTASI KAS
  // =========================================================
  const ws = wb.addWorksheet('Mutasi Kas', {
    views: [{ state: 'frozen', ySplit: 4 }]
  });

  ws.mergeCells('A1:H1');
  const titleCell = ws.getCell('A1');
  titleCell.value = `LAPORAN MUTASI KAS KELAS IF-4 — ${scopeLabel.toUpperCase()}`;
  titleCell.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2E1065' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 28;

  ws.mergeCells('A2:H2');
  const subCell = ws.getCell('A2');
  const printedStr = generatedAt.toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    dateStyle: 'long',
    timeStyle: 'short'
  });
  subCell.value = `Filter Tipe: ${typeLabel}  |  Total Transaksi: ${transactions.length}  |  Dicetak: ${printedStr} WIB`;
  subCell.font = { italic: true, size: 10, color: { argb: 'FF4B5563' } };
  subCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(2).height = 19;

  ws.getRow(3).height = 8;

  const headerRow = ws.addRow([
    'No',
    'Tanggal & Jam',
    'Tipe',
    'Nominal',
    'Keterangan',
    'Anggota',
    'Sumber',
    'Dicatat Oleh'
  ]);
  applyHeaderStyle(headerRow);

  let totalMasuk = 0;
  let totalKeluar = 0;

  if (transactions.length === 0) {
    const emptyRow = ws.addRow(['-', 'Belum ada transaksi untuk filter ini.', '-', 0, '-', '-', '-', '-']);
    emptyRow.getCell(4).numFmt = RUPIAH_FMT;
    applyThinBorder(emptyRow);
  } else {
    transactions.forEach((t, idx) => {
      const amount = Number(t.amount || 0);
      const isMasuk = t.type === 'masuk';
      if (isMasuk) totalMasuk += amount;
      else totalKeluar += amount;

      const dtStr = t.created_at
        ? new Date(t.created_at).toLocaleString('id-ID', {
            timeZone: 'Asia/Jakarta',
            dateStyle: 'medium',
            timeStyle: 'short'
          })
        : '-';

      const row = ws.addRow([
        idx + 1,
        dtStr,
        isMasuk ? 'Pemasukan' : 'Pengeluaran',
        amount,
        t.description || '-',
        t.member_name || '-',
        t.source === 'bot_wa' ? 'WhatsApp' : 'Web',
        t.created_by || '-'
      ]);

      row.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
      row.getCell(3).alignment = { horizontal: 'center', vertical: 'middle' };
      row.getCell(3).font = { bold: true, color: { argb: isMasuk ? 'FF15803D' : 'FFB91C1C' } };
      row.getCell(4).numFmt = RUPIAH_FMT;
      row.getCell(4).alignment = { horizontal: 'right', vertical: 'middle' };
      row.getCell(4).font = { bold: true, color: { argb: isMasuk ? 'FF15803D' : 'FFB91C1C' } };
      row.getCell(7).alignment = { horizontal: 'center', vertical: 'middle' };

      if (idx % 2 === 1) {
        row.eachCell((cell) => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F3FF' } };
        });
      }
      applyThinBorder(row);
    });
  }

  ws.addRow([]);

  const addSummaryRow = (label, value, colorArgb) => {
    const r = ws.addRow(['', '', label, value, '', '', '', '']);
    ws.mergeCells(r.number, 1, r.number, 3);
    const labelCell = r.getCell(1);
    labelCell.value = label;
    labelCell.font = { bold: true, size: 11, color: { argb: 'FF1F2937' } };
    labelCell.alignment = { horizontal: 'right', vertical: 'middle' };

    const valCell = r.getCell(4);
    valCell.value = value;
    valCell.numFmt = RUPIAH_FMT;
    valCell.font = { bold: true, size: 11, color: { argb: colorArgb } };
    valCell.alignment = { horizontal: 'right', vertical: 'middle' };

    r.eachCell((c, colNum) => {
      if (colNum <= 4) {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDE9FE' } };
        c.border = {
          top: { style: 'thin', color: { argb: 'FFC4B5FD' } },
          bottom: { style: 'thin', color: { argb: 'FFC4B5FD' } },
          left: { style: 'thin', color: { argb: 'FFC4B5FD' } },
          right: { style: 'thin', color: { argb: 'FFC4B5FD' } }
        };
      }
    });
    r.height = 22;
  };

  addSummaryRow('TOTAL PEMASUKAN', totalMasuk, 'FF15803D');
  addSummaryRow('TOTAL PENGELUARAN', totalKeluar, 'FFB91C1C');
  addSummaryRow('SALDO (PEMASUKAN - PENGELUARAN)', totalMasuk - totalKeluar, 'FF4C1D95');

  autoFitColumns(ws, { 1: 6, 2: 20, 3: 14, 4: 16, 5: 34, 6: 22, 7: 12, 8: 14 });

  // =========================================================
  // SHEET 2: STATUS IURAN BULAN DIPILIH
  // =========================================================
  if (monthlyStatus && Array.isArray(monthlyStatus.all)) {
    const periodLabel = `${monthlyStatus.monthName || 'Bulan'} ${monthlyStatus.year || ''}`.trim();
    const sheetTitle = sanitizeSheetName(`Status Iuran ${periodLabel}`);
    const ws2 = wb.addWorksheet(sheetTitle, {
      views: [{ state: 'frozen', ySplit: 4 }]
    });

    ws2.mergeCells('A1:H1');
    const t2 = ws2.getCell('A1');
    t2.value = `STATUS IURAN KAS MAHASISWA — ${periodLabel.toUpperCase()}`;
    t2.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
    t2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2E1065' } };
    t2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws2.getRow(1).height = 28;

    ws2.mergeCells('A2:H2');
    const s2 = ws2.getCell('A2');
    s2.value = `Target: Rp ${Number(monthlyStatus.target || 0).toLocaleString('id-ID')}/bulan  |  Lunas: ${monthlyStatus.totalPaid || 0}  |  Cicil: ${monthlyStatus.totalPartial || 0}  |  Belum: ${monthlyStatus.totalUnpaid || 0}`;
    s2.font = { italic: true, size: 10, color: { argb: 'FF4B5563' } };
    s2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws2.getRow(2).height = 19;

    ws2.getRow(3).height = 8;

    const h2 = ws2.addRow([
      'No',
      'Nama Mahasiswa',
      'NIM',
      'Alokasi Dibayar',
      'Target Bulan Ini',
      'Sisa Kekurangan',
      'Saldo Kelebihan',
      'Status'
    ]);
    applyHeaderStyle(h2);

    monthlyStatus.all.forEach((m, idx) => {
      const statusText = (m.status || 'belum').toUpperCase();
      const statusColor = m.status === 'lunas' ? 'FF15803D' : (m.status === 'cicil' ? 'FFB45309' : 'FFB91C1C');
      const row = ws2.addRow([
        idx + 1,
        m.name || '-',
        m.nim || '-',
        Number(m.allocated || 0),
        Number(monthlyStatus.target || 0),
        Number(m.remaining || 0),
        Number(m.credit || 0),
        statusText
      ]);

      row.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
      row.getCell(3).alignment = { horizontal: 'center', vertical: 'middle' };
      [4, 5, 6, 7].forEach((c) => {
        row.getCell(c).numFmt = RUPIAH_FMT;
        row.getCell(c).alignment = { horizontal: 'right', vertical: 'middle' };
      });
      row.getCell(8).alignment = { horizontal: 'center', vertical: 'middle' };
      row.getCell(8).font = { bold: true, color: { argb: statusColor } };

      if (idx % 2 === 1) {
        row.eachCell((cell) => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F3FF' } };
        });
      }
      applyThinBorder(row);
    });

    autoFitColumns(ws2, { 1: 6, 2: 28, 3: 14, 4: 16, 5: 16, 6: 16, 7: 16, 8: 12 });
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

export default {
  buildKasReportWorkbookBuffer
};
