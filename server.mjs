import { createServer } from 'node:http';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isIP } from 'node:net';
import { AppError, createVideoTools, MAX_BYTES, MAX_SECONDS } from './video.mjs';
import { createProvider } from './model.mjs';
import { activeAspects, aspects } from './public/prompt.mjs';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const CACHE_MINUTES = 20;
const TTL = CACHE_MINUTES * 60_000;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/prompt.mjs', ['prompt.mjs', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

function send(res, status, data) {
  if (!res.destroyed) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
}

function tooBig() {
  return new AppError(413, 'Файл больше 100 МБ. Экспортируй MP4 с меньшим битрейтом и загрузи заново.', 'TOO_BIG');
}

async function upload(req, path) {
  if (Number(req.headers['content-length']) > MAX_BYTES) throw tooBig();
  let total = 0;
  const limit = new Transform({ transform(chunk, _, callback) {
    total += chunk.length;
    callback(total > MAX_BYTES ? tooBig() : null, chunk);
  } });
  req.pipe(limit);
  const onAbort = () => limit.destroy(new Error('Upload interrupted'));
  req.on('error', onAbort);
  try {
    await pipeline(limit, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  } finally {
    req.off('error', onAbort);
    req.resume();
  }
}

async function readBrief(req) {
  let json = '';
  req.setEncoding('utf8');
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    json += chunk;
    if (json.length > 14_000) throw new AppError(413, 'Бриф слишком длинный. Сократи поля и попробуй снова.', 'BRIEF_TOO_BIG');
  }
  let data;
  try { data = JSON.parse(json); } catch { throw new AppError(400, 'Не удалось прочитать бриф.', 'BAD_BRIEF'); }
  const brief = {};
  for (const [field, length] of [['idea', 2500], ['exclusions', 1200], ['stack', 600]]) {
    const value = data?.[field] ?? '';
    if (typeof value !== 'string' || value.length > length) throw new AppError(400, 'Проверь длину полей брифа.', 'BAD_BRIEF');
    brief[field] = value.trim();
  }
  brief.aspects = Array.isArray(data?.aspects) ? Object.keys(aspects).filter(key => data.aspects.includes(key)) : [];
  if (!brief.idea) throw new AppError(400, 'Впиши свою идею, чтобы модель могла предложить адаптацию.', 'MISSING_IDEA');
  if (!activeAspects(brief).length) throw new AppError(400, 'Выбери хотя бы один приём, который можно перенести.', 'MISSING_ASPECTS');
  return { brief, consent: data.consent === true };
}

