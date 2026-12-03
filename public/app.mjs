import { activeAspects, aspects, buildPrompt, paletteExcluded, timecode } from './prompt.mjs';

const $ = id => document.getElementById(id);
const headers = { 'X-Ref2Code': '1' };
const pages = location.protocol === 'https:' && location.hostname.endsWith('.github.io');
const apiOrigin = pages ? 'http://127.0.0.1:4173' : location.origin;
const state = { config: null, video: null, uploading: false, busy: false, segments: [], analyzedBrief: null, sampleCount: 0, promptOutdated: false };
let uploadController;
const fields = [
  ['observation', 'Что меняется'], ['uncertainty', 'Что остаётся неизвестным'],
  ['timing', 'Длительность и плавность'], ['check', 'Критерий проверки'],
];

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value) element.textContent = value;
  return element;
}

function message(id, text = '', error = false) {
  const element = $(id);
  element.textContent = text;
  element.hidden = !text;
  element.dataset.error = String(error);
}

async function api(url, options) {
  let response;
  try { response = await fetch(new URL(url, apiOrigin), { ...(pages ? { targetAddressSpace: 'loopback' } : {}), ...options }); }
  catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error(pages ? 'Запусти локальный сервер Ref2Code и разреши браузеру подключение к нему. Если подключение блокируется, открой локальную версию.' : 'Сервер недоступен. Проверь, запущен ли Ref2Code.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Запрос не выполнен. Попробуй ещё раз.');
  return data;
}

function currentBrief() {
  return {
    idea: $('idea').value.trim(), exclusions: $('exclusions').value.trim(), stack: $('stack').value.trim(),
    aspects: [...$('aspects').querySelectorAll('input:checked')].map(input => input.value),
  };
}

function briefChanged() {
  return state.analyzedBrief && JSON.stringify(currentBrief()) !== JSON.stringify(state.analyzedBrief);
}

function setStep(step) {
  for (const link of document.querySelectorAll('.steps a')) {
    if (link.hash === step) link.setAttribute('aria-current', 'step');
    else link.removeAttribute('aria-current');
  }
}

function update() {
  const brief = currentBrief();
  const rejectedPalette = paletteExcluded(brief);
  $('pick-colors').disabled = rejectedPalette || state.busy;
  $('palette-note').hidden = !rejectedPalette;
  $('idea-counter').textContent = `${$('idea').value.length} / 2500`;
  $('analyze').disabled = !state.video || !state.config?.ready || state.uploading || state.busy || !brief.idea || !activeAspects(brief).length || (state.config.external && !$('consent').checked);
  $('file').disabled = state.busy;
  $('idea').readOnly = state.busy;
  $('exclusions').readOnly = state.busy;
  $('stack').readOnly = state.busy;
  for (const input of $('aspects').querySelectorAll('input:not(#pick-colors)')) input.disabled = state.busy;
  if (state.segments.length) {
    const changed = briefChanged();
    $('review-note').textContent = changed ? 'Бриф изменился. Разбери видео ещё раз, чтобы обновить адаптацию.' : 'Исправь описание и предложенные действия. Убери сцены, которые не нужны в промпте.';
    $('build').disabled = state.busy || changed || !state.segments.some(segment => !segment.removed);
    $('copy').disabled = state.busy || changed || state.promptOutdated;
    if (!$('prompt').hidden && (changed || state.promptOutdated)) {
      message('copy-message', changed ? 'Бриф изменился. Обнови разбор и собери промпт из нового брифа.' : 'Разбор изменился. Собери промпт ещё раз, чтобы добавить правки.');
    } else if ($('copy-message').textContent.startsWith('Бриф изменился')) message('copy-message');
  }
}

for (const [key, title] of Object.entries(aspects)) {
  const label = node('label', 'pick');
  const input = node('input');
  input.type = 'checkbox';
  input.id = `pick-${key}`;
  input.value = key;
  input.checked = ['composition', 'camera', 'elements', 'transitions'].includes(key);
  const icon = node('i');
  icon.setAttribute('aria-hidden', 'true');
  label.append(input, icon, node('span', null, title));
  $('aspects').append(label);
}

async function checkProvider() {
  $('retry-provider').disabled = true;
  try { state.config = await api('/api/config'); }
  catch (error) { state.config = { ready: false, message: error.message }; }
  const { ready, external, service, model, destination, cacheMinutes } = state.config;
  $('provider-pill').dataset.state = ready ? 'ready' : 'offline';
  $('provider-label').textContent = ready ? external ? `Модель · ${service}` : 'Локальная модель' : 'Модель недоступна';
  $('privacy-title').textContent = ready ? external ? 'Кадры уйдут внешнему сервису' : 'Кадры остаются на этом компьютере' : 'Подключение модели';
  $('privacy-text').textContent = ready ? `${external ? `Выбранные кадры и бриф получит ${service} (${destination}).` : `Кадры и бриф обработает ${model} через локальную Ollama.`} Исходный MP4 и звук модели не отправляются. Ролик хранится временно, около ${cacheMinutes} минут.` : state.config.message;
  $('retry-provider').hidden = ready;
  $('retry-provider').disabled = false;
  $('open-local').hidden = !pages || ready;
  $('consent-row').hidden = !(ready && external);
  if (!ready || !external) $('consent').checked = false;
  update();
}

