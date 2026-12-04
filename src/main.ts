import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { AtiClient } from './ati.ts';
import { ATI_REQUEST_INTERVAL_MS, DATABASE_PATH, MINUTE_MS, SECOND_MS, STATE_KEYS } from './constants.ts';
import { Store } from './database.ts';
import { deliverPending, makeNotice, messenger, resolvePlaces } from './notifications.ts';
import { isCargo, matches } from './tender.ts';
import type { Config, Filters, Messenger, Notice, Tender } from './types.ts';

const minPollSeconds = ATI_REQUEST_INTERVAL_MS / SECOND_MS;
const maxPollSeconds = 240;
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());

function readIds(name: string, fallback = ''): string[] {
  const raw = (process.env[name] ?? fallback).trim();
  if (!raw) return [];
  const ids = raw.split(',').map(id => id.trim());
  if (ids.some(id => !/^[1-9]\d*$/.test(id))) {
    throw new Error(name + ' должен содержать положительные ID через запятую');
  }
  return ids;
}

function readGeoIds(name: string, fallback = ''): number[] {
  const ids = readIds(name, fallback).map(Number);
  if (ids.some(id => !Number.isSafeInteger(id))) throw new Error('Слишком большой ID в ' + name);
  return ids;
}

function readTonnage(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(name + ' должен быть числом от 0, например 3.5');
  return value;
}

function readConfig(): Config {
  const mode = process.env.MONITOR_MODE?.trim() || 'console';
  if (mode !== 'console' && mode !== 'max') throw new Error('MONITOR_MODE должен быть console или max');

  const pollSeconds = Number(process.env.POLL_SECONDS?.trim() || minPollSeconds);
  if (!Number.isInteger(pollSeconds) || pollSeconds < minPollSeconds || pollSeconds > maxPollSeconds) {
    throw new Error('POLL_SECONDS должен быть от ' + minPollSeconds + ' до ' + maxPollSeconds);
  }

  const minTonnage = readTonnage('FILTER_MIN_TONNAGE');
  const maxTonnage = readTonnage('FILTER_MAX_TONNAGE');
  if (minTonnage !== null && maxTonnage !== null && minTonnage > maxTonnage) {
    throw new Error('FILTER_MIN_TONNAGE должен быть не больше FILTER_MAX_TONNAGE');
  }

  return {
    mode,
    pollSeconds,
    filters: {
      countryIds: readGeoIds('FILTER_COUNTRY_IDS', '1'),
      regionIds: readGeoIds('FILTER_REGION_IDS'),
      minTonnage,
      maxTonnage,
      bodyTypeIds: readIds('FILTER_BODY_TYPE_IDS'),
    },
  };
}

function log(message: string): void {
  console.log('[' + new Date().toISOString() + '] ' + message);
}

async function audit(source: AtiClient, store: Store, filters: Filters, minutes: number): Promise<void> {
  const baseline = Number(store.getState(STATE_KEYS.baseline));
  if (!Number.isFinite(baseline)) throw new Error('Сначала сохраните снимок командой npm start -- --once');
  const end = Date.now();
  const requested = end - minutes * MINUTE_MS;
  const start = Math.max(requested, baseline);
  const active = await source.active();
  const archive = await source.archive();
  const seen = store.observations();
  const eligible = active.filter(tender => matches(tender, filters));
  const recent = archive.tenders.filter(tender => matches(tender, filters) &&
    [tender.changedAt, tender.closedAt, tender.removedAt].some(value => {
      const ms = value ? Date.parse(value) : NaN;
      return ms >= start && ms <= end;
    }));
  const missing = (rows: Tender[]) => rows.filter(tender => !seen.has(tender.id)).map(tender => tender.id);
  const missingActive = missing(eligible);
  const missingArchive = missing(recent);
  const observed = new Set([...eligible, ...recent].map(tender => tender.id).filter(id => {
    const time = seen.get(id) ?? 0;
    return time >= start && time <= end;
  }));
  console.log(JSON.stringify({
    период: {
      запрошено_с: new Date(requested).toISOString(), фактически_с: new Date(start).toISOString(),
      по: new Date(end).toISOString(),
    },
    текущих_активных: active.length,
    активных_по_фильтру: eligible.length,
    активных_нет_в_базе: missingActive,
    проверено_записей_архива: archive.tenders.length,
    записей_в_архиве_всего: archive.count,
    архивных_по_фильтру_с_изменениями_за_период: recent.length,
    архивных_нет_в_базе: missingArchive,
    наблюдались_монитором_в_периоде: observed.size,
    уведомлений_в_очереди: store.pendingCount(),
    примеры_грузовых: eligible.slice(0, 3).map(({ id, cargo }) => ({ id, cargo })),
    примеры_отсеянных_пассажирских: [...active, ...archive.tenders].filter(tender =>
      !isCargo(tender) && /пассажир|перевозк[а-яё]* детей|услуг[а-яё]* такси/iu.test([tender.subject, tender.cargo].join(' '))
    ).slice(0, 5).map(({ id, subject, cargo }) => ({ id, description: subject ?? cargo })),
  }, null, 2));
  if (missingActive.length || missingArchive.length) process.exitCode = 2;
}

