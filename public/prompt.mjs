export const aspects = {
  composition: 'Композиция',
  camera: 'Движение камеры',
  elements: 'Анимация элементов',
  transitions: 'Переходы',
  rhythm: 'Ритм',
  colors: 'Цвета',
};

export function paletteExcluded({ idea, exclusions }) {
  const prohibition = '(?:не\\s+(?:брать|копировать|переносить|использовать|повторять|заимствовать)|без|исключи(?:ть)?|игнорируй)';
  const palette = '(?:цвет(?:а|ов|овую\\s+палитру|овую\\s+гамму|овую\\s+схему|овой\\s+палитры)?|палитр[уыа]|оттенк[ио]в?|окраску)';
  const term = `(?<![а-яё])${palette}(?![а-яё])`;
  const direct = new RegExp(term, 'iu');
  const before = new RegExp(`${prohibition}[^.!?;\\n]{0,55}?${term}`, 'iu');
  const after = new RegExp(`${term}(?:\\s+(?:референса|ролика|оригинала|источника))?(?:\\s+и\\s+градиенты)?\\s+${prohibition}`, 'iu');
  // Every item in «Не брать» already has a negative meaning.
  return direct.test(exclusions) || before.test(idea) || after.test(idea);
}

export function activeAspects(brief) {
  const excludesPalette = paletteExcluded(brief);
  return Object.keys(aspects).filter(key => brief.aspects.includes(key) && (key !== 'colors' || !excludesPalette));
}

export function projectColors(text) {
  const hues = '(?:красн|оранжев|ж[её]лт|зел[её]н|голуб|син(?:ий|яя|ее|ие|его|ей|им|их|юю|ем)|фиолетов|розов|бирюзов|бордов|пурпурн|коричнев|бежев|ч[её]рн|бел(?:ый|ая|ое|ые|ого|ой|ым|ых|ую|ом)|сер(?:ый|ая|ое|ые|ого|ой|ым|ых|ую|ом))';
  return text.replace(/#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])|\b(?:rgba?|hsla?)\([^)]*\)/giu, 'цвет проекта')
    .replace(new RegExp(`(?<![а-яё])(?:(?:т[её]мно|светло|ярко|бледно)[-–])?${hues}[а-яё]*(?![а-яё])`, 'giu'), '')
    .replace(/\b(?:(?:dark|light|bright|deep|pale)[ -])?(?:red|orange|yellow|green|cyan|blue|purple|violet|pink|magenta|brown|beige|black|white|grey|gray)\b/giu, '')
    .replace(/[\t ]{2,}/g, ' ').replace(/ +([.,;!?])/g, '$1').trim();
}

export function timecode(seconds) {
  const ms = Math.round(seconds * 1000);
  return `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

export function buildPrompt(brief, segments) {
  const selected = activeAspects(brief);
  const sourceText = selected.includes('colors') ? value => value.trim() : projectColors;
  const borrow = selected.map(key => aspects[key].toLowerCase()).join(', ');
  const palette = selected.includes('colors') ? '' : 'Не переносить цвета, палитру и цветовые коды референса. Использовать цвета из идеи или из текущего проекта.';
  const visual = segments.map(segment => {
    const adaptation = selected.flatMap(key => {
      const direction = sourceText(segment.facets[key] ?? '');
      return direction ? [`- ${aspects[key]}. ${direction}`] : [];
    });
    return [
      `### ${timecode(segment.start)}–${timecode(segment.end)}`,
      ...(sourceText(segment.observation ?? '') ? [`- Видимая последовательность. ${sourceText(segment.observation)}`] : []),
      ...(segment.uncertaintyEdited && segment.uncertainty.trim() ? [`- Что остаётся неизвестным. ${segment.uncertainty.trim()}`] : []),
      ...(sourceText(segment.adaptation ?? '') ? [`- Как перенести в проект. ${sourceText(segment.adaptation)}`] : []),
      ...adaptation,
      `- Длительность и плавность. ${sourceText(segment.timing)}`,
      `- Проверка сцены. ${sourceText(segment.check)}`,
    ].join('\n');
  });
  return [
    '# Задача для Codex',
    `## Цель проекта\n${brief.idea.trim()}`,
    `## Технологии\n${brief.stack.trim() || 'Изучи репозиторий и используй его стек. Если он пуст, выбери минимальный стек, чтобы проверить результат локально.'}`,
    `## Что перенести\n${borrow ? `Приёмы для переноса — ${borrow}.` : 'Следуй идее проекта и ограничениям ниже.'} Таймкоды обозначают порядок сцен и ориентиры из референса.`,
    ['## Что не копировать', 'Не копируй текст на экране, логотипы, брендинг и исходные ассеты. Используй контент проекта.', brief.exclusions.trim() && `Ограничения пользователя. ${brief.exclusions.trim()}`, palette,
      'Звук по этому разбору не добавляй. Триггеры вроде скролла, таймера или клика выбирай по задаче проекта и обозначь в реализации, если идея их не задаёт.'].filter(Boolean).join('\n'),
    `## Последовательность сцен\n${visual.join('\n\n')}`,
    '## Адаптивность\nСохрани порядок сцен и читаемость на ширинах 360, 768 и 1440 px. Для узкого экрана уменьши амплитуду, если важный элемент уходит за границы. При prefers-reduced-motion покажи те же состояния с упрощённым переходом или сразу.',
    '## Критерии приёмки\n- Пройди сцены в указанном порядке от первого до финального состояния. Сверь направление и опорную точку движения с описанием каждой сцены.\n- Сопоставь начало и конец каждого заданного перехода с ориентирами в сцене. Для заданной длительности допуск ±100 мс, если в сцене не указан свой.\n- На 360, 768 и 1440 px проверь отсутствие горизонтальной прокрутки, обрезанного основного текста и перекрытых элементов управления.\n- При включённом снижении движения проверь доступность финального состояния и всех действий. Опиши фактические результаты проверок.',
  ].join('\n\n');
}
