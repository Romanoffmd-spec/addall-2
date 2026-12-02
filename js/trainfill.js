/* AddAll 2.0: учебная база заполняется сама при входе в учебный режим.
   Без гайда и без кнопки «Создать учебных пациентов» все разделы сразу с примерами:
   несколько регистров с пациентами из четырёх учебных больниц, «Мои данные», анкеты, запросы по данным, двойной ввод,
   точность ИИ, документы из хранилища, МДК, журналы (планировщик, МДГ, M&M) и выпуск отчёта за период.
   Выполняется один раз на учебную базу (метка trainFilled в настройках). Подключается после training.js и traininbox.js. */
'use strict';

const TrainFill = {
  VERSION: 1,
  running: null,
  ready: false,
  REGS: [['tnt', 'Учебный регистр TNT (рак прямой кишки)', 14], ['hernia', 'Учебный регистр грыж', 12], ['surgaudit', 'Учебный хирургический аудит', 14]],
  async done() { const s = await DB.get('settings', 'main'); return Math.max(s?.trainFilled || 0, Settings.data?.trainFilled || 0) >= this.VERSION; },
  /* метка хранится и в Settings.data: иначе любое сохранение настроек затирало её, и база заполнялась повторно */
  async mark() { const s = (await DB.get('settings', 'main')) || { id: 'main' }; await DB.rawPut('settings', { ...s, trainFilled: this.VERSION }); if (Settings.data) Settings.data.trainFilled = this.VERSION; },
  step: async (name, fn) => { try { await fn(); } catch (e) { console.warn('TrainFill ' + name + ':', e && e.message); } },
  /* одна вкладка заполняет базу, остальные ждут (иначе две открытые вкладки создают учебных пациентов дважды) */
  run() {
    const go = () => this.fill();
    const locked = typeof navigator !== 'undefined' && navigator.locks ? () => navigator.locks.request('addall-trainfill', go) : go;
    return (this.running ||= locked().finally(() => { this.running = null; }));
  },
  async fill() {
    if (!TRAIN || !Auth.user) return false;
    if (await this.done()) { this.ready = true; return false; }
    const note = document.createElement('div');
    note.id = 'trFillNote'; note.className = 'tr-fill'; note.setAttribute('role', 'status');
    note.innerHTML = '<i></i><span>Готовлю учебную базу: пациенты, анкеты, запросы, МДК и журналы…</span>';
    document.body.append(note);
    try {
      /* 0. в учебной базе включены все модули, чтобы можно было посмотреть каждый раздел */
      await this.step('модули', async () => {
        if (typeof MODULES !== 'object') return;
        const s = (await DB.get('settings', 'main')) || { id: 'main' };
        if (s.modules && Object.keys(MODULES).every(k => k in s.modules)) return;
        const modules = Object.fromEntries(Object.keys(MODULES).map(k => [k, true]));
        await DB.rawPut('settings', { ...s, modules });
        Settings.data.modules = modules;
        if (typeof modsApply === 'function') modsApply();
        if (typeof App.nav === 'function') await App.nav();
      });
      /* 1. регистры: учебный колоректальный и ещё несколько по шаблонам */
      await this.step('регистры', async () => {
        const have = await DB.all('registries');
        for (const [key, name] of this.REGS) {
          const id = 'training-' + key;
          if (!TEMPLATES[key] || have.some(r => r.id === id)) continue;
          const reg = TEMPLATES[key].make();
          Object.assign(reg, { id, name, createdBy: TRAIN_USER.id, center: TRAIN_USER.center, dept: TRAIN_USER.dept, status: 'активен', synthetic: true });
          await DB.rawPut('registries', reg);
        }
      });
      /* 2. пациенты: в колоректальном регистре четыре учебные больницы для сравнения учреждений */
      await this.step('пациенты', async () => {
        /* только учебные регистры платформы: созданные пользователем регистры не трогаем */
        const own = new Set(['training-example', ...this.REGS.map(x => 'training-' + x[0])]);
        const regs = (await Data.registries()).filter(r => own.has(r.id));
        for (const reg of regs) {
          const real = (await Data.patients(reg.id)).filter(p => !p.demoPatient).length;
          const want = reg.id === 'training-example' ? 32 : (this.REGS.find(x => 'training-' + x[0] === reg.id)?.[2] || 10);
          if (real >= want / 2) continue;
          await SYN.make(reg, want - real, reg.id === 'training-example' ? 'multi' : 'regular');
        }
      });
      /* 3. разделы, для которых в гайде уже есть свои учебные примеры */
      await this.step('анкеты', () => TrainingGuide.seedProms());
      await this.step('запросы', () => TrainingGuide.seedQuery());
      await this.step('двойной ввод', () => TrainingGuide.seedDouble());
      await this.step('точность ИИ', () => TrainingGuide.seedAIQuality());
      await this.step('документы', () => typeof TrainInbox === 'object' && TrainInbox.on() ? TrainInbox.seed() : null);
      /* 4. МДК: прошедшее заседание с решениями и ближайшее с пациентами на обсуждение */
      await this.step('МДК', async () => {
        if ((await DB.all('mdt')).length) return;
        const pts = (await Data.patients('training-example')).filter(p => !p.demoPatient);
        if (pts.length < 6) return;
        const summary = p => `${p.sex === 'Ж' ? 'Пациентка' : 'Пациент'} ${pname(p)}, учебный случай колоректального регистра.`;
        const decided = [['операция', 'Рекомендована передняя резекция прямой кишки с ТМЭ.'], ['неоадъювантная терапия', 'Рекомендована тотальная неоадъювантная терапия, затем повторное МДК.'], ['наблюдение', 'Клинический полный ответ: тактика наблюдения (watch and wait).']];
        await DB.put('mdt', { date: addDays(today(), -14), title: 'Онкологический консилиум', attendees: [Auth.user.id], status: 'проведено', synthetic: true,
          cases: pts.slice(0, 3).map((p, i) => ({ patientId: p.id, summary: summary(p), question: 'Тактика лечения', decisionType: decided[i][0], decision: decided[i][1] })) }, 'учебное заседание МДК');
        await DB.put('mdt', { date: addDays(today(), 7 - ((new Date().getDay() + 6) % 7) || 7), title: 'Онкологический консилиум', attendees: [Auth.user.id], status: 'запланировано', synthetic: true,
          cases: pts.slice(3, 6).map(p => ({ patientId: p.id, summary: summary(p), question: 'Определить тактику после обследования', decisionType: '', decision: '' })) }, 'учебное заседание МДК');
      });
      /* 5. журналы: планировщик, МДГ и M&M с записями по учебным пациентам */
      await this.step('журналы', async () => {
        if ((await DB.all('journals')).length || typeof JTEMPLATES !== 'object') return;
        const pts = (await Data.patients('training-example')).filter(p => !p.demoPatient).slice(6, 16);
        if (!pts.length) return;
        const mk = async (key, order) => DB.put('journals', { ...clone(JTEMPLATES[key]), order, synthetic: true }, 'учебный журнал');
        const planner = await mk('planner', 0), mdg = await mk('mdg', 1), mm = await mk('mm', 2);
        const ops = ['Передняя резекция прямой кишки', 'Правосторонняя гемиколэктомия', 'Сигмоидэктомия', 'Брюшно-промежностная экстирпация'];
        const rec = (j, data, p) => DB.put('jrecs', { journalId: j.id, patientId: p?.id || null, data: { ...(p ? { patient: p.id } : {}), ...data }, synthetic: true }, 'учебная запись журнала');
        for (const [i, p] of pts.slice(0, 5).entries()) {
          const adm = addDays(today(), i * 2 - 3);
          await rec(planner, { fio: pname(p), adm, opdate: addDays(adm, 1), op: ops[i % ops.length], status: i < 2 ? 'прооперирован' : 'записан' }, p);
        }
        for (const [i, p] of pts.slice(5, 8).entries()) await rec(mdg, { fio: pname(p), date: addDays(today(), i * 7 - 7), stage: i ? 'ждёт обсуждения' : 'обсуждён', dx: 'Рак прямой кишки (учебный)', question: 'Тактика лечения', decision: i ? '' : 'Тотальная неоадъювантная терапия' }, p);
        for (const [i, p] of pts.slice(8, 10).entries()) await rec(mm, { date: addDays(today(), -10 - i * 14), fio: pname(p), kind: i ? 'летальность' : 'осложнение', cd: i ? 'V' : 'IIIb', what: 'Учебный разбор: несостоятельность анастомоза на 5-е сутки.', why: 'Учебный пример анализа причин.', lessons: 'Учебный пример мер по результатам разбора.', status: i ? 'запланирован' : 'разобран' }, p);
      });
      /* 6. выпуск отчёта за прошлый квартал, чтобы были видны версии и история выпусков */
      await this.step('выпуск отчёта', async () => {
        if ((await DB.all('releases')).length) return;
        const reg = await DB.get('registries', 'training-example'); if (!reg) return;
        const events = (await Data.events(reg.id)).filter(e => e.status !== 'черновик');
        const op = typeof Episodes === 'object' ? Episodes.opener(reg) : reg.eventTypes?.[0]?.id;
        const ep = events.filter(e => e.type === op);
        const to = addDays(today(), -1), from = addDays(today(), -365);
        const cohort = ep.filter(e => e.date >= from && e.date <= to);
        await DB.put('releases', { registryId: reg.id, registryName: reg.name, from, to, center: '', version: 1, schemaVersion: reg.version || 1, unit: op,
          unitName: typeof Episodes === 'object' ? Episodes.openerName(reg) : '', definitions: clone(reg.indicators || []), expected: [], cohort: cohort.map(e => e.id),
          patients: [...new Set(cohort.map(e => e.patientId))], results: [], checks: [], follow: [], recon: null, kind: 'internal', snapshot: null, exception: '', approvalIds: [],
          approvalFingerprints: {}, byCenter: [], note: 'Учебный выпуск: пример версии отчёта за период', acceptedBy: Auth.user.name, acceptedAt: nowISO(), synthetic: true }, 'учебный выпуск отчёта');
      });
      await this.mark();
      this.ready = true;
      note.classList.add('ok'); note.querySelector('span').textContent = 'Учебная база готова: во всех разделах есть примеры';
      setTimeout(() => note.remove(), 3500);
      /* страницу перерисовываем, только если открыта главная: иначе можно стереть то, что человек уже начал вводить */
      if (Auth.user && /^#?(home)?$/.test(location.hash)) await App.route();
      else if (typeof App.nav === 'function') await App.nav();
      return true;
    } catch (e) { note.remove(); console.warn('TrainFill:', e); return false; }
  }
};

{
  const shell = App.shell.bind(App);
  App.shell = async function (...a) {
    const r = await shell(...a);
    if (TRAIN && Auth.user) setTimeout(() => TrainFill.run(), 300);
    return r;
  };
}