async function preview(req, res, path) {
  const { size } = await stat(path);
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size };
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else await pipeline(createReadStream(path), res);
    return;
  }
  const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = parts?.[1] ? Number(parts[1]) : Math.max(0, size - Number(parts?.[2]));
  const end = parts?.[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1;
  if (!parts || (!parts[1] && !parts[2]) || !(start >= 0 && start <= end && end < size)) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    return;
  }
  res.writeHead(206, { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}` });
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(path, { start, end }), res);
}

export async function makeApp({ env = process.env, provider = createProvider(env), storage = join(tmpdir(), 'ref2code-cache') } = {}) {
  const videoTools = createVideoTools(env);
  const videos = new Map();
  const activeDirs = new Set();
  let receiving = 0;
  const standAlone = env.HOST === '0.0.0.0' || env.HOST === '::' || Boolean(isIP(env.HOST ?? '') && !['127.0.0.1', '::1'].includes(env.HOST));
  const pagesOrigin = env.PAGES_ORIGIN ? new URL(env.PAGES_ORIGIN) : null;
  if (pagesOrigin && (pagesOrigin.protocol !== 'https:' || !pagesOrigin.hostname.endsWith('.github.io') || pagesOrigin.origin !== env.PAGES_ORIGIN)) {
    throw new Error('В PAGES_ORIGIN нужен адрес https://владелец.github.io без пути и завершающего слеша.');
  }
  await mkdir(storage, { recursive: true, mode: 0o700 });

  async function clearDirectory(directory) {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    activeDirs.delete(directory);
  }

  async function sweep() {
    for (const [id, video] of videos) {
      if (video.expiresAt > Date.now() || video.job?.state === 'working') continue;
      videos.delete(id);
      await clearDirectory(video.directory).catch(() => activeDirs.delete(video.directory));
    }
    for (const entry of await readdir(storage, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^r2c-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      const directory = join(storage, entry.name);
      if (activeDirs.has(directory)) continue;
      const info = await stat(directory).catch(() => null);
      if (info && info.mtimeMs + 2 * TTL < Date.now()) await clearDirectory(directory).catch(() => {});
    }
  }

  await sweep();
  const timer = setInterval(() => sweep().catch(() => {}), 30_000).unref();
  let activeAnalysis = null;

  async function analyze(video, brief) {
    const controller = new AbortController();
    activeAnalysis = controller;
    const timer = setTimeout(() => controller.abort(), 10 * 60_000).unref();
    const job = video.job = { state: 'working', done: 0, total: 0, phase: 'frames' };
    let work;
    try {
      work = await mkdtemp(join(video.directory, 'analysis-'));
      const windows = await videoTools.frames(video.source, work, video.meta, controller.signal);
      job.phase = 'model';
      job.total = windows.length;
      job.sampleCount = new Set(windows.flatMap(window => window.frames.map(frame => frame.index))).size;
      const segments = new Array(windows.length);
      let next = 0;
      let failure;
      async function worker() {
        try {
          while (next < windows.length && !controller.signal.aborted) {
            const index = next++;
            const window = windows[index];
            segments[index] = await provider.analyze(window, brief, controller.signal);
            job.done++;
          }
        } catch (error) {
          failure ??= error;
          controller.abort();
        }
      }
      await Promise.all(Array.from({ length: Math.min(windows.length, provider.concurrency) }, worker));
      if (failure) throw failure;
      controller.signal.throwIfAborted();
      Object.assign(job, { state: 'done', segments, brief });
    } catch (error) {
      const message = error instanceof AppError ? error.message : 'Разбор прервался. Попробуй снова или проверь настройки модели и FFmpeg.';
      if (!(error instanceof AppError) && !controller.signal.aborted) console.error(String(error.stderr || error.message).trim().split('\n').at(-1));
      Object.assign(job, { state: 'error', message, code: error instanceof AppError ? error.code : 'ANALYSIS_FAILED' });
    } finally {
      clearTimeout(timer);
      if (work) await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
      video.expiresAt = Date.now() + TTL;
      activeAnalysis = null;
    }
  }

  const server = createServer({ requestTimeout: 180_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    try {
      const origin = new URL(`http://${req.headers.host}`);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) && !(standAlone && isIP(origin.hostname.replace(/^\[|\]$/g, '')))) {
        throw new AppError(403, 'Открой приложение по localhost или локальному IP.', 'BAD_HOST');
      }
      const path = new URL(req.url, 'http://localhost').pathname;
      const requestOrigin = req.headers.origin;
      const fromPages = Boolean(pagesOrigin && requestOrigin === pagesOrigin.origin && path.startsWith('/api/'));
      if (path.startsWith('/api/')) res.setHeader('Vary', 'Origin');
      if (fromPages) {
        res.setHeader('Access-Control-Allow-Origin', pagesOrigin.origin);
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'X-Ref2Code, Content-Type, Range');
          if (req.headers['access-control-request-private-network'] === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
          res.writeHead(204).end();
          return;
        }
      }
      if (req.method === 'POST' && (req.headers['x-ref2code'] !== '1' || (requestOrigin && requestOrigin !== origin.origin && !fromPages))) {
        throw new AppError(403, 'Запрос должен исходить из открытого приложения Ref2Code.', 'BAD_ORIGIN');
      }
      if (req.method === 'GET' && staticFiles.has(path)) {
        const [file, type] = staticFiles.get(path);
        res.writeHead(200, { 'Content-Type': type }).end(await readFile(join(publicDir, file)));
        return;
      }
      if (req.method === 'GET' && path === '/api/config') {
        send(res, 200, { ...(await provider.status()), maxSeconds: MAX_SECONDS, maxMiB: MAX_BYTES / 1024 / 1024, cacheMinutes: CACHE_MINUTES });
        return;
      }
      if (req.method === 'POST' && path === '/api/videos') {
        if (activeDirs.size + receiving >= 8) throw new AppError(429, 'Во временном хранилище уже восемь роликов. Замени ролик через несколько минут, когда истечёт срок их хранения.', 'STORAGE_FULL');
        receiving++;
        const directory = await mkdtemp(join(storage, 'r2c-')).finally(() => receiving--);
        activeDirs.add(directory);
        const source = join(directory, 'source.mp4');
        const proxy = join(directory, 'preview.mp4');
        const cancel = new AbortController();
        res.once('close', () => { if (!res.writableFinished) cancel.abort(); });
        try {
          await upload(req, source);
          const meta = await videoTools.validate(source, proxy, cancel.signal);
          cancel.signal.throwIfAborted();
          const id = randomUUID();
          videos.set(id, { directory, source, proxy, meta, expiresAt: Date.now() + TTL });
          send(res, 201, { id, duration: meta.duration, width: meta.width, height: meta.height, preview: `/api/videos/${id}/preview` });
        } catch (error) {
          await clearDirectory(directory).catch(() => activeDirs.delete(directory));
          throw error;
        }
        return;
      }
      const route = /^\/api\/videos\/([\da-f-]{36})\/(preview|analysis)$/.exec(path);
      if (route) {
        const video = videos.get(route[1]);
        if (!video || (video.expiresAt < Date.now() && video.job?.state !== 'working')) {
          throw new AppError(404, 'Срок хранения ролика истёк. Загрузи файл повторно.', 'VIDEO_EXPIRED');
        }
        if (route[2] === 'preview' && ['GET', 'HEAD'].includes(req.method)) {
          await preview(req, res, video.proxy);
          return;
        }
        if (route[2] === 'analysis' && req.method === 'GET') {
          send(res, 200, video.job ?? { state: 'idle' });
          return;
        }
        if (route[2] === 'analysis' && req.method === 'POST') {
          const { brief, consent } = await readBrief(req);
          const status = await provider.status();
          if (!status.ready) throw new AppError(503, status.message, 'MODEL_UNCONFIGURED');
          if (status.external && !consent) throw new AppError(400, 'Подтверди отправку кадров и брифа внешнему сервису перед запуском.', 'CONSENT_REQUIRED');
          if (activeAnalysis) throw new AppError(409, 'Сервер уже разбирает видео. Дождись завершения текущего разбора.', 'BUSY');
          void analyze(video, brief);
          send(res, 202, { state: 'working' });
          return;
        }
      }
      throw new AppError(404, 'Страница не найдена.', 'NOT_FOUND');
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof AppError) send(res, error.status, { error: error.message, code: error.code });
      else {
        console.error(error.message.split('\n')[0]);
        send(res, 500, { error: 'Ошибка сервера. Попробуй ещё раз.', code: 'SERVER_ERROR' });
      }
    }
  });

  server.once('close', () => { clearInterval(timer); activeAnalysis?.abort(); });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const app = await makeApp();
  const host = process.env.HOST || '127.0.0.1';
  app.listen(Number(process.env.PORT ?? 4173), host, () => console.log(`Ref2Code открыт на http://${host}:${app.address().port}/`));
}
