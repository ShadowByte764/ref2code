import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createProvider } from '../model.mjs';
import { makeApp } from '../server.mjs';
import { activeAspects, buildPrompt, paletteExcluded } from '../public/prompt.mjs';
import { sampleFrames } from '../video.mjs';

const exec = promisify(execFile);
const brief = {
  idea: 'Применить этот моушн к сайту квартир, фон тёмный.',
  exclusions: 'не брать цвета', stack: 'Vite', aspects: ['elements', 'transitions', 'colors'],
};

test('запрет цветов перекрывает выбранный приём, а промпт содержит идею и измеримые требования', () => {
  for (const phrase of ['не брать цвета', 'Цвета и градиенты не переносить', 'цвета', 'логотипы, палитру', 'без исходной палитры']) {
    assert.ok(paletteExcluded({ ...brief, exclusions: phrase }), phrase);
  }
  assert.ok(paletteExcluded({ ...brief, idea: 'Повтори движение. Цвета референса не копируй.', exclusions: 'не брать цвета' }));
  assert.deepEqual(activeAspects(brief), ['elements', 'transitions']);
  assert.equal(paletteExcluded({ ...brief, exclusions: 'брендинг', idea: 'Тёмный фон и светлый текст.' }), false);
  const prompt = buildPrompt(brief, [{ start: 56, end: 60, observation: 'Пользователь подтвердил движение вверх. Появляется оранжевый прямоугольник.',
    facets: { colors: 'Скопируй #ff5700', elements: 'Подними карточку на 24 px относительно нижней кромки.' },
    timing: 'Переход 350 мс, ease-out.', check: 'После 350 мс верхняя кромка поднимается на 24 px.' }]);
  assert.ok(prompt.includes(brief.idea));
  assert.match(prompt, /00:56\.000–01:00\.000/);
  assert.match(prompt, /Пользователь подтвердил движение вверх/);
  assert.match(prompt, /24 px/);
  assert.match(prompt, /350 мс/);
  assert.match(prompt, /360, 768 и 1440 px/);
  assert.match(prompt, /Не переносить цвета/);
  assert.doesNotMatch(prompt, /#ff5700/);
  assert.doesNotMatch(prompt, /оранжев/);
});

test('отрезки покрывают ролик, близкие кадры дают контекст финального события', () => {
  const scores = Array.from({ length: 60 * 25 }, (_, index) => ({ index, time: index / 25, score: index === 1459 ? 21 : 0 }));
  const windows = sampleFrames(scores, 60);
  assert.equal(windows[0].start, 0);
  assert.equal(windows.at(-1).end, 60);
  assert.equal(windows.at(-1).frames.at(-1).time, 59.96);
  assert.deepEqual(windows.at(-1).changes.map(frame => frame.time), [58.36]);
  assert.ok(windows.at(-1).frames.some(frame => frame.time === 58.32));
  assert.ok(windows.at(-1).frames.some(frame => frame.time === 58.56));
});

test('сервер принимает 60 секунд в 9:16, отклоняет 61 и битый MP4, передаёт модели конец видео', { timeout: 90_000 }, async t => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const ffprobe = process.env.FFPROBE_PATH || 'ffprobe';
  await Promise.all([exec(ffmpeg, ['-version']), exec(ffprobe, ['-version'])]);
  const dir = await mkdtemp(join(tmpdir(), 'ref2code-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const clips = await Promise.all([60, 61].map(async duration => {
    const file = join(dir, `${duration}.mp4`);
    await exec(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0x202035:s=180x320:r=24:d=${duration},drawbox=x=5:y=80:w=170:h=160:color=0xFF8720:t=fill:enable='between(t,58.25,58.75)'`,
      '-an', '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file]);
    return readFile(file);
  }));
  const seen = [];
  const provider = {
    concurrency: 3,
    status: async () => ({ ready: true, external: true }),
    async analyze(window, suppliedBrief) {
      seen.push(window);
      assert.deepEqual(activeAspects(suppliedBrief), ['elements', 'transitions']);
      const { time, jpeg } = window.frames.at(-1);
      return { id: String(window.index), start: window.start, end: window.end, thumbnail: { time, jpeg } };
    },
  };
  const app = await makeApp({ storage: join(dir, 'cache'), provider });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const base = `http://127.0.0.1:${app.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'X-Ref2Code': '1' }, body });
  const accepted = await post('/api/videos', clips[0]);
  assert.equal(accepted.status, 201, JSON.stringify(await accepted.clone().json()));
  const video = await accepted.json();
  assert.deepEqual([video.duration, video.width, video.height], [60, 180, 320]);
  assert.equal((await fetch(base + video.preview, { headers: { Range: 'bytes=0-31' } })).status, 206);
  const overlong = await post('/api/videos', clips[1]);
  assert.equal(overlong.status, 422);
  assert.match((await overlong.json()).error, /01:01\.000.*Обрежь/);
  const broken = await post('/api/videos', Buffer.from('not a video'));
  assert.equal(broken.status, 422);
  assert.match((await broken.json()).error, /Файл повреждён/);
  const brokenMp4 = await post('/api/videos', clips[0].subarray(0, 100));
  assert.equal(brokenMp4.status, 422);
  assert.match((await brokenMp4.json()).error, /Файл повреждён/);
  const url = `/api/videos/${video.id}/analysis`;
  const unapproved = await post(url, JSON.stringify(brief));
  assert.equal((await unapproved.json()).code, 'CONSENT_REQUIRED');
  assert.equal(seen.length, 0);
  assert.equal((await post(url, JSON.stringify({ ...brief, consent: true }))).status, 202);
  let result;
  do {
    await new Promise(resolve => setTimeout(resolve, 200));
    result = await (await fetch(base + url)).json();
  } while (result.state === 'working');
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.segments.length, 15);
  assert.equal(result.segments.at(-1).end, 60);
  const last = seen.find(window => window.end === 60);
  const change = last.changes.find(frame => frame.time >= 58.24 && frame.time <= 58.8);
  assert.ok(change, JSON.stringify(last.changes));
  const eventFrame = last.frames.find(frame => frame.time >= 58.3 && frame.time <= 58.6);
  const before = last.frames.find(frame => frame.time < 58.2);
  assert.ok(eventFrame.jpeg.length > 1000);
  assert.notEqual(before.jpeg, eventFrame.jpeg);
  assert.ok(last.frames.at(-1).time > 59.9);
});

test('без ключа внешний провайдер не готов', async () => {
  const config = await createProvider({ MODEL_PROVIDER: 'openai' }).status();
  assert.equal(config.ready, false);
  assert.equal(config.external, true);
  assert.match(config.message, /OPENAI_API_KEY/);
});

test('доступ к локальному API с GitHub Pages ограничен разрешённым доменом', async t => {
  const allowed = 'https://shadowbyte764.github.io';
  const denied = 'https://other.github.io';
  const app = await makeApp({ env: { PAGES_ORIGIN: allowed }, provider: { status: async () => ({ ready: true }) } });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const base = `http://127.0.0.1:${app.address().port}`;
  const preflight = await fetch(`${base}/api/videos`, { method: 'OPTIONS', headers: {
    Origin: allowed, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-ref2code',
    'Access-Control-Request-Private-Network': 'true',
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), allowed);
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
  const config = await fetch(`${base}/api/config`, { headers: { Origin: allowed } });
  assert.equal(config.headers.get('access-control-allow-origin'), allowed);
  const rejected = await fetch(`${base}/api/videos`, { method: 'POST', headers: { Origin: denied, 'X-Ref2Code': '1' } });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('access-control-allow-origin'), null);
});
