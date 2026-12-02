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
    const tables = [...doc.getElementsByTagNameNS(W, 'tbl')].map(tbl => [...tbl.getElementsByTagNameNS(W, 'tr')].filter(tr => tr.parentNode === tbl).map(tr =>
      [...tr.getElementsByTagNameNS(W, 'tc')].filter(tc => tc.parentNode === tr).map(tc => [...tc.getElementsByTagNameNS(W, 'p')].map(pp => [...pp.getElementsByTagNameNS(W, 't')].map(t => t.textContent).join('')).filter(Boolean).join(' ').trim())));
    const best = tables.sort((a, b) => b.length * (b[0]?.length || 0) - a.length * (a[0]?.length || 0))[0];
    if (!best || best.length < 2) throw new Error('В документе Word нет таблицы с данными. Регистр переносится из таблицы: строка на пациента или на случай, столбцы это поля');
    return best;
  },
  async notionZip(file) {
    const files = await this.unzip(file, n => /\.csv$/i.test(n) || /\.zip$/i.test(n));
    const csv = Object.keys(files).filter(n => /\.csv$/i.test(n)).sort((a, b) => (/_all\.csv$/i.test(b) - /_all\.csv$/i.test(a)) || files[b].length - files[a].length)[0];
    if (csv) this.innerName = csv.split('/').pop().replace(/_all\.csv$/i, '.csv');
    if (csv) return parseCSV(new TextDecoder().decode(files[csv]).replace(/^\uFEFF/, ''));
    const inner = Object.keys(files).find(n => /\.zip$/i.test(n));
    if (inner) return this.notionZip(new File([files[inner]], inner));
    throw new Error('В архиве не найдена таблица CSV. Экспортируйте базу Notion в формате Markdown & CSV');
  },
  async read(file) {
    const name = file.name.toLowerCase();
    this.innerName = '';
    let rows;
    if (name.endsWith('.xlsx')) rows = await Recon.xlsx(file);
    else if (name.endsWith('.docx')) rows = await this.docxTable(file);
    else if (name.endsWith('.zip')) rows = await this.notionZip(file);
    else if (/\.(csv|tsv|txt)$/.test(name)) {
      const text = (await file.text()).replace(/^\uFEFF/, '');
      rows = name.endsWith('.tsv') || (text.split('\n')[0].split('\t').length > 2 && !text.split('\n')[0].includes(';')) ? text.split(/\r?\n/).map(l => l.split('\t')) : parseCSV(text);
    } else if (name.endsWith('.xls') || name.endsWith('.doc')) throw new Error('Старый формат .xls или .doc: откройте файл и сохраните как .xlsx или .docx');
    else throw new Error('Поддерживаются Excel (.xlsx), CSV, Word (.docx) с таблицей и экспорт Notion (.csv или .zip)');
    rows = (rows || []).map(r => (r || []).map(c => String(c ?? '').trim())).filter(r => r.some(Boolean));
    /* строка заголовков: первая, где заполнено больше половины столбцов */
    const width = Math.max(...rows.slice(0, 30).map(r => r.length));
    const hi = Math.max(0, rows.findIndex(r => r.filter(Boolean).length >= Math.max(2, width / 2)));
    const head = rows[hi].map((h, i) => h || 'Столбец ' + (i + 1));
    return { head, rows: rows.slice(hi + 1).map(r => head.map((_, i) => r[i] ?? '')).filter(r => r.some(Boolean)) };
  },

  /* ---------- распознавание ---------- */
  num(v) { const s = String(v).replace(/\s/g, '').replace(',', '.'); return /^[-+]?\d+(\.\d+)?$/.test(s) ? Number(s) : null; },
  yes(v) { const s = String(v).trim().toLowerCase(); return ['да', 'yes', 'y', '+', 'true', 'есть', 'имеется', 'д'].includes(s) ? 'да' : ['нет', 'no', 'n', '-', 'false', 'отсутствует', 'н'].includes(s) ? 'нет' : null; },
  day(v) { return Recon.day(v) || ''; },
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
    if (/^фио$|ф\.и\.о|фио пациента|^пациент$/.test(s)) return 'fio';
    if (/^фамилия/.test(s)) return 'lastName';
    if (/^имя$/.test(s)) return 'firstName';
    if (/^отчество/.test(s)) return 'middleName';
    if (/дата рожд|д\.р\.|^др$|birth/.test(s)) return 'birthDate';
    if (/^пол$|^пол\b|^sex|gender/.test(s)) return 'sex';
    return '';
  },
  detect(h, values) {
    const v = values.filter(x => x !== '');
    if (!v.length) return { type: 'text' };
    const share = f => v.filter(f).length / v.length;
    if (share(x => this.day(x)) >= .85 && !share(x => this.num(x) != null && !/^\d{5}$/.test(x))) return { type: 'date' };
    if (share(x => this.yes(x)) >= .95) return { type: 'yesno' };
    const distinct = [...new Set(v)];
    if (/коммент|примеч|описан|заключен|протокол|замечан|note|comment/i.test(h)) return { type: v.reduce((s, x) => s + x.length, 0) / v.length > 60 ? 'textarea' : 'text' };
    if (share(x => this.num(x) != null) >= .8 && !(distinct.length <= 6 && /степен|класс|grade|стади|asa|ecog/i.test(h))) return { type: 'number' };
    const multi = v.filter(x => /[;\n]/.test(x));
    if (multi.length / v.length > .2) {
      const parts = new Set(v.flatMap(x => x.split(/[;\n]/).map(s => s.trim()).filter(Boolean)));
      if (parts.size <= 25) return { type: 'multiselect', options: this.opts(v.flatMap(x => x.split(/[;\n]/).map(s => s.trim()).filter(Boolean))) };
    }
    const avg = v.reduce((s, x) => s + x.length, 0) / v.length;
    const fewKinds = new Set(v.map(x => x.toLowerCase())).size;
    if (fewKinds <= 25 && avg < 40 && (fewKinds <= Math.max(3, v.length * .5) || (v.length <= 30 && fewKinds <= 8 && avg < 25))) return { type: 'select', options: this.opts(v) };
    return { type: avg > 60 ? 'textarea' : 'text' };
  },
  /* варианты списка из реальных значений: по частоте, одинаковые без учёта регистра объединяются */
  opts(values) {
    const by = new Map();
    for (const x of values) { const k = x.toLowerCase(); const e = by.get(k) || { v: x, n: 0 }; e.n++; by.set(k, e); }
    return [...by.values()].sort((a, b) => b.n - a.n).map(e => e.v);
  },
  group(h) {
    for (const [id, , , re] of this.GROUPS.slice(1)) if (re.test(h)) return id;
    return 'base';
  },
  analyze(table, fileName) {
    const used = new Set();
    const cols = table.head.map((h, i) => {
      const values = table.rows.map(r => r[i] || '');
      const role = this.patientRole(h);
      const d = this.detect(h, values);
      return { i, head: h, label: h, role, type: d.type, options: d.options || [], group: role ? '' : this.group(h), key: this.slug(h, used), skip: !values.some(Boolean),
        filled: values.filter(Boolean).length, sample: [...new Set(values.filter(Boolean))].slice(0, 3) };
    });
    /* если нет отдельной даты события, форма получает дату операции/включения из ближайшего столбца-даты */
    const name = (fileName || 'Мой регистр').replace(/\.[^.]+$/, '').replace(/\s+[0-9a-f]{32}$/i, '').replace(/\s+[0-9a-f]{6,}$/i, '').replace(/[_-]+/g, ' ').trim();
    return { table, cols, name: name.charAt(0).toUpperCase() + name.slice(1), fileName };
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
    reg.eventTypes = plan.forms.map(f => ({ id: f.id, name: f.name, color: f.color, single: f.single, dateLabel: f.dateCol ? f.dateCol.label : 'Дата', sections: [{ id: uid('s'), title: f.name, fields: f.fields.filter(c => c !== f.dateCol).map(c => this.field(c)) }] }));
    if (!reg.eventTypes.length) reg.eventTypes = blankRegistry('x').eventTypes;
    reg.keyDates = { start: reg.eventTypes.find(e => e.id === 'op')?.id || reg.eventTypes[0].id };
    reg.migration = { file: st.fileName || '', at: nowISO(), rows: st.table.rows.length };
    return reg;
  },
  convert(c, raw) {
    const v = String(raw ?? '').trim();
    if (!v) return { empty: true };
    switch (c.type) {
      case 'number': { const n = this.num(v); return n == null ? { bad: true } : { v: n }; }
      case 'date': { const d = this.day(v); return d ? { v: d } : { bad: true }; }
      case 'yesno': { const y = this.yes(v); return y ? { v: y } : { bad: true }; }
      case 'select': { const o = c.options.find(x => x.toLowerCase() === v.toLowerCase()); return o ? { v: o } : { bad: true }; }
      case 'multiselect': { const parts = v.split(/[;\n]/).map(s => s.trim()).filter(Boolean); const ok = parts.map(p => c.options.find(x => x.toLowerCase() === p.toLowerCase())); return ok.every(Boolean) ? { v: ok } : { bad: true }; }
      default: return { v };
    }
  },
  person(st, row) {
    const get = role => { const c = st.cols.find(x => !x.skip && x.role === role); return c ? String(row[c.i] || '').trim() : ''; };
    let last = get('lastName'), first = get('firstName'), middle = get('middleName');
    const fio = get('fio');
    if (fio && !last) [last = '', first = '', middle = ''] = fio.split(/\s+/);
    const sexRaw = get('sex').toLowerCase();
    const sex = /^(м|муж|m|male)/.test(sexRaw) ? 'М' : /^(ж|жен|f|female)/.test(sexRaw) ? 'Ж' : '';
    return { localId: get('localId'), lastName: last, firstName: first, middleName: middle, birthDate: this.day(get('birthDate')) || '', sex, iin: get('iin').replace(/\D/g, '') };
  },
  summary(st) {
    const plan = this.plan(st);
    const keys = new Set(), bad = [];
    let records = 0;
    for (const [r, row] of st.table.rows.entries()) {
      const p = this.person(st, row);
      keys.add(p.localId || [p.lastName, p.firstName, p.birthDate].join('|') || 'row' + r);
      for (const f of plan.forms) {
        let any = false;
        for (const c of f.fields) { const x = this.convert(c, row[c.i]); if (!x.empty) any = true; if (x.bad) bad.push({ r, c, raw: row[c.i] }); }
        if (any) records++;
      }
    }
    return { plan, patients: keys.size, records, bad };
  },
  async commit(st, onStep = () => {}) {
    const { plan } = this.summary(st);
    const reg = await DB.put('registries', this.registry(st, plan), 'перенос регистра из файла');
    const center = Auth.user.center || '';
    const patients = new Map();
    let events = 0, queries = 0;
    const seen = new Set();
    const bad = [];
    for (const [r, row] of st.table.rows.entries()) {
      if (r % 25 === 0) onStep(r, st.table.rows.length);
      const p = this.person(st, row);
      const key = p.localId || [p.lastName, p.firstName, p.birthDate].join('|') || 'row' + r;
      let patient = patients.get(key);
      if (!patient) {
        patient = await DB.put('patients', { registryId: reg.id, localId: p.localId || 'M-' + String(patients.size + 1).padStart(4, '0'), lastName: p.lastName || 'Без фамилии', firstName: p.firstName || '',
          middleName: p.middleName || '', birthDate: p.birthDate || '', sex: p.sex || '', ...(p.iin ? { iin: p.iin } : {}), consent: 'получено', vital: 'жив', center, data: {}, migrated: true }, 'перенос: пациент');
        patients.set(key, patient);
      }
      const firstDate = plan.anyDate ? this.day(row[plan.anyDate.i]) : '';
      for (const f of plan.forms) {
        const data = {}; const rowBad = [];
        for (const c of f.fields) {
          if (c === f.dateCol) continue;
          const x = this.convert(c, row[c.i]);
          if (x.bad) rowBad.push({ c, raw: String(row[c.i]).trim() }); else if (!x.empty) data[c.key] = x.v;
        }
        if (!Object.keys(data).length && !rowBad.length) continue;
        /* полностью повторяющаяся строка того же пациента не создаёт вторую такую же запись */
        const sig = patient.id + '|' + f.id + '|' + JSON.stringify(data) + '|' + rowBad.map(b => b.raw).join('|');
        if (seen.has(sig)) continue;
        seen.add(sig);
        const date = (f.dateCol && this.day(row[f.dateCol.i])) || firstDate || today();
        const ev = await DB.put('events', { registryId: reg.id, patientId: patient.id, type: f.id, date, data, status: 'завершено', schemaVersion: reg.version, migrated: true }, 'перенос: запись');
        events++;
        for (const b of rowBad) {
          bad.push({ row: r + 2, col: b.c.head, raw: b.raw, patient: pname(patient) });
          if (queries < 500) {
            await DB.put('queries', { eventId: ev.id, patientId: patient.id, registryId: reg.id, fieldKey: b.c.key, fieldLabel: b.c.label || b.c.head, valueAtRaise: b.raw, status: 'открыт', to: Auth.user.id,
              thread: [{ by: Auth.user.id, name: Auth.user.name, ts: nowISO(), text: `При переносе из файла значение «${b.raw}» (строка ${r + 2}, столбец «${b.c.head}») не распознано как ${this.TYPES.find(t => t[0] === b.c.type)?.[1] || b.c.type}. Внесите правильное значение.` }] }, 'перенос: нераспознанное значение');
            queries++;
          }
        }
      }
    }
    onStep(st.table.rows.length, st.table.rows.length);
    await Audit.log('перенос регистра из файла «' + (st.fileName || '') + '»: пациентов ' + patients.size + ', записей ' + events, 'registries', reg.id, null, null);
    return { reg, patients: patients.size, events, queries, bad };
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
      i === 4 ? 'около 200' : String(100 + i * 25), i === 6 ? 'да' : 'нет', ['0', 'I', 'II', 'IIIa', '0', 'I', 'IIIb', '0', 'II', '0', 'I', '0'][i], ['T2', 'T3', 'T3', 'T4a', 'T1', 'T3', 'T2', 'T3', 'T4b', 'T3', 'T2', 'T3'][i],
      String(10 + (i * 3) % 14), String(6 + (i * 5) % 11), i === 8 ? 'да' : 'нет', i % 4 === 1 ? 'учебная строка' : '']);
    rows.push([...rows[2]]); /* повтор строки, как бывает в старых таблицах */
    return { head, rows };
  },
  demo() { this.st = this.analyze(this.sample(), 'Учебный регистр отделения.xlsx'); this.innerName = ''; },

  /* ---------- ИИ (необязательно): подписи и раскладка по формам ---------- */
  async refineAI(st) {
    const groups = this.GROUPS.map(g => g[0] + ': ' + g[1]).join('; ');
    const cols = st.cols.filter(c => !c.skip && !c.role).map(c => ({ i: c.i, head: c.head, type: c.type, sample: c.sample }));
    const prompt = `Ты помогаешь перенести клинический регистр из таблицы. Для каждого столбца предложи понятную подпись поля на русском (коротко, без сокращений, если они непонятны) и группу (форму) из списка: ${groups}.
Ответь только JSON-массивом вида [{"i": номер, "label": "подпись", "group": "код группы"}]. Столбцы: ${JSON.stringify(cols)}`;
    const text = await AI.call(prompt, {});
    const arr = JSON.parse((text.match(/\[[\s\S]*\]/) || ['[]'])[0]);
    for (const a of arr) {
      const c = st.cols.find(x => x.i === a.i); if (!c) continue;
      if (a.label) c.label = String(a.label).slice(0, 120);
      if (this.GROUPS.some(g => g[0] === a.group)) c.group = a.group;
    }
    return arr.length;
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
      $('#mgMsg', main).textContent = '';
      draw();
    } catch (error) { $('#mgMsg', main).textContent = ''; toast(error.message, 'err'); }
  };
  const demo = $('#mgDemo', main);
  if (demo) demo.onclick = () => { Migrate.demo(); draw(); };
  const draw = () => {
    const s = Migrate.st; if (!s) return;
    const sum = Migrate.summary(s);
    const gopt = c => `<option value="">в форму…</option>${Migrate.GROUPS.map(([id, n]) => `<option value="${id}" ${c.group === id && !c.role ? 'selected' : ''}>${esc(n)}</option>`).join('')}`;
    const ropt = c => Migrate.PATIENT.map(([k, n]) => `<option value="${k}" ${c.role === k ? 'selected' : ''}>${k ? 'пациент: ' + esc(n) : 'поле формы'}</option>`).join('');
    const topt = c => Migrate.TYPES.map(([k, n]) => `<option value="${k}" ${c.type === k ? 'selected' : ''}>${n}</option>`).join('');
    $('#mgBody', main).innerHTML = `
      <section class="card" id="mgSummary"><div class="row between"><h3 style="margin:0">Превью переноса</h3>${AI.ready() ? '<button class="btn ai" id="mgAI">✦ Уточнить подписи и формы с ИИ</button>' : ''}</div>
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
          <td class="small">${c.sample.map(x => esc(String(x).slice(0, 40))).join('<br>')}${c.options.length ? `<div class="muted small">вариантов: ${c.options.length}</div>` : ''}</td>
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
      else if (k === 'type') { c.type = v; if ((v === 'select' || v === 'multiselect') && !c.options.length) c.options = Migrate.opts(s.table.rows.map(r => r[c.i]).filter(Boolean)); }
      else if (k === 'label') { c.label = v; return; }
      draw();
    };
    $('#mgTable', main).oninput = e => { if (e.target.dataset.k === 'label') { const c = s.cols.find(x => x.i === Number(e.target.closest('tr').dataset.i)); c.label = e.target.value; } };
    const ai = $('#mgAI', main);
    if (ai) ai.onclick = async () => { ai.disabled = true; ai.textContent = 'ИИ думает…'; try { const n = await Migrate.refineAI(s); toast('ИИ уточнил столбцов: ' + n); draw(); } catch (error) { toast('ИИ: ' + error.message, 'err'); ai.disabled = false; } };
    $('#mgGo', main).onclick = async () => {
      if (!s.name.trim()) return toast('Укажите название регистра', 'err');
      if (!Migrate.plan(s).forms.length) return toast('Ни один столбец не попадает в формы', 'err');
      const btn = $('#mgGo', main); btn.disabled = true;
      try {
        const res = await Migrate.commit(s, (i, n) => { $('#mgProg', main).textContent = `Перенос: ${i} из ${n} строк`; });
        Migrate.st = null;
        $('#mgBody', main).innerHTML = `<section class="card" id="mgDone"><h3>Регистр перенесён</h3>
          <p>Создан регистр <b>${esc(res.reg.name)}</b>: пациентов ${res.patients}, записей ${res.events}.${res.bad.length ? ` Не распознано значений: ${res.bad.length}, на них заведены запросы по данным.` : ' Все значения распознаны.'}</p>
          <div class="row"><a class="btn primary" href="#list/${esc(res.reg.id)}">Открыть пациентов</a><a class="btn" href="#registry/${esc(res.reg.id)}">Структура регистра</a>${res.bad.length ? '<a class="btn" href="#queries">Запросы по данным</a>' : ''}</div></section>`;
        if (typeof App.nav === 'function') App.nav();
      } catch (error) { toast(error.message, 'err'); btn.disabled = false; }
    };
  };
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
    { t: '#mgDemo', opt: true, title: 'Учебная таблица', text: 'В учебном режиме можно не искать свой файл: эта кнопка загружает вымышленный регистр отделения на 13 строк, с типичными огрехами старых таблиц (повтор строки, «около 200» вместо числа, разное написание одного варианта).' },
    { t: '#mgSummary', act: show, title: 'Превью переноса', text: 'Мастер прочитал всю таблицу. Сверху итог: сколько строк, сколько получится пациентов (строки одного пациента объединяются по № ИБ, а без него по ФИО и дате рождения), сколько записей в формах и сколько значений не распознано. Название регистра можно поменять здесь же.' },
    { t: '#mgSummary details', opt: true, act: show, title: 'Нераспознанные значения', text: 'Здесь видно, что именно не подошло: например «около 200» в числовом столбце кровопотери. Такие ячейки не теряются: они переносятся пустыми, а на каждую открывается запрос по данным с исходным значением, чтобы потом внести правильное.' },
    { t: '#mgTable', act: show, title: 'Столбцы', text: 'Каждый столбец таблицы с примерами значений. «Куда»: в карточку пациента (№ ИБ, ФИО, дата рождения, пол, ИИН узнаются сами), в поле формы или «не переносить». «Форма»: в какую форму попадёт поле (диагноз, операция, осложнения, патоморфология, выписка, наблюдение). «Тип»: дата, число, да/нет, список, текст; варианты списка взяты из ваших же значений, «лапароскопический» и «Лапароскопический» считаются одним. Подпись поля можно переписать понятнее.' },
    { t: '#mgAI', opt: true, act: show, title: 'Уточнить с ИИ', text: 'Если ИИ подключён, он предложит понятные подписи вместо сокращений и поправит, в какую форму отнести неочевидные столбцы. В ИИ уходят только заголовки и несколько примеров значений. Без ИИ мастер работает так же.' },
    { t: '#mgGo', act: show, title: 'Создать регистр', text: 'Одна кнопка создаёт регистр со статусом «черновик» и переносит всех пациентов и записи. После переноса откроются ссылки: пациенты, структура регистра в конструкторе (её можно доработать, данные останутся) и запросы по нераспознанным значениям. В учебном режиме можно нажать и посмотреть результат.' }
  ] });
  TrainingGuide.steps = TRAINING_CHAPTERS.flatMap((chapter, c) => chapter.steps.map((step, i) => ({ ...step, chapter, c, i })));
}