async function monitor(config: Config, store: Store, source: AtiClient, once: boolean): Promise<void> {
  const client = messenger(config.mode);
  const unlock = store.lockMonitor();
  try {
    const target = client.target;
    const previous = store.getState(STATE_KEYS.deliveryTarget);
    if (previous && previous !== target && store.pendingCount()) {
      throw new Error('В очереди есть сообщения для прежнего получателя. Верните прежний MONITOR_MODE и MAX_CHAT_ID в .env');
    }
    store.setState(STATE_KEYS.deliveryTarget, target);
    while (!stop.signal.aborted) {
      const start = Date.now();
      let scanFailed = false;
      try {
        const active = await source.active();
        const observedAt = Date.now();
        let archive: Tender[] = [];
        if (store.needsArchive(active)) {
          try {
            archive = (await source.archive()).tenders;
          } catch (error) {
            log('Архив не прочитан: ' + String(error));
          }
        }
        const result = store.saveScan(active, archive, config.filters, observedAt);
        log((result.baseline ? 'Первый снимок' : 'Опрос') + ': получено ' + result.total +
          ', подошло ' + result.eligible + ', поставлено в очередь ' + result.events);
      } catch (error) {
        scanFailed = true;
        if (!stop.signal.aborted) log('Снимок пропущен: ' + String(error));
      }

      await deliverPending(store, client, tenders => resolvePlaces(source, store, tenders), log, stop.signal);
      if (once) {
        if (scanFailed || store.pendingCount()) process.exitCode = 1;
        break;
      }
      await sleep(Math.max(0, config.pollSeconds * SECOND_MS - (Date.now() - start)), undefined, { signal: stop.signal });
    }
  } finally {
    unlock();
  }
}

function testNoticeId(): string {
  return 'test-' + randomBytes(8).toString('hex');
}

async function sendTestNotice(client: Messenger, notice: Notice): Promise<void> {
  await client.send(notice);
  log('MAX подтвердил отправку · ' + notice.title + ' · ' + notice.marker);
}

async function testLatestTender(source: AtiClient, store: Store, filters: Filters): Promise<void> {
  const client = messenger('max');
  log('Ищу самый свежий подходящий тендер в выдаче ATI.SU');
  const tender = (await source.active()).find(tender => matches(tender, filters));
  if (!tender) throw new Error('В текущей выдаче ATI.SU нет тендеров, подходящих под фильтры из .env');

  log('Найден тендер №' + tender.id + ', готовлю сообщение');
  const name = await resolvePlaces(source, store, [tender]);
  const notice = makeNotice({ id: testNoticeId(), kind: 'new', tender, before: null, reason: null }, name);
  await sendTestNotice(client, {
    ...notice,
    title: 'Тестовое уведомление · тендер №' + tender.id,
    lines: ['Проверка доставки на актуальном тендере из выдачи ATI.SU.', ...notice.lines],
  });
}

async function main(): Promise<void> {
  const [command, arg, ...extra] = process.argv.slice(2);
  if (command === 'test-max') {
    if (arg !== undefined) throw new Error('npm run test:max запускается без аргументов');
    await sendTestNotice(messenger('max'), {
      title: 'Проверка уведомлений ATI.SU',
      lines: ['Это проверочное сообщение монитора тендеров.'],
      marker: 'ATI-' + testNoticeId(),
    });
    return;
  }

  if (command === 'test-max-tender' && arg !== undefined) {
    throw new Error('npm run test:max_tender запускается без аргументов');
  }

  const once = command === '--once';
  const config = readConfig();
  const store = new Store(DATABASE_PATH);
  const source = new AtiClient(async () => {
    if (command === 'test-max-tender') {
      const delay = store.reserveAtiRequest(Date.now(), true);
      if (delay > 0) await sleep(delay, undefined, { signal: stop.signal });
      return;
    }

    let delay = store.reserveAtiRequest(Date.now());
    while (delay > 0) {
      await sleep(delay, undefined, { signal: stop.signal });
      delay = store.reserveAtiRequest(Date.now());
    }
  }, stop.signal);
  try {
    if (command === 'test-max-tender') {
      await testLatestTender(source, store, config.filters);
    } else if (command === 'audit' && !extra.length) {
      const minutes = Number(arg ?? 60);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('Укажите период от 1 до 1440 минут');
      await audit(source, store, config.filters, minutes);
    } else if (command === 'preview' && !extra.length) {
      const tender = store.findTender(Number(arg));
      if (!tender) throw new Error('Укажите номер тендера из сохранённого снимка');
      const name = await resolvePlaces(source, store, [tender]);
      const notice = makeNotice({ id: 'preview', kind: 'new', tender, before: null, reason: null }, name);
      console.log([notice.title, ...notice.lines, notice.url].join('\n'));
    } else if (arg === undefined && (command === undefined || once)) {
      await monitor(config, store, source, once);
    } else {
      throw new Error('Команды: npm start, npm start -- --once, npm start -- preview НОМЕР, npm run test:max, npm run test:max_tender, npm run audit -- МИНУТЫ');
    }
  } finally {
    store.close();
  }
}

try {
  await main();
} catch (error) {
  if (!stop.signal.aborted) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
