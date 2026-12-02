/* AddAll 2.0: мастер «Перенести мой регистр».
   Берёт существующую таблицу (Excel, CSV, Word с таблицей, экспорт базы Notion в CSV или ZIP), читает её целиком,
   сам определяет типы полей (дата, число, да/нет, список с вариантами из реальных значений, текст), раскладывает столбцы
   по формам по смыслу заголовков, показывает превью и одной кнопкой создаёт регистр со всеми записями.
   Нераспознанные значения не теряются: поле остаётся пустым, на каждое заводится запрос по данным с исходным значением.
   Строки одного пациента (одинаковый № ИБ или ФИО с датой рождения) объединяются в одну карточку. ИИ не обязателен:
   при подключённой модели можно уточнить раскладку и подписи. Маршрут #migrate, пункт «Перенести мой регистр». */
'use strict';

const Migrate = {
  GROUPS: [
    ['base', 'Основные данные', '#3b6fd4', /.^/],
    ['dx', 'Диагноз и состояние до лечения', '#6b55d6', /диагноз|мкб|стади|^c?t\d|^c?n\d|\bct\b|\bcn\b|cm\b|asa|ecog|имт|bmi|рост|вес|сопутств|charlson|кэа|cea|са ?19|неоадъюв|химио|лучев|tnt|мрт|кт\b|колоноскоп|локализ|расстоян|биопси/i],
    ['op', 'Операция', '#0e7f7a', /операц|вмешат|доступ|лапароскоп|робот|хирург|ассистент|кровопот|длительн|анастомоз|стом|резекц|экстирпац|эктоми|tme|тмэ|конверс/i],
    ['comp', 'Осложнения', '#c0392b', /осложн|clavien|dindo|несостоят|релапаро|реопер|повторн.*опер|инфекц|кровотеч|сепсис|cci/i],
    ['path', 'Патоморфология', '#b5651d', /^y?p ?t|^y?p ?n|^pt$|^pn$|лимфоуз|лу\b|trg|crm|циркуляр|край|r0|r1|радикальн|гистол|морфолог|дифференц|grade|мутац|kras|braf|msi|mmr|her2/i],
    ['out', 'Выписка и исход', '#2a6f97', /выпис|койко|к\/д|летальн|умер|смерт|исход|30.?дн|госпитал|реадмис|повторн.*госп/i],
    ['fu', 'Наблюдение', '#2a9d8f', /рецидив|прогресс|наблюд|контрол|последн.*контакт|статус|жив|метастаз|выживаем|follow/i]
  ],
  PATIENT: [['', 'не переносить'], ['localId', '№ истории болезни'], ['fio', 'ФИО одной строкой'], ['lastName', 'Фамилия'], ['firstName', 'Имя'], ['middleName', 'Отчество'],
    ['birthDate', 'Дата рождения'], ['sex', 'Пол'], ['iin', 'ИИН']],
  TYPES: [['text', 'текст'], ['textarea', 'длинный текст'], ['number', 'число'], ['date', 'дата'], ['yesno', 'да/нет'], ['select', 'список'], ['multiselect', 'несколько из списка']],
  st: null,

  /* ---------- чтение файлов ---------- */
  async unzip(file, want) {
    const buf = new Uint8Array(await file.arrayBuffer()), dv = new DataView(buf.buffer);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Архив повреждён');
    const out = {};
    let p = dv.getUint32(eocd + 16, true);
    const n = dv.getUint16(eocd + 10, true);
    for (let k = 0; k < n; k++) {
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), loc = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(buf.slice(p + 46, p + 46 + nlen));
      if (want(name)) {
        const start = loc + 30 + dv.getUint16(loc + 26, true) + dv.getUint16(loc + 28, true);
        let data = buf.slice(start, start + csize);
        if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
        out[name] = data;
      }
      p += 46 + nlen + elen + clen;
    }
    return out;
  },
  async docxTable(file) {
    const files = await this.unzip(file, n => n === 'word/document.xml');
    if (!files['word/document.xml']) throw new Error('В файле Word не найден текст');
    const doc = new DOMParser().parseFromString(new TextDecoder().decode(files['word/document.xml']), 'application/xml');
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const own = (el, tag) => [...el.getElementsByTagNameNS(W, tag)].filter(x => x.parentNode === el);
    const prop = (tc, tag) => { const pr = own(tc, 'tcPr')[0]; return pr ? own(pr, tag)[0] || null : null; };
    /* объединённые ячейки: по горизонтали (gridSpan) значение остаётся в первом столбце, остальные пустые; по вертикали (vMerge) значение повторяется вниз */
    const tables = [...doc.getElementsByTagNameNS(W, 'tbl')].map(tbl => {
      const out = [];
      for (const tr of own(tbl, 'tr')) {
        const row = [];
        for (const tc of own(tr, 'tc')) {
          let value = [...tc.getElementsByTagNameNS(W, 'p')].map(pp => [...pp.getElementsByTagNameNS(W, 't')].map(t => t.textContent).join('')).filter(Boolean).join(' ').trim();
          const vm = prop(tc, 'vMerge');
          if (vm && vm.getAttributeNS(W, 'val') !== 'restart' && out.length) value = out[out.length - 1][row.length] ?? value;
          row.push(value);
          const span = Number(prop(tc, 'gridSpan')?.getAttributeNS(W, 'val') || 1);
          for (let k = 1; k < span; k++) row.push('');
        }
        out.push(row);
      }
      return out;
    });
    const best = tables.sort((a, b) => b.length * (b[0]?.length || 0) - a.length * (a[0]?.length || 0))[0];
    if (!best || best.length < 2) throw new Error('В документе Word нет таблицы с данными. Регистр переносится из таблицы: строка на пациента или на случай, столбцы это поля');
    return best;
  },
  async notionZip(file) {
    const files = await this.unzip(file, n => /\.csv$/i.test(n) || /\.zip$/i.test(n));
    const csv = Object.keys(files).filter(n => /\.csv$/i.test(n)).sort((a, b) => (/_all\.csv$/i.test(b) - /_all\.csv$/i.test(a)) || files[b].length - files[a].length)[0];
    if (csv) this.innerName = csv.split('/').pop().replace(/_all\.csv$/i, '.csv');
    if (csv) return parseCSV(this.text(files[csv]));
    const inner = Object.keys(files).find(n => /\.zip$/i.test(n));
    if (inner) return this.notionZip(new File([files[inner]], inner));
    throw new Error('В архиве не найдена таблица CSV. Экспортируйте базу Notion в формате Markdown & CSV');
  },
  /* текст файла: UTF-8, а если файл сохранён русским Excel (Windows-1251), то в этой кодировке */
  text(bytes) {
    let t;
    try { t = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (e) { t = new TextDecoder('windows-1251').decode(bytes); }
    return t.replace(/^\uFEFF/, '');
  },
  /* Excel без библиотек: все листы, объединённые ячейки (значение копируется во все ячейки области),
     даты по формату ячейки (число Excel с форматом даты сразу становится датой), ошибки формул (#Н/Д) пустые */
  async xlsxBook(file) {
    const files = await this.unzip(file, n => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(n));
    if (!files['xl/workbook.xml']) throw new Error('Файл не похож на таблицу Excel (.xlsx). Откройте его в Excel и сохраните как «Книга Excel»');
    const dec = n => files[n] ? new TextDecoder().decode(files[n]) : '';
    const xml = t => new DOMParser().parseFromString(t, 'application/xml');
    const tags = (el, t) => [...el.getElementsByTagName(t)];
    const shared = files['xl/sharedStrings.xml'] ? tags(xml(dec('xl/sharedStrings.xml')), 'si').map(si => tags(si, 't').filter(t => t.parentNode.nodeName !== 'rPh').map(t => t.textContent).join('')) : [];
    const dateStyles = new Set();
    if (files['xl/styles.xml']) {
      const st = xml(dec('xl/styles.xml')), custom = {};
      for (const f of tags(st, 'numFmt')) custom[f.getAttribute('numFmtId')] = f.getAttribute('formatCode') || '';
      const isDate = id => (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (custom[id] != null && /[dy]/i.test(custom[id].replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')));
      const xfs = tags(st, 'cellXfs')[0];
      if (xfs) tags(xfs, 'xf').forEach((xf, k) => { if (isDate(Number(xf.getAttribute('numFmtId')))) dateStyles.add(k); });
    }
    const rels = {};
    if (files['xl/_rels/workbook.xml.rels']) for (const r of tags(xml(dec('xl/_rels/workbook.xml.rels')), 'Relationship')) rels[r.getAttribute('Id')] = r.getAttribute('Target');
    const col = ref => { let c = 0; for (const ch of ref.replace(/\d+/g, '')) c = c * 26 + (ch.charCodeAt(0) - 64); return c - 1; };
    const sheets = [];
    for (const sh of tags(xml(dec('xl/workbook.xml')), 'sheet')) {
      const target = rels[sh.getAttribute('r:id')] || '';
      const path = 'xl/' + target.replace(/^\/?xl\//, '').replace(/^\//, '');
      if (!files[path]) continue;
      const doc = xml(dec(path)), rows = [];
      for (const row of tags(doc, 'row')) {
        const ri = Number(row.getAttribute('r')) - 1, out = rows[ri] = rows[ri] || [];
        let k = 0;
        for (const c of tags(row, 'c')) {
          const ci = c.getAttribute('r') ? col(c.getAttribute('r')) : k; k = ci + 1;
          const t = c.getAttribute('t'), v = tags(c, 'v')[0]?.textContent ?? '';
          let val;
          if (t === 's') val = shared[Number(v)] ?? '';
          else if (t === 'inlineStr') val = tags(c, 't').map(x => x.textContent).join('');
          else if (t === 'b') val = v === '1' ? 'да' : v === '0' ? 'нет' : '';
          else if (t === 'e') val = '';
          else if (t === 'str') val = v;
          else if (v !== '' && dateStyles.has(Number(c.getAttribute('s') || 0)) && Number(v) > 0 && Number(v) < 80000) val = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(v)) * 86400000).toISOString().slice(0, 10);
          else val = v !== '' && isFinite(v) ? String(+Number(v).toPrecision(12)) : v;
          out[ci] = val;
        }
      }
      for (const m of tags(doc, 'mergeCell')) {
        const [a, b] = (m.getAttribute('ref') || '').split(':'); if (!a || !b) continue;
        const r1 = Number(a.replace(/\D/g, '')) - 1, r2 = Number(b.replace(/\D/g, '')) - 1, c1 = col(a), c2 = col(b);
        const v = rows[r1]?.[c1] ?? '';
        for (let r = r1; r <= r2; r++) { rows[r] = rows[r] || []; for (let c = c1; c <= c2; c++) if (r !== r1 || c !== c1) rows[r][c] = v; }
      }
      sheets.push({ name: sh.getAttribute('name') || 'Лист', rows: [...rows].map(r => [...(r || [])].map(x => x ?? '')) });
    }
    if (!sheets.length) throw new Error('В файле Excel нет листов с данными');
    return sheets;
  },
  /* ячейка-заголовок: текст, не число и не дата */
  headish(x) { const v = String(x ?? '').trim(); return !!v && v.length <= 80 && this.num(v) == null && !this.day(v) && !/^[-+\u2013\u2014✓✔]+$/.test(v); },
  /* шапка таблицы: первая строка, где большинство ячеек похожи на заголовки; шапка в две строки (объединённые ячейки сверху) склеивается: «Операция: дата» */
  header(rows) {
    const width = Math.max(1, ...rows.slice(0, 40).map(r => r.length));
    const hdr = r => (r || []).filter(x => this.headish(x)).length;
    let hi = rows.findIndex((r, k) => k < 40 && hdr(r) >= Math.max(2, Math.ceil(Math.min(width, (r || []).filter(Boolean).length + 1) * .6)) && (r || []).filter(Boolean).length >= Math.min(2, width));
    if (hi < 0) hi = Math.max(0, rows.findIndex(r => (r || []).filter(Boolean).length >= Math.max(2, width / 2)));
    let head = [...rows[hi]], skip = 1;
    const next = rows[hi + 1] || [];
    const nextHeader = next.filter(Boolean).length >= 2 && next.filter(Boolean).every(x => this.headish(x));
    const merged = head.some((x, c) => x && head[c + 1] === x) || head.some((x, c) => !x && next[c]);
    if (nextHeader && merged) {
      let parent = '';
      head = head.map((x, c) => {
        if (x) parent = x;
        const p = x || parent, ch = next[c] || '';
        const spans = p && (head[c - 1] === p || head[c + 1] === p || (!x && parent));
        return !ch || ch === p ? p : !p ? ch : spans ? p + ': ' + ch : ch;
      });
      skip = 2;
    }
    head = head.map((h, c) => String(h || '').replace(/\s+/g, ' ').trim() || 'Столбец ' + (c + 1));
    return { hi, head, skip, width: Math.max(width, head.length) };
  },
  /* строки данных без мусора: пустые, «Итого», подписи, строки-разделители («Январь»), повторённая шапка */
  clean(head, rows) {
    const hk = new Set(head.map(h => this.key(h)).concat(head.flatMap(h => h.split(':').map(x => this.key(x)))));
    const dropped = { total: 0, section: 0, repeat: 0 };
    const out = [];
    for (const r0 of rows) {
      const r = head.map((_, c) => String(r0?.[c] ?? '').replace(/ /g, ' ').trim());
      const filled = r.filter(Boolean);
      if (!filled.length) continue;
      if (/^(итого|всего|сумма|среднее|подпись|ответственн|исполнитель|заведующ|составил|примечани[ея]\s*:)/i.test(filled[0])) { dropped.total++; continue; }
      if (filled.length >= Math.max(3, r.length * .5) && filled.filter(x => hk.has(this.key(x))).length >= filled.length * .6) { dropped.repeat++; continue; }
      if (filled.length === 1 && head.length >= 4 && !r[0].match(/^\d+$/) && r.findIndex(Boolean) === 0 && filled[0].length < 60) { dropped.section++; continue; }
      out.push(r);
    }
    return { rows: out, dropped };
  },
  key: v => String(v ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[\s.,:;!?"'«»()\-\u2013\u2014/\\]+/g, ' ').trim(),
  async read(file) {
    const name = file.name.toLowerCase();
    this.innerName = '';
    let sheets;
    if (name.endsWith('.xlsx') || name.endsWith('.xlsm')) sheets = await this.xlsxBook(file);
    else if (name.endsWith('.docx')) sheets = [{ name: 'Word', rows: await this.docxTable(file) }];
    else if (name.endsWith('.zip')) sheets = [{ name: 'Notion', rows: await this.notionZip(file) }];
    else if (/\.(csv|tsv|txt)$/.test(name)) {
      const text = this.text(new Uint8Array(await file.arrayBuffer()));
      const first = text.split('\n').find(l => l.trim()) || '';
      sheets = [{ name: 'CSV', rows: name.endsWith('.tsv') || (first.split('\t').length > 2 && !first.includes(';')) ? text.split(/\r?\n/).map(l => l.split('\t')) : parseCSV(text) }];
    } else if (/\.(xls|doc|ods|odt|numbers)$/.test(name)) throw new Error('Этот формат напрямую не читается: откройте файл и сохраните как .xlsx (Excel) или .docx (Word)');
    else throw new Error('Поддерживаются Excel (.xlsx), CSV, Word (.docx) с таблицей и экспорт Notion (.csv или .zip)');
    /* каждый лист: своя шапка и строки; листы с той же шапкой (например, по годам) склеиваются */
    const parsed = sheets.map(sh => {
      const rows = (sh.rows || []).map(r => (r || []).map(c => String(c ?? '').trim()));
      if (!rows.some(r => r.some(Boolean))) return null;
      const h = this.header(rows);
      const body = this.clean(h.head, rows.slice(h.hi + h.skip));
      return { name: sh.name, head: h.head, rows: body.rows, dropped: body.dropped };
    }).filter(x => x && x.rows.length);
    if (!parsed.length) return { head: [], rows: [], notes: [] };
    const main = [...parsed].sort((a, b) => b.rows.length - a.rows.length)[0];
    const mk = new Set(main.head.map(h => this.key(h)));
    const same = parsed.filter(x => x === main || x.head.filter(h => mk.has(this.key(h))).length >= Math.max(2, main.head.length * .6));
    const head = [...main.head];
    for (const x of same) for (const h of x.head) if (!head.some(m => this.key(m) === this.key(h))) head.push(h);
    const rows = [];
    for (const x of parsed.filter(x => same.includes(x))) {
      const idx = head.map(h => x.head.findIndex(m => this.key(m) === this.key(h)));
      for (const r of x.rows) rows.push(idx.map(k => k < 0 ? '' : r[k] ?? ''));
    }
    const notes = [];
    if (same.length > 1) notes.push('Объединены листы с одинаковой шапкой: ' + same.map(x => '«' + x.name + '»').join(', ') + '.');
    const other = parsed.filter(x => !same.includes(x));
    if (other.length) notes.push('Не перенесены листы с другой шапкой: ' + other.map(x => '«' + x.name + '»').join(', ') + '. Их можно загрузить отдельно.');
    const d = same.reduce((a, x) => ({ total: a.total + x.dropped.total, section: a.section + x.dropped.section, repeat: a.repeat + x.dropped.repeat }), { total: 0, section: 0, repeat: 0 });
    const skipped = [d.total && 'итоговые и служебные строки: ' + d.total, d.section && 'строки-разделители: ' + d.section, d.repeat && 'повторы шапки: ' + d.repeat].filter(Boolean);
    if (skipped.length) notes.push('Пропущены ' + skipped.join(', ') + '.');
    return { head, rows, notes };
  },

  /* ---------- распознавание ---------- */
  /* «нет данных», «н/д», «?», «#Н/Д» и подобное: значение неизвестно, ячейка пустая. Прочерк остаётся: в столбце да/нет он значит «нет» */
  NULLS: /^(\?+|н\s*\/\s*д|н\.\s*д\.?|нд|нет данных|нет сведений|неизв\.?|неизвестно|не известно|не указан[оа]?|не уточнен[оа]?|не определял[оа]?сь|#н\/д|#n\/a|#ref!|#value!|#знач!|#ссылка!|n\/a|na|null|none|undefined|\.+|0000-00-00)$/i,
  dash: v => /^[-\u2013\u2014_]+$/.test(String(v).trim()),
  blank(v) { const s = String(v ?? '').trim(); return !s || this.NULLS.test(s) ? '' : s; },
  /* число, в том числе «1 234,5» и с единицей измерения: «200 мл», «35%» */
  num(v) {
    const s = String(v).trim().replace(/^(?:~|≈|±|около|примерно|прибл\.?|приблизительно|ок\.)\s*/i, '').replace(/(\d)\s+(?=\d)/g, '$1').replace(',', '.');
    const m = s.match(/^([-+]?\d+(?:\.\d+)?)\s*(?:%|°|[a-zа-яё]{2,6}\.?)?$/i);
    return m ? Number(m[1]) : null;
  },
  YES: /^(да|д|yes|y|true|\++|v|✓|✔|☑|есть|имеется|имелось|имелась|был[аио]?|положительн\w*|полож\.?|выявлен[аоы]?|выполнен[аоы]?|проведен[аоы]?)$/i,
  NO: /^(нет|н|no|n|false|[-\u2013\u2014]+|✗|✘|☐|отсутствует|отсутствовал[аио]?|отсут\.?|не был[аио]?|отрицательн\w*|отриц\.?|отр\.?|не выявлен[аоы]?|не выполнял[аио]?сь|не проводил[аио]?сь)$/i,
  yes(v) { const s = String(v ?? '').trim().replace(/[.!]+$/, ''); if (this.YES.test(s) || /^да[\s,(]/i.test(s)) return 'да'; if (this.NO.test(s) || /^нет[\s,(]/i.test(s)) return 'нет'; return null; },
  MONTHS: { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, янв: 1, фев: 2, мар: 3, апр: 4, мая: 5, май: 5, июн: 6, июл: 7, авг: 8, сен: 9, окт: 10, ноя: 11, дек: 12 },
  /* дата из ячейки. serial: столбец по смыслу дата, тогда число Excel (дни с 1900 года) тоже дата; в остальных столбцах числа датами не считаются */
  day(v, serial = false) {
    let s = String(v ?? '').trim();
    if (!s) return '';
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (!serial || /^\d{4}$/.test(s) || n < 367 || n >= 80000) return '';
      return calendarDay(new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000).toISOString().slice(0, 10)) || '';
    }
    s = s.replace(/(?:,?\s+|T)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[ap]\.?m\.?)?(?:Z|[+-]\d{2}:?\d{2})?$/i, '').trim();
    /* «от 05.02.2025 г.», «05,02,2025», «5/2/2025», «2025.02.05», «05.02.25» */
    s = s.replace(/^(?:от|с|дата:?)\s+/i, '').replace(/\s*(?:г\.?|года?)$/i, '').trim();
    const dmy = s.match(/^(\d{1,2})\s*[.,/\\\s-]\s*(\d{1,2})\s*[.,/\\\s-]\s*(\d{2}|\d{4})$/);
    if (dmy) { let y = Number(dmy[3]); if (dmy[3].length === 2) { const cy = new Date().getFullYear() % 100; y += y <= cy + 1 ? 2000 : 1900; } return calendarDay(y + '-' + dmy[2].padStart(2, '0') + '-' + dmy[1].padStart(2, '0')) || ''; }
    const ymd = s.match(/^(\d{4})\s*[.,/\\-]\s*(\d{1,2})\s*[.,/\\-]\s*(\d{1,2})$/);
    if (ymd) return calendarDay(ymd[1] + '-' + ymd[2].padStart(2, '0') + '-' + ymd[3].padStart(2, '0')) || '';
    const en = s.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/i), ru = s.match(/^(\d{1,2})\s+([а-яё]{3})[а-яё]*\.?\s+(\d{4})(?:\s*г\.?)?$/i);
    const mk = (d, m, y) => m ? calendarDay(y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0')) || '' : '';
    if (en) return mk(en[2], this.MONTHS[en[1].toLowerCase()], en[3]);
    if (ru) return mk(ru[1], this.MONTHS[ru[2].toLowerCase()], ru[3]);
    return Recon.day(s) || '';
  },
  dateish: h => /дата|date|д\.\s?р|рожд|время|time|срок|когда/i.test(h),
  slug(h, used) {
    const tr = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya', қ: 'k', ғ: 'g', ү: 'u', ұ: 'u', ң: 'n', ө: 'o', һ: 'h', ә: 'a', і: 'i' };
    let k = String(h).toLowerCase().split('').map(c => tr[c] ?? c).join('').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28) || 'f';
    if (!/^[a-z_]/.test(k)) k = 'f_' + k;
    if (RESERVED.has(k) || k in FX) k += '_v';
    let out = k, i = 2;
    while (used.has(out)) out = k + '_' + i++;
    used.add(out);
    return out;
  },
  patientRole(h) {
    const s = h.toLowerCase();
    if (/(№|номер|n|#).*(иб|ист|карт)|^иб$|история болезни|мед.?карт/.test(s)) return 'localId';
    if (/^иин|иин\b|iin/.test(s)) return 'iin';
    if (/^фио$|ф\.и\.о|фио пациента|^пациент$|^name$/.test(s)) return 'fio';
    if (/^фамилия/.test(s)) return 'lastName';
    if (/^имя$/.test(s)) return 'firstName';
    if (/^отчество/.test(s)) return 'middleName';
    if (/дата рожд|д\.р\.|^др$|birth/.test(s)) return 'birthDate';
    if (/^пол$|^пол\b|^sex|gender/.test(s)) return 'sex';
    return '';
  },
  detect(h, values) {
    const raw = values.map(x => this.blank(x)).filter(Boolean);
    if (!raw.length) return { type: 'text' };
    const share = (arr, f) => arr.filter(f).length / arr.length;
    /* да/нет: «+», «-», «есть», «не было»; прочерк здесь значит «нет» */
    if (share(raw, x => this.yes(x)) >= .9 && raw.some(x => !this.dash(x))) return { type: 'yesno' };
    const v = raw.filter(x => !this.dash(x));
    if (!v.length) return { type: 'text' };
    if (v.length >= 5 && v.every(x => x === '0' || x === '1') && !/кол|числ|сколько|кратн|балл/i.test(h)) return { type: 'yesno', bin: true };
    const serial = this.dateish(h);
    if (share(v, x => this.day(x, serial)) >= .8 && (serial || !share(v, x => this.num(x) != null))) return { type: 'date' };
    const distinct = [...new Set(v)];
    if (/коммент|примеч|описан|заключен|протокол|замечан|note|comment/i.test(h)) return { type: v.reduce((s, x) => s + x.length, 0) / v.length > 60 ? 'textarea' : 'text' };
    if (share(v, x => this.num(x) != null) >= .8 && !(distinct.length <= 6 && /степен|класс|grade|стади|asa|ecog/i.test(h))) return { type: 'number' };
    /* несколько значений в ячейке: через «;» или перенос строки, а также через запятую (так выгружает Notion), если части короткие и повторяются */
    for (const [re, sep] of [[/[;\n]/, ';'], [/,\s*/, ',']]) {
      const multi = v.filter(x => re.test(x));
      if (multi.length / v.length <= .2) continue;
      const all = v.flatMap(x => x.split(re).map(s => s.trim()).filter(Boolean)), parts = new Set(all.map(x => this.key(x)));
      if (parts.size <= 25 && (sep === ';' || (all.length > parts.size && all.every(x => x.length <= 30 && this.num(x) == null)))) return { type: 'multiselect', sep, ...this.canon(all) };
    }
    const avg = v.reduce((s, x) => s + x.length, 0) / v.length;
    if (/clavien|dindo|клавьен|по cd\b/i.test(h) && share(v, x => this.clavien(x)) >= .7) {
      const map = {}; for (const x of v) { const r = this.clavien(x); if (r) map[this.key(x)] = r; }
      const order = ['I', 'II', 'IIIa', 'IIIb', 'IVa', 'IVb', 'V'], opts = [...new Set(Object.values(map))];
      return { type: 'select', map, options: [...order.filter(o => opts.includes(o)), ...opts.filter(o => !order.includes(o))] };
    }
    const c = this.canon(v), fewKinds = c.options.length;
    if (fewKinds <= 30 && avg < 50 && (fewKinds <= Math.max(3, v.length * .5) || (v.length <= 30 && fewKinds <= 8 && avg < 25))) return { type: 'select', ...c };
    return { type: avg > 60 ? 'textarea' : 'text' };
  },
  /* единый вариант для одинаковых значений: регистр, пробелы, точки, «ё» не различаются; сокращение («лапароскоп. ПРПК», «откр.»)
     приводится к полному варианту, если он один. map: ключ значения -> вариант списка */
  /* Clavien-Dindo: «3b», «3 б», «IIIб» -> «IIIb» */
  clavien(v) {
    const m = String(v).trim().toUpperCase().replace(/А/g, 'A').replace(/[БВ]/g, 'B').replace(/\s+/g, '').match(/^(?:CD|КД)?([1-5]|I{1,3}|IV|V)([AB])?$/);
    if (!m) return null;
    const roman = { 1: 'I', 2: 'II', 3: 'III', 4: 'IV', 5: 'V' }[m[1]] || m[1];
    return roman + (m[2] ? m[2].toLowerCase() : '');
  },
  canon(values) {
    const groups = new Map();
    for (const x of values) { const k = this.key(x); if (!k) continue; const g = groups.get(k) || { n: 0, forms: new Map() }; g.n++; g.forms.set(x, (g.forms.get(x) || 0) + 1); groups.set(k, g); }
    const keys = [...groups.keys()].sort((a, b) => groups.get(b).n - groups.get(a).n);
    const abbr = (a, b) => { const ta = a.split(' '), tb = b.split(' '); return a !== b && ta.length === tb.length && ta.every((w, i) => tb[i].startsWith(w) && (w.length >= 3 || w === tb[i])); };
    const target = new Map();
    for (const k of keys) { const longs = keys.filter(l => abbr(k, l)); if (longs.length === 1) target.set(k, longs[0]); }
    const root = k => { let r = k; for (let g = 0; target.has(r) && g < 10; g++) r = target.get(r); return r; };
    const nice = k => { const v = [...groups.get(k).forms.entries()].sort((a, b) => b[1] - a[1] || /^[А-ЯЁA-Z]/.test(b[0]) - /^[А-ЯЁA-Z]/.test(a[0]))[0][0].replace(/\s+/g, ' ').trim(); return /^[а-яё]/.test(v) ? v[0].toUpperCase() + v.slice(1) : v; };
    const map = {}, count = new Map();
    for (const k of keys) { const val = nice(root(k)); map[k] = val; count.set(val, (count.get(val) || 0) + groups.get(k).n); }
    return { map, options: [...count.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]) };
  },
  opts(values) { return this.canon(values).options; },
  group(h) {
    for (const [id, , , re] of this.GROUPS.slice(1)) if (re.test(h)) return id;
    return 'base';
  },
  SERIAL: /^(№|n|#|no\.?|№\s*п\s*\/?\s*п|п\s*\/\s*п|№\s*п\.?п\.?|порядковый номер|номер по порядку|пп)$/i,
  analyze(table, fileName) {
    const used = new Set(), notes = [...(table.notes || [])];
    const roles = table.head.map(h => this.patientRole(h));
    /* ФИО не повторено в следующих строках того же пациента (вторая операция под первой): берётся из строки выше */
    const idc = roles.map((r, i) => r ? i : -1).filter(i => i >= 0);
    let filled = 0;
    if (idc.length) for (let r = 1; r < table.rows.length; r++) {
      const row = table.rows[r];
      if (idc.every(i => !this.blank(row[i])) && row.some((x, i) => !idc.includes(i) && this.blank(x)) && idc.some(i => this.blank(table.rows[r - 1][i]))) { for (const i of idc) row[i] = table.rows[r - 1][i]; filled++; }
    }
    if (filled) notes.push('В ' + filled + ' строк(ах) данные пациента не повторены (следующая операция того же пациента): взяты из строки выше. Проверьте в превью.');
    const cols = table.head.map((h, i) => {
      const values = table.rows.map(r => r[i] || '');
      const role = roles[i];
      const d = this.detect(h, values);
      const nums = values.map(x => this.blank(x)).filter(Boolean);
      const serial = !role && (this.SERIAL.test(h.trim()) || (/№|^n$|^#$/i.test(h) && nums.length > 2 && nums.every((x, k) => /^\d+$/.test(x) && (k === 0 || Number(x) === Number(nums[k - 1]) + 1 || Number(x) === 1))));
      return { i, head: h, label: h, role, type: d.type, options: d.options || [], map: d.map || {}, bin: !!d.bin, sep: d.sep || ';', serial: this.dateish(h), group: role ? '' : this.group(h), key: this.slug(h, used),
        skip: !values.some(x => this.blank(x)) || serial, filled: values.filter(x => this.blank(x)).length, sample: [...new Set(values.map(x => this.blank(x)).filter(Boolean))].slice(0, 3), counter: serial };
    });
    if (cols.some(c => c.counter)) notes.push('Столбец с порядковым номером («№ п/п») не переносится.');
    const bd = cols.find(c => c.role === 'birthDate');
    if (bd) { const lost = table.rows.filter(r => this.blank(r[bd.i]) && !this.day(this.blank(r[bd.i]), true)).length; if (lost) notes.push('Дата рождения не распознана в ' + lost + ' строк(ах) (например, указан только год): у этих пациентов поле останется пустым, его можно заполнить в карточке.'); }
    /* если нет отдельной даты события, форма получает дату операции/включения из ближайшего столбца-даты */
    const name = (fileName || 'Мой регистр').replace(/\.[^.]+$/, '').replace(/\s+[0-9a-f]{32}$/i, '').replace(/\s+[0-9a-f]{6,}$/i, '').replace(/[_-]+/g, ' ').trim();
    return { table, cols, notes, name: name.charAt(0).toUpperCase() + name.slice(1), fileName };
  },

  /* ---------- построение регистра ---------- */
  plan(st) {
    const live = st.cols.filter(c => !c.skip && !c.role);
    const groups = this.GROUPS.filter(([id]) => live.some(c => c.group === id));
    const forms = groups.map(([id, name, color], gi) => {
      const fields = live.filter(c => c.group === id);
      const dateCol = fields.find(c => c.type === 'date' && /дата/i.test(c.head)) || null;
      return { id, name, color, fields, dateCol, single: gi === 0 || !['fu', 'comp'].includes(id) };
    });
    /* дата события для форм без своей даты: первая дата в строке */
    const anyDate = st.cols.find(c => !c.skip && !c.role && c.type === 'date') || null;
    return { forms, anyDate };
  },
  field(c) {
    const extra = {};
    if (c.type === 'select' || c.type === 'multiselect') extra.options = c.options.slice(0, 60);
    if (c.migratedFrom !== false) extra.def = 'Перенесено из столбца «' + c.head + '»';
    return F(c.key, c.label || c.head, c.type, extra);
  },
  registry(st, plan) {
    const reg = blankRegistry(st.name || 'Мой регистр');
    reg.description = 'Перенесён из файла «' + (st.fileName || '') + '» мастером переноса ' + fmtDate(today()) + '.';
    reg.status = 'черновик';
    reg.eventTypes = plan.forms.map(f => ({ id: f.id, name: f.name, color: f.color, single: f.single, dateLabel: f.dateCol ? f.dateCol.label : 'Дата', sections: [{ id: uid('s'), title: f.name, fields: f.fields.map(c => this.field(c)) }] }));
    if (!reg.eventTypes.length) reg.eventTypes = blankRegistry('x').eventTypes;
    reg.keyDates = { start: reg.eventTypes.find(e => e.id === 'op')?.id || reg.eventTypes[0].id };
    reg.migration = { file: st.fileName || '', at: nowISO(), rows: st.table.rows.length };
    return reg;
  },
  convert(c, raw) {
    const v = this.blank(raw);
    if (!v || (c.type !== 'yesno' && this.dash(v))) return { empty: true };
    switch (c.type) {
      case 'number': { const n = this.num(v); return n == null ? { bad: true } : { v: n }; }
      case 'date': { const d = this.day(v, c.serial); return d ? { v: d } : { bad: true }; }
      case 'yesno': { const y = c.bin ? (v === '1' ? 'да' : v === '0' ? 'нет' : null) : this.yes(v); return y ? { v: y } : { bad: true }; }
      case 'select': { const o = this.pick(c, v); return o ? { v: o } : { bad: true }; }
      case 'multiselect': { const parts = v.split(c.sep === ',' ? /[,;\n]/ : /[;\n]/).map(s => s.trim()).filter(Boolean); const ok = [...new Set(parts.map(p => this.pick(c, p)))]; return ok.every(Boolean) ? { v: ok } : { bad: true }; }
      default: return { v };
    }
  },
  pick(c, v) { const k = this.key(v); return (c.map && c.map[k]) || c.options.find(x => this.key(x) === k) || null; },
  /* пол по отчеству или фамилии, если столбца «Пол» нет */
  sexOf(last, middle) {
    const m = String(middle || '').toLowerCase(), l = String(last || '').toLowerCase();
    if (/(вич|ич|улы|ұлы|оглы|уулу)$/.test(m)) return 'М';
    if (/(вна|чна|кызы|қызы|гызы|кизи)$/.test(m)) return 'Ж';
    if (/(ова|ева|ёва|ина|ына|ая|ская|цкая)$/.test(l)) return 'Ж';
    if (/(ов|ев|ёв|ин|ын|ий|ой|ый|ский|цкий)$/.test(l)) return 'М';
    return '';
  },
  person(st, row) {
    const get = role => { const c = st.cols.find(x => !x.skip && x.role === role); return c ? String(row[c.i] || '').trim() : ''; };
    let last = get('lastName'), first = get('firstName'), middle = get('middleName');
    const fio = get('fio');
    if (fio && !last) { const w = fio.split(/\s+/); [last = '', first = ''] = w; middle = w.slice(2).join(' '); }
    const sexRaw = get('sex').toLowerCase();
    const sex = /^(м|муж|m|male)/.test(sexRaw) ? 'М' : /^(ж|жен|f|female)/.test(sexRaw) ? 'Ж' : st.cols.some(c => !c.skip && c.role === 'sex') ? '' : this.sexOf(last, middle);
    return { localId: get('localId'), lastName: last, firstName: first, middleName: middle, birthDate: this.day(get('birthDate'), true) || '', sex, iin: get('iin').replace(/\D/g, '') };
  },
  /* один пациент: по № ИБ, иначе по ФИО и дате рождения; без них каждая строка отдельно */
  pkey(p, r) { return p.localId ? 'id:' + p.localId.toUpperCase() : (p.lastName || p.firstName) ? 'n:' + [p.lastName, p.firstName, p.middleName, p.birthDate].join('|').toLowerCase() : 'row:' + r; },
  /* что строка даёт каждой форме: данные, нераспознанные ячейки, дата записи */
  forms(plan, row) {
    const first = plan.anyDate ? this.day(row[plan.anyDate.i], plan.anyDate.serial) : '';
    return plan.forms.map(f => {
      const data = {}, bad = [];
      for (const c of f.fields) { const x = this.convert(c, row[c.i]); if (x.bad) bad.push({ c, raw: String(row[c.i]).trim() }); else if (!x.empty) data[c.key] = x.v; }
      return { f, data, bad, date: (f.dateCol && data[f.dateCol.key]) || first || today(), any: Object.keys(data).length > 0 || bad.length > 0 };
    });
  },
  summary(st) {
    const plan = this.plan(st);
    const keys = new Set(), bad = [];
    let records = 0;
    for (const [r, row] of st.table.rows.entries()) {
      const p = this.person(st, row);
      keys.add(this.pkey(p, r));
      for (const x of this.forms(plan, row)) { for (const b of x.bad) bad.push({ r, c: b.c, raw: b.raw }); if (x.any) records++; }
    }
    return { plan, patients: keys.size, records, bad };
  },
  async commit(st, onStep = () => {}) {
    const { plan } = this.summary(st);
    const total = st.table.rows.length;
    const reg = await DB.put('registries', this.registry(st, plan), 'перенос регистра из файла');
    const center = Auth.user.center || '';
    const patients = new Map(), rowPatient = [];
    /* 1. пациенты по одному: сайт выдаёт каждому сквозной номер, параллельная запись дала бы одинаковые */
    for (const [r, row] of st.table.rows.entries()) {
      if (r % 25 === 0) onStep(r, total, 'пациенты');
      const p = this.person(st, row), key = this.pkey(p, r);
      let patient = patients.get(key);
      if (!patient) {
        patient = await DB.put('patients', { registryId: reg.id, localId: p.localId || 'M-' + String(patients.size + 1).padStart(4, '0'), lastName: p.lastName || 'Без фамилии', firstName: p.firstName || '',
          middleName: p.middleName || '', birthDate: p.birthDate || '', sex: p.sex || '', ...(p.iin ? { iin: p.iin } : {}), consent: 'получено', vital: 'жив', center, data: {}, migrated: true }, 'перенос: пациент');
        patients.set(key, patient);
      }
      rowPatient[r] = patient;
    }
    /* 2. записи форм и запросы по данным пачками: так перенос в онлайн-версии идёт в разы быстрее */
    const seen = new Set(), jobs = [], bad = [];
    for (const [r, row] of st.table.rows.entries()) {
      const patient = rowPatient[r];
      for (const { f, data, bad: rowBad, date, any } of this.forms(plan, row)) {
        if (!any) continue;
        /* полностью повторяющаяся строка того же пациента не создаёт вторую такую же запись */
        const sig = patient.id + '|' + f.id + '|' + JSON.stringify(data) + '|' + rowBad.map(b => b.raw).join('|');
        if (seen.has(sig)) continue;
        seen.add(sig);
        jobs.push({ r, patient, ev: { registryId: reg.id, patientId: patient.id, type: f.id, date, data, status: 'завершено', schemaVersion: reg.version, migrated: true }, rowBad });
      }
    }
    const pool = async (items, fn, label) => { for (let k = 0; k < items.length; k += 16) { onStep(k, items.length, label); await Promise.all(items.slice(k, k + 16).map(fn)); } };
    await pool(jobs, async job => { job.saved = await DB.put('events', job.ev, 'перенос: запись'); }, 'записи');
    const qs = [];
    for (const job of jobs) for (const b of job.rowBad) {
      bad.push({ row: job.r + 2, col: b.c.head, raw: b.raw, patient: pname(job.patient) });
      if (qs.length < 500) qs.push({ eventId: job.saved.id, patientId: job.patient.id, registryId: reg.id, fieldKey: b.c.key, fieldLabel: b.c.label || b.c.head, valueAtRaise: b.raw, status: 'открыт', to: Auth.user.id,
        thread: [{ by: Auth.user.id, name: Auth.user.name, ts: nowISO(), text: `При переносе из файла значение «${b.raw}» (строка ${job.r + 2}, столбец «${b.c.head}») не распознано как ${this.TYPES.find(t => t[0] === b.c.type)?.[1] || b.c.type}. Внесите правильное значение.` }] });
    }
    await pool(qs, q => DB.put('queries', q, 'перенос: нераспознанное значение'), 'запросы');
    onStep(total, total, 'готово');
    await Audit.log('перенос регистра из файла «' + (st.fileName || '') + '»: пациентов ' + patients.size + ', записей ' + jobs.length, 'registries', reg.id, null, null);
    return { reg, patients: patients.size, events: jobs.length, queries: qs.length, bad };
  },

  /* ---------- учебная таблица: вымышленный старый регистр отделения, как его обычно ведут в Excel ---------- */
  sample() {
    const head = ['№ ИБ', 'ФИО', 'Дата рождения', 'Пол', 'Диагноз МКБ-10', 'ASA', 'Дата операции', 'Доступ', 'Операция', 'Кровопотеря, мл',
      'Несостоятельность анастомоза', 'Clavien-Dindo', 'pT', 'Удалено лимфоузлов', 'Койко-день', 'Рецидив', 'Примечание'];
    const last = ['Ахметов', 'Сейткали', 'Иванова', 'Жумабаева', 'Ким', 'Петров', 'Омарова', 'Нурланов', 'Смагулова', 'Ли', 'Касымов', 'Беккер'];
    const first = ['Ерлан', 'Айгуль', 'Мария', 'Дана', 'Виктор', 'Сергей', 'Сауле', 'Асет', 'Гульнара', 'Анна', 'Марат', 'Ольга'];
    const ops = ['Передняя резекция прямой кишки', 'Брюшно-промежностная экстирпация', 'Правосторонняя гемиколэктомия', 'Сигмоидэктомия'];
    const acc = ['лапароскопический', 'открытый', 'Лапароскопический', 'робот-ассистированный'];
    const rows = last.map((l, i) => [String(1201 + i), l + ' ' + first[i], `${String(3 + i).padStart(2, '0')}.0${1 + (i % 9)}.19${55 + i}`, i % 2 ? 'ж' : 'м',
      ['C20', 'C19', 'C18.7', 'C18.2'][i % 4], String(1 + (i % 3)), `${String(5 + i).padStart(2, '0')}.0${1 + (i % 6)}.2025`, acc[i % 4], ops[i % 4],
      i === 4 ? '200-250' : String(100 + i * 25), i === 6 ? 'да' : 'нет', ['0', 'I', 'II', 'IIIa', '0', 'I', 'IIIb', '0', 'II', '0', 'I', '0'][i], ['T2', 'T3', 'T3', 'T4a', 'T1', 'T3', 'T2', 'T3', 'T4b', 'T3', 'T2', 'T3'][i],
      String(10 + (i * 3) % 14), String(6 + (i * 5) % 11), i === 8 ? 'да' : 'нет', i % 4 === 1 ? 'учебная строка' : '']);
    rows.push([...rows[2]]); /* повтор строки, как бывает в старых таблицах */
    return { head, rows };
  },
  demo() { this.st = this.analyze(this.sample(), 'Учебный регистр отделения.xlsx'); this.innerName = ''; },

  /* ---------- ИИ (необязательно): подписи и раскладка по формам ---------- */
  /* ИИ наводит порядок: понятные подписи, формы, типы, единые варианты вместо синонимов и сокращений («ЛС ПРПК» = «Лапароскопическая ПРПК»),
     служебные столбцы, а составной столбец («Лапароскопическая ПРПК») раскладывается на поля («Доступ», «Операция»).
     В ИИ уходят только заголовки и различающиеся значения столбцов (до 30 на столбец), без ФИО, ИИН и дат рождения. */
  aiBusy: '',
  aiOn: () => typeof AI === 'object' && AI.ready() && AI.cfg().provider !== 'demo',
  aiPayload(st, c) {
    const counts = new Map();
    for (const r of st.table.rows) { const v = this.blank(r[c.i]); if (!v) continue; counts.set(v, (counts.get(v) || 0) + 1); }
    return { i: c.i, head: c.head, type: c.type, filled: c.filled, distinct: counts.size, values: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([v, n]) => [String(v).slice(0, 80), n]) };
  },
  async refineAI(st, onProgress = () => {}) {
    const cols = st.cols.filter(c => !c.role && c.filled);
    const groups = this.GROUPS.map(g => g[0] + ' = ' + g[1]).join('; ');
    let changed = 0;
    for (let k = 0; k < cols.length; k += 8) {
      onProgress(Math.floor(k / 8) + 1, Math.ceil(cols.length / 8));
      const part = cols.slice(k, k + 8).map(c => this.aiPayload(st, c));
      const prompt = `Ты помогаешь врачу перенести клинический регистр из неаккуратной таблицы Excel в базу данных. Таблицу вели вручную: сокращения, опечатки, разное написание одного и того же, несколько фактов в одной ячейке.
Для каждого столбца верни объект:
- "i": номер столбца как во входе;
- "label": понятное название поля на русском, без сокращений и двоеточий (например «Длит-ть» -> «Длительность операции, мин»);
- "group": форма, куда отнести поле: ${groups};
- "type": text, textarea, number, date, yesno, select или multiselect;
- "skip": true только для служебного столбца без медицинских данных (порядковый номер, подпись, пустой);
- "map": для списков: объект {"значение как в таблице": "единое значение"}; объедини синонимы, сокращения, опечатки и разный регистр одного и того же понятия в одно полное аккуратное значение (например «ЛС ПРПК», «лапароскоп. ПРПК», «Лапароскопическая ПРПК» -> «Лапароскопическая передняя резекция прямой кишки»); разные понятия не объединяй;
- "split": только если в одной ячейке смешаны разные факты (например доступ и вид операции): массив полей [{"label": "Доступ", "type": "select", "group": "op", "values": {"значение как в таблице": "часть для этого поля"}}]; иначе не указывай.
Ничего не выдумывай: используй только то, что есть в значениях. Ответ только JSON вида {"columns": [...]}.
Столбцы: ${JSON.stringify(part)}`;
      const text = await AI.call(prompt, {});
      let arr = [];
      try { const j = JSON.parse((String(text).match(/\{[\s\S]*\}/) || ['{}'])[0]); arr = Array.isArray(j) ? j : j.columns || []; } catch (e) { try { arr = JSON.parse((String(text).match(/\[[\s\S]*\]/) || ['[]'])[0]); } catch (e2) { arr = []; } }
      for (const a of arr) if (a && this.applyAI(st, a)) changed++;
    }
    if (!changed) throw new Error('ИИ не дал разбора столбцов');
    st.aiDone = true;
    return changed;
  },
  applyAI(st, a) {
    const c = st.cols.find(x => x.i === Number(a.i)); if (!c || c.role) return false;
    const values = st.table.rows.map(r => this.blank(r[c.i])).filter(Boolean);
    const fits = (type, col) => { const t = { ...col, type }; const ok = values.filter(v => !this.convert(t, v).bad).length; return !values.length || ok / values.length >= .7; };
    if (a.label && typeof a.label === 'string') c.label = a.label.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (this.GROUPS.some(g => g[0] === a.group)) c.group = a.group;
    if (a.skip === true && !values.some(v => v.length > 40)) c.skip = true;
    if (a.map && typeof a.map === 'object') {
      const map = { ...c.map };
      for (const [raw, val] of Object.entries(a.map)) if (raw && typeof val === 'string' && val.trim()) map[this.key(raw)] = val.trim().slice(0, 120);
      const count = new Map();
      for (const v of values) { const parts = c.type === 'multiselect' || a.type === 'multiselect' ? v.split(c.sep === ',' ? /[,;\n]/ : /[;\n]/).map(x => x.trim()).filter(Boolean) : [v]; for (const p of parts) { const t = map[this.key(p)] || p; count.set(t, (count.get(t) || 0) + 1); } }
      if (count.size <= 60) { c.map = map; c.options = [...count.entries()].sort((x, y) => y[1] - x[1]).map(e => e[0]); if (!['select', 'multiselect'].includes(c.type) && count.size <= 40 && a.type !== 'text' && a.type !== 'textarea') c.type = a.type === 'multiselect' ? 'multiselect' : 'select'; }
    }
    if (this.TYPES.some(t => t[0] === a.type) && a.type !== c.type && (['select', 'multiselect'].includes(a.type) ? c.options.length : true) && fits(a.type, c)) c.type = a.type;
    /* составной столбец: новые поля из частей; если хоть одно значение не разобрано, исходный столбец остаётся как текст */
    if (Array.isArray(a.split) && a.split.length >= 2) {
      const parts = a.split.filter(p => p && p.label && p.values && typeof p.values === 'object').slice(0, 4);
      const keyed = parts.map(p => Object.fromEntries(Object.entries(p.values).map(([raw, val]) => [this.key(raw), String(val ?? '').trim()])));
      const covered = values.filter(v => keyed.some(m => m[this.key(v)])).length;
      if (parts.length >= 2 && values.length && covered / values.length >= .5) {
        const used = new Set(st.cols.map(x => x.key));
        parts.forEach((p, n) => {
          const ni = st.table.head.length;
          st.table.head.push(p.label);
          for (const r of st.table.rows) r[ni] = keyed[n][this.key(this.blank(r[c.i]))] || '';
          const vals = st.table.rows.map(r => r[ni]);
          const d = this.detect(p.label, vals);
          const type = this.TYPES.some(t => t[0] === p.type) ? p.type : d.type;
          const col = { i: ni, head: c.head + ' → ' + p.label, label: String(p.label).slice(0, 120), role: '', type: d.type, options: d.options || [], map: d.map || {}, bin: !!d.bin, sep: d.sep || ';', serial: this.dateish(p.label),
            group: this.GROUPS.some(g => g[0] === p.group) ? p.group : c.group, key: this.slug(p.label, used), skip: !vals.some(Boolean), filled: vals.filter(Boolean).length, sample: [...new Set(vals.filter(Boolean))].slice(0, 3), derived: c.i };
          if (type !== col.type && (type === 'select' || type === 'multiselect' ? col.options.length : true)) { const t = { ...col, type }; if (vals.filter(Boolean).every(v => !this.convert(t, v).bad)) col.type = type; }
          st.cols.splice(st.cols.indexOf(c) + 1 + n, 0, col);
        });
        if (covered === values.length) c.skip = true; else c.label = c.label + ' (как в таблице)';
        c.splitInto = parts.length;
      }
    }
    return true;
  }
};

Routes.migrate = async (main) => {
  if (!can('design')) { main.innerHTML = '<div class="head"><h1>Перенести мой регистр</h1></div><div class="card"><p class="muted">Перенос доступен руководителю регистра и администратору.</p></div>'; return; }
  const st = Migrate.st;
  main.innerHTML = `<div class="head"><h1>Перенести мой регистр</h1></div>
    <section class="card" id="mgStart"><p>Загрузите таблицу, в которой вы сейчас ведёте регистр: <b>Excel</b> (.xlsx), <b>CSV</b>, <b>Word</b> (.docx) с таблицей или экспорт базы <b>Notion</b> (CSV или ZIP: в Notion «Export», формат «Markdown & CSV»).
      Строка таблицы это пациент или случай, столбцы это поля. AddAll прочитает всю таблицу, сам определит типы полей и разложит столбцы по формам. Перед переносом вы увидите превью и сможете всё поправить.</p>
      <div class="row"><input type="file" id="mgFile" class="inp" accept=".xlsx,.csv,.tsv,.txt,.docx,.zip">${TRAIN ? '<button class="btn" id="mgDemo">Попробовать на учебной таблице</button>' : ''}<span class="muted small" id="mgMsg"></span></div></section>
    <div id="mgBody"></div>`;
  $('#mgFile', main).onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    $('#mgMsg', main).textContent = 'Читаю файл…';
    try {
      const table = await Migrate.read(file);
      if (!table.rows.length) throw new Error('В таблице нет строк с данными');
      Migrate.st = Migrate.analyze(table, Migrate.innerName || file.name);
      Migrate.aiBusy = '';
      $('#mgMsg', main).textContent = '';
      draw();
      Migrate.autoAI();
    } catch (error) { $('#mgMsg', main).textContent = ''; toast(error.message, 'err'); }
  };
  const demo = $('#mgDemo', main);
  if (demo) demo.onclick = () => { Migrate.demo(); draw(); Migrate.autoAI(); };
  const draw = () => {
    const s = Migrate.st; if (!s) return;
    const sum = Migrate.summary(s);
    const gopt = c => `<option value="">в форму…</option>${Migrate.GROUPS.map(([id, n]) => `<option value="${id}" ${c.group === id && !c.role ? 'selected' : ''}>${esc(n)}</option>`).join('')}`;
    const ropt = c => Migrate.PATIENT.map(([k, n]) => `<option value="${k}" ${c.role === k ? 'selected' : ''}>${k ? 'пациент: ' + esc(n) : 'поле формы'}</option>`).join('');
    const topt = c => Migrate.TYPES.map(([k, n]) => `<option value="${k}" ${c.type === k ? 'selected' : ''}>${n}</option>`).join('');
    $('#mgBody', main).innerHTML = `
      <section class="card" id="mgSummary"><div class="row between"><h3 style="margin:0">Превью переноса</h3>${Migrate.aiOn() ? `<button class="btn ai" id="mgAI" ${Migrate.aiBusy ? 'disabled' : ''}>✦ ${s.aiDone ? 'Ещё раз навести порядок с ИИ' : 'Навести порядок с ИИ'}</button>` : ''}</div>
        <p class="small" id="mgAIStat" style="margin:4px 0;color:var(--accent,#6b55d6)">${Migrate.aiBusy ? esc(Migrate.aiBusy) : s.aiDone ? '✦ ИИ навёл порядок: подписи, формы, единые варианты списков, составные столбцы разложены на поля. Проверьте и поправьте при необходимости.' : ''}</p>
        ${(s.notes || []).length ? `<ul class="small muted" id="mgNotes" style="margin:4px 0 8px 18px">${s.notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
        <div class="fld"><label class="flab">Название регистра</label><input class="inp" id="mgName" value="${esc(s.name)}"></div>
        <div class="kpis" style="display:flex;gap:18px;flex-wrap:wrap;margin:8px 0">
          <div><b style="font-size:22px">${s.table.rows.length}</b><div class="muted small">строк в таблице</div></div>
          <div><b style="font-size:22px">${sum.patients}</b><div class="muted small">пациентов</div></div>
          <div><b style="font-size:22px">${sum.records}</b><div class="muted small">записей в формах</div></div>
          <div><b style="font-size:22px">${sum.plan.forms.length}</b><div class="muted small">форм</div></div>
          <div><b style="font-size:22px;color:${sum.bad.length ? 'var(--due)' : 'inherit'}">${sum.bad.length}</b><div class="muted small">нераспознанных значений</div></div></div>
        <p class="muted small">Формы: ${sum.plan.forms.map(f => `<b>${esc(f.name)}</b> (${f.fields.length})`).join(', ') || 'нет'}. ${s.cols.some(c => c.role === 'localId' && !c.skip) ? 'Пациенты объединяются по № истории болезни.' : 'Столбца с № ИБ нет: пациенты объединяются по ФИО и дате рождения, номер назначается сам.'}</p>
        ${sum.bad.length ? `<details><summary>Что не распознано (первые 20)</summary><table class="tbl small"><thead><tr><th>Строка</th><th>Столбец</th><th>Значение</th><th>Ожидалось</th></tr></thead><tbody>${sum.bad.slice(0, 20).map(b => `<tr><td>${b.r + 2}</td><td>${esc(b.c.head)}</td><td>${esc(String(b.raw))}</td><td>${Migrate.TYPES.find(t => t[0] === b.c.type)?.[1]}</td></tr>`).join('')}</tbody></table>
          <p class="muted small">Эти ячейки перенесутся пустыми, на каждую заведётся запрос по данным с исходным значением. Если почти все значения столбца не распознаны, смените тип столбца на «текст».</p></details>` : ''}</section>
      <section class="card" id="mgCols"><h3>Столбцы</h3><p class="muted small">Проверьте, куда идёт каждый столбец. Тип и варианты списка определены по реальным значениям всей таблицы.</p>
        <div style="overflow-x:auto"><table class="tbl small" id="mgTable"><thead><tr><th>Столбец</th><th>Примеры</th><th>Куда</th><th>Форма</th><th>Тип</th><th>Подпись поля</th></tr></thead><tbody>
        ${s.cols.map(c => `<tr data-i="${c.i}" class="${c.skip ? 'muted' : ''}"><td><b>${esc(c.head)}</b><div class="muted small">заполнено ${c.filled} из ${s.table.rows.length}</div></td>
          <td class="small">${(['select', 'multiselect'].includes(c.type) && c.options.length ? c.options.slice(0, 4) : c.sample.map(x => c.type === 'date' && Migrate.day(x, c.serial) ? fmtDate(Migrate.day(x, c.serial)) : x)).map(x => esc(String(x).slice(0, 40))).join('<br>')}${c.options.length && ['select', 'multiselect'].includes(c.type) ? `<div class="muted small">вариантов: ${c.options.length}</div>` : ''}${c.derived != null ? '<div class="muted small">✦ выделено ИИ из составного столбца</div>' : ''}</td>
          <td><select class="inp" data-k="role"><option value="__skip" ${c.skip ? 'selected' : ''}>не переносить</option>${ropt(c).replace('<option value="" ', `<option value="" ${c.skip ? '' : ''}`)}</select></td>
          <td>${c.role ? '<span class="muted small">карточка пациента</span>' : `<select class="inp" data-k="group" ${c.skip ? 'disabled' : ''}>${gopt(c)}</select>`}</td>
          <td>${c.role ? '' : `<select class="inp" data-k="type" ${c.skip ? 'disabled' : ''}>${topt(c)}</select>`}</td>
          <td>${c.role ? '' : `<input class="inp" data-k="label" value="${esc(c.label)}" ${c.skip ? 'disabled' : ''}>`}</td></tr>`).join('')}</tbody></table></div></section>
      <section class="card"><div class="row"><button class="btn primary" id="mgGo">Создать регистр и перенести данные</button><span class="muted small" id="mgProg"></span></div>
        <p class="muted small">Регистр создаётся как черновик: структуру можно доработать в конструкторе, данные останутся.</p></section>`;
    $('#mgName', main).oninput = e => { s.name = e.target.value; };
    $('#mgTable', main).onchange = e => {
      const tr = e.target.closest('tr[data-i]'); if (!tr) return;
      const c = s.cols.find(x => x.i === Number(tr.dataset.i)); const k = e.target.dataset.k, v = e.target.value;
      if (k === 'role') { c.skip = v === '__skip'; c.role = c.skip ? '' : v; if (!c.role && !c.group) c.group = Migrate.group(c.head); }
      else if (k === 'group') c.group = v || 'base';
      else if (k === 'type') { c.type = v; if ((v === 'select' || v === 'multiselect') && !c.options.length) Object.assign(c, Migrate.canon(s.table.rows.map(r => Migrate.blank(r[c.i])).filter(Boolean))); }
      else if (k === 'label') { c.label = v; return; }
      draw();
    };
    $('#mgTable', main).oninput = e => { if (e.target.dataset.k === 'label') { const c = s.cols.find(x => x.i === Number(e.target.closest('tr').dataset.i)); c.label = e.target.value; } };
    const ai = $('#mgAI', main);
    if (ai) ai.onclick = () => runAI();
    if (Migrate.aiBusy) { const go = $('#mgGo', main); if (go) go.disabled = true; }
    if (ai) ai.onclick = async () => { ai.disabled = true; ai.textContent = 'ИИ думает…'; try { const n = await Migrate.refineAI(s); toast('ИИ уточнил столбцов: ' + n); draw(); } catch (error) { toast('ИИ: ' + error.message, 'err'); ai.disabled = false; } };
    $('#mgGo', main).onclick = async () => {
      if (!s.name.trim()) return toast('Укажите название регистра', 'err');
      if (!Migrate.plan(s).forms.length) return toast('Ни один столбец не попадает в формы', 'err');
      const btn = $('#mgGo', main); btn.disabled = true;
      try {
        const res = await Migrate.commit(s, (i, n, what) => { $('#mgProg', main).textContent = what === 'готово' ? 'Завершаю…' : `Перенос (${what}): ${i} из ${n}`; });
        Migrate.st = null;
        $('#mgBody', main).innerHTML = `<section class="card" id="mgDone"><h3>Регистр перенесён</h3>
          <p>Создан регистр <b>${esc(res.reg.name)}</b>: пациентов ${res.patients}, записей ${res.events}.${res.bad.length ? ` Не распознано значений: ${res.bad.length}, на них заведены запросы по данным.` : ' Все значения распознаны.'}</p>
          <div class="row"><a class="btn primary" href="#list/${esc(res.reg.id)}">Открыть пациентов</a><a class="btn" href="#registry/${esc(res.reg.id)}">Структура регистра</a>${res.bad.length ? '<a class="btn" href="#queries">Запросы по данным</a>' : ''}</div></section>`;
        if (typeof App.nav === 'function') App.nav();
      } catch (error) { toast(error.message, 'err'); btn.disabled = false; }
    };
  };
  /* ИИ сам наводит порядок сразу после загрузки файла; без ИИ всё работает на правилах */
  const runAI = async () => {
    const s = Migrate.st; if (!s || Migrate.aiBusy) return;
    Migrate.aiBusy = '✦ ИИ разбирается в таблице…'; draw();
    try {
      const n = await Migrate.refineAI(s, (k, total) => { Migrate.aiBusy = `✦ ИИ разбирается в таблице: часть ${k} из ${total}…`; const el = $('#mgAIStat', main); if (el) el.textContent = Migrate.aiBusy; });
      Migrate.aiBusy = '';
      if (Migrate.st === s) { draw(); toast('ИИ навёл порядок в столбцах: ' + n); }
    } catch (error) { Migrate.aiBusy = ''; if (Migrate.st === s) { s.aiDone = false; draw(); const el = $('#mgAIStat', main); if (el) el.textContent = 'ИИ сейчас недоступен (' + error.message + '). Таблица разобрана по правилам, можно переносить.'; } }
  };
  Migrate.autoAI = () => { if (Migrate.aiOn() && Migrate.st && !Migrate.st.aiDone) runAI(); };
  if (st) draw();
};
ROUTE_GROUP.migrate = 'Регистры';
NAV_ICONS.migrate = NAV_ICONS.migrate || '<path d="M4 7h11M11 3l4 4-4 4M20 17H9M13 13l-4 4 4 4"/>';
{
  const previous = navGroups;
  navGroups = async function () {
    const groups = await previous();
    const regs = groups.find(g => g.id === 'regs');
    if (regs?.items && can('design') && !regs.items.some(x => x && x.r === 'migrate')) {
      const at = regs.items.findIndex(x => x && x.r === 'registries/new');
      regs.items.splice(at < 0 ? regs.items.length : at + 1, 0, { r: 'migrate', t: 'Перенести мой регистр', i: '⇄' });
    }
    return groups;
  };
}
{
  const previous = Routes.registries;
  Routes.registries = async function (main, ...rest) {
    await previous(main, ...rest);
    const head = $('.head', main);
    if (head && can('design') && !$('#mgOpen', main)) { head.insertAdjacentHTML('beforeend', '<a class="btn" id="mgOpen" href="#migrate">Перенести мой регистр</a>'); }
  };
}

/* учебный режим: урок «Перенос своего регистра» сразу после главы «Регистры» */
if (typeof TRAINING_CHAPTERS !== 'undefined' && typeof TrainingGuide === 'object') {
  const at = TRAINING_CHAPTERS.findIndex(c => c.id === 'registries');
  const show = async () => { if (!Migrate.st) { Migrate.demo(); if (location.hash === '#migrate') await App.route(); } };
  TRAINING_CHAPTERS.splice(at < 0 ? TRAINING_CHAPTERS.length - 1 : at + 1, 0, { id: 'migrate', name: 'Перенос своего регистра', page: 'migrate', go: 'migrate', steps: [
    { t: '#mgStart', title: 'Перенести мой регистр', text: 'Если регистр уже ведётся в Excel, CSV, Word или Notion, его не нужно вбивать заново. Загрузите файл, и AddAll сам создаст регистр с формами и перенесёт всех пациентов. Для Notion: в базе «Export», формат «Markdown & CSV», загрузите получившийся ZIP. Старые .xls и .doc сначала пересохраните как .xlsx и .docx.' },
    { t: '#mgDemo', opt: true, title: 'Учебная таблица', text: 'В учебном режиме можно не искать свой файл: эта кнопка загружает вымышленный регистр отделения на 13 строк, с типичными огрехами старых таблиц (повтор строки, «200-250» вместо числа, разное написание одного варианта).' },
    { t: '#mgSummary', act: show, title: 'Превью переноса', text: 'Мастер прочитал всю таблицу. Сверху итог: сколько строк, сколько получится пациентов (строки одного пациента объединяются по № ИБ, а без него по ФИО и дате рождения), сколько записей в формах и сколько значений не распознано. Название регистра можно поменять здесь же.' },
    { t: '#mgSummary details', opt: true, act: show, title: 'Нераспознанные значения', text: 'Здесь видно, что именно не подошло: например «200-250» в числовом столбце кровопотери. Такие ячейки не теряются: они переносятся пустыми, а на каждую открывается запрос по данным с исходным значением, чтобы потом внести правильное.' },
    { t: '#mgTable', act: show, title: 'Столбцы', text: 'Каждый столбец таблицы с примерами значений. «Куда»: в карточку пациента (№ ИБ, ФИО, дата рождения, пол, ИИН узнаются сами), в поле формы или «не переносить». «Форма»: в какую форму попадёт поле (диагноз, операция, осложнения, патоморфология, выписка, наблюдение). «Тип»: дата, число, да/нет, список, текст; варианты списка взяты из ваших же значений, «лапароскопический» и «Лапароскопический» считаются одним. Подпись поля можно переписать понятнее.' },
    { t: '#mgAI', opt: true, act: show, title: 'ИИ наводит порядок', text: 'Сразу после загрузки ИИ сам разбирается в таблице: даёт полям понятные названия, сводит синонимы, сокращения и опечатки к одному варианту («ЛС ПРПК», «лапароскоп. ПРПК» и «Лапароскопическая ПРПК» становятся одним), раскладывает составной столбец («Лапароскопическая ПРПК») на отдельные поля (доступ и операция), убирает служебные столбцы. В ИИ уходят только заголовки и варианты значений, без ФИО и дат рождения. Без ИИ мастер работает на правилах: склеивает листы, понимает шапку в две строки, объединённые ячейки, «Итого», прочерки и «н/д». Кнопкой можно запустить ИИ ещё раз.' },
    { t: '#mgGo', act: show, title: 'Создать регистр', text: 'Одна кнопка создаёт регистр со статусом «черновик» и переносит всех пациентов и записи. После переноса откроются ссылки: пациенты, структура регистра в конструкторе (её можно доработать, данные останутся) и запросы по нераспознанным значениям. В учебном режиме можно нажать и посмотреть результат.' }
  ] });
  TrainingGuide.steps = TRAINING_CHAPTERS.flatMap((chapter, c) => chapter.steps.map((step, i) => ({ ...step, chapter, c, i })));
}