function clearResult() {
  state.promptOutdated = false;
  $('prompt').value = '';
  $('prompt').hidden = true;
  $('copy').hidden = true;
  $('result-empty').hidden = false;
  message('copy-message');
}

function reviewEdited() {
  if ($('prompt').hidden) return;
  state.promptOutdated = true;
  update();
}

async function chooseFile(file) {
  if (!file || state.busy) return;
  if (pages && !state.config) {
    message('upload-message', 'Сначала подключи локальный сервер под формой.', true);
    $('retry-provider').focus();
    return;
  }
  uploadController?.abort();
  const controller = uploadController = new AbortController();
  state.uploading = true;
  update();
  message('upload-message', 'Сервер проверяет формат и длительность…');
  try {
    if (file.size > (state.config?.maxMiB ?? 100) * 1024 ** 2) throw new Error('Файл больше 100 МБ. Экспортируй MP4 с меньшим битрейтом и попробуй снова.');
    const uploaded = await api('/api/videos', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: file, signal: controller.signal });
    if (controller.signal.aborted) return;
    state.video = uploaded;
    state.segments = [];
    state.analyzedBrief = null;
    $('video').src = new URL(uploaded.preview, apiOrigin);
    $('video').hidden = false;
    $('dropzone').dataset.loaded = '';
    $('file-label').hidden = true;
    $('replace').hidden = false;
    $('clip-name').textContent = `${file.name} · ${timecode(uploaded.duration)} · ${uploaded.width} × ${uploaded.height}`;
    $('consent').checked = false;
    renderSegments();
    clearResult();
    message('upload-message');
    message('analysis-message');
    setStep('#reference');
  } catch (error) {
    if (!controller.signal.aborted) message('upload-message', error.message, true);
  } finally {
    if (controller === uploadController) {
      state.uploading = false;
      update();
    }
  }
}

const dropzone = $('dropzone');
for (const type of ['dragenter', 'dragover']) dropzone.addEventListener(type, event => {
  event.preventDefault();
  if (!state.busy) dropzone.dataset.hover = '';
});
dropzone.addEventListener('dragleave', event => { if (!dropzone.contains(event.relatedTarget)) delete dropzone.dataset.hover; });
dropzone.addEventListener('drop', event => {
  event.preventDefault();
  delete dropzone.dataset.hover;
  void chooseFile(event.dataTransfer.files[0]);
});
$('file').addEventListener('change', event => {
  void chooseFile(event.currentTarget.files[0]);
  event.currentTarget.value = '';
});
$('video').addEventListener('error', () => message('upload-message', 'Предпросмотр недоступен. Попробуй заново загрузить файл, если срок хранения истёк.', true));
$('brief-form').addEventListener('input', update);
$('retry-provider').addEventListener('click', checkProvider);

function updateAnalysis(job) {
  if (job.phase === 'model') {
    message('analysis-message', `Модель разобрала ${job.done} из ${job.total} отрезков. Кадров в выборке: ${job.sampleCount}.`);
    $('progress').max = job.total;
    $('progress').value = job.done;
  } else {
    message('analysis-message', 'Ищем резкие изменения и извлекаем кадры по всей длине ролика…');
    $('progress').removeAttribute('value');
  }
}

$('brief-form').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('analyze').disabled) return;
  const url = `/api/videos/${state.video.id}/analysis`;
  state.busy = true;
  update();
  updateAnalysis({ phase: 'frames' });
  $('progress').hidden = false;
  try {
    await api(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...currentBrief(), consent: $('consent').checked }) });
    let job;
    do {
      await new Promise(resolve => setTimeout(resolve, 900));
      job = await api(url);
      if (job.state === 'working') updateAnalysis(job);
    } while (job.state === 'working');
    if (job.state !== 'done') throw new Error(job.message || 'Разбор не завершился. Попробуй ещё раз.');
    state.segments = job.segments;
    state.sampleCount = job.sampleCount;
    state.analyzedBrief = job.brief;
    renderSegments();
    clearResult();
    message('analysis-message', 'Разбор готов. Проверь сцены перед сборкой промпта.');
    setStep('#review');
    $('review').scrollIntoView();
  } catch (error) {
    message('analysis-message', error.message, true);
  } finally {
    $('progress').hidden = true;
    state.busy = false;
    update();
  }
});

function editField(section, name, value, onEdit) {
  const label = node('label', null, name);
  const input = node('textarea');
  input.value = value;
  input.rows = 3;
  input.maxLength = 2800;
  input.addEventListener('input', () => {
    onEdit(input.value);
    reviewEdited();
  });
  label.append(input);
  section.append(label);
}

function segmentCard(segment) {
  const card = node('article', 'segment panel');
  const visual = node('div', 'segment-visual');
  const label = `${timecode(segment.start)} – ${timecode(segment.end)}`;
  const image = node('img');
  image.src = `data:image/jpeg;base64,${segment.thumbnail.jpeg}`;
  image.alt = `Кадр на ${timecode(segment.thumbnail.time)}`;
  image.loading = 'lazy';
  const jump = node('button', 'thumbnail');
  jump.type = 'button';
  jump.setAttribute('aria-label', `Открыть в видео кадр ${timecode(segment.thumbnail.time)}`);
  jump.addEventListener('click', () => {
    const video = $('video');
    video.pause();
    video.currentTime = segment.thumbnail.time;
    video.scrollIntoView({ block: 'center' });
    video.focus({ preventScroll: true });
  });
  jump.append(image);
  const remove = node('button', 'text-button remove', 'Убрать отрезок');
  remove.type = 'button';
  remove.setAttribute('aria-label', `Убрать отрезок ${label}`);
  remove.addEventListener('click', () => {
    segment.removed = true;
    renderSegments();
    $('restore').focus();
    reviewEdited();
  });
  visual.append(node('time', null, label), jump, remove);
  if (segment.changeTimes.length) visual.append(node('p', 'small-note', `Резкие изменения: ${segment.changeTimes.map(timecode).join(', ')}`));

  const editors = node('div', 'segment-fields');
  for (const [key, title] of fields.slice(0, 2)) {
    const original = segment[`${key}Original`] ??= segment[key];
    editField(editors, title, segment[key], value => {
      segment[key] = value;
      if (key === 'uncertainty') segment.uncertaintyEdited = value !== original;
    });
  }
  editors.append(node('h3', null, 'Как перенести в проект'));
  if ('adaptation' in segment) editField(editors, 'Действие в проекте', segment.adaptation, updated => { segment.adaptation = updated; });
  for (const [key, value] of Object.entries(segment.facets)) {
    if (value) editField(editors, aspects[key], value, updated => { segment.facets[key] = updated; });
  }
  for (const [key, title] of fields.slice(2)) editField(editors, title, segment[key], value => { segment[key] = value; });
  card.append(visual, editors);
  return card;
}

function renderSegments() {
  const remaining = state.segments.filter(segment => !segment.removed);
  $('segments').replaceChildren(...remaining.map(segmentCard));
  $('review-empty').hidden = Boolean(remaining.length);
  $('review-empty').textContent = state.segments.length ? 'Все отрезки убраны. Верни их, чтобы собрать промпт.' : 'Здесь появятся кадры, таймкоды и предложения по адаптации.';
  $('review-note').hidden = !state.segments.length;
  $('review-actions').hidden = !state.segments.length;
  $('restore').hidden = remaining.length === state.segments.length;
  $('review-count').textContent = state.segments.length ? `${remaining.length} / ${state.segments.length} сцен · ${state.sampleCount} кадр.` : '';
  update();
}

$('restore').addEventListener('click', () => {
  for (const segment of state.segments) segment.removed = false;
  renderSegments();
  $('build').focus();
  reviewEdited();
});

$('build').addEventListener('click', () => {
  const remaining = state.segments.filter(segment => !segment.removed);
  if (remaining.some(segment => !segment.timing.trim() || !segment.check.trim())) {
    message('copy-message', 'Заполни длительность и критерий проверки у каждого оставленного отрезка.', true);
    $('result').scrollIntoView();
    return;
  }
  $('prompt').value = buildPrompt(state.analyzedBrief, remaining);
  $('prompt').hidden = false;
  $('copy').hidden = false;
  $('result-empty').hidden = true;
  state.promptOutdated = false;
  message('copy-message');
  update();
  setStep('#result');
  $('result').scrollIntoView();
  $('prompt').focus({ preventScroll: true });
});

$('copy').addEventListener('click', async () => {
  const field = $('prompt');
  try {
    if (!navigator.clipboard) throw new Error('Clipboard API unavailable');
    await navigator.clipboard.writeText(field.value);
  } catch {
    field.focus();
    field.select();
    if (!document.execCommand('copy')) {
      message('copy-message', 'Браузер заблокировал копирование. Текст выделен, его можно скопировать вручную.', true);
      return;
    }
  }
  message('copy-message', 'Промпт скопирован. Его можно вставить в Codex.');
});

if (pages) {
  $('provider-pill').dataset.state = 'offline';
  $('provider-label').textContent = 'Сервер не подключён';
  $('privacy-title').textContent = 'Локальный сервер анализа';
  $('privacy-text').textContent = 'Запусти Ref2Code на компьютере и подключи его. Если браузер спросит, разреши доступ к локальному серверу.';
  $('retry-provider').textContent = 'Подключить сервер';
  $('retry-provider').hidden = false;
  $('open-local').hidden = false;
  update();
} else void checkProvider();
