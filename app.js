'use strict';

const classes = new Map([['bottle', 'Бутылка'], ['cup', 'Стакан']]);
const storageKey = 'loading-zone-inspections-v1';
const csvColumns = [
  ['Время проверки', 'time'], ['Зона', 'zone'], ['Фото', 'file'],
  ['Порог, %', 'threshold'], ['Кандидаты', 'candidates'],
  ['Бутылки', 'bottles'], ['Стаканы', 'cups'], ['Решение', 'decision'],
];
const ui = {};
for (const id of ['analysis-form', 'zone', 'photo', 'analyze', 'status', 'preview',
  'frame', 'threshold', 'threshold-value', 'findings', 'detections',
  'candidates', 'save', 'journal-summary', 'entries', 'export']) {
  ui[id] = document.getElementById(id);
}

let modelPromise;
let current;
let busy = false;
let entries = [];
try {
  const stored = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (Array.isArray(stored)) entries = stored;
} catch {
  ui.status.textContent = 'Сохранённый журнал недоступен. Новые записи можно выгрузить в CSV.';
}

function loadDetector() {
  if (!modelPromise) {
    modelPromise = cocoSsd.load({ base: 'lite_mobilenet_v2' }).catch(error => {
      modelPromise = undefined;
      throw error;
    });
  }
  return modelPromise;
}

async function readPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function visibleCandidates(predictions, threshold) {
  return predictions.filter(item => classes.has(item.class) && item.score >= threshold);
}

function draw(items) {
  const canvas = ui.frame;
  canvas.width = current.image.width;
  canvas.height = current.image.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(current.image, 0, 0);
  const font = Math.max(14, Math.round(canvas.width / 48));
  ctx.font = 'bold ' + font + 'px system-ui';
  ctx.lineWidth = Math.max(2, canvas.width / 350);

  for (const item of items) {
    const [x, y, width, height] = item.bbox;
    const color = current.confirmed.has(item) ? '#14583d' : '#793618';
    const label = classes.get(item.class) + ' ' + Math.round(item.score * 100) + '%';
    const labelWidth = Math.min(canvas.width, ctx.measureText(label).width + 12);
    const labelX = Math.max(0, Math.min(x, canvas.width - labelWidth));
    const labelY = Math.max(0, y - font - 9);
    ctx.strokeStyle = color;
    ctx.strokeRect(x, y, width, height);
    ctx.fillStyle = color;
    ctx.fillRect(labelX, labelY, labelWidth, font + 9);
    ctx.fillStyle = 'white';
    ctx.fillText(label, labelX + 6, labelY + font + 1, Math.max(1, labelWidth - 12));
  }
  ui.preview.hidden = false;
}

function renderReview() {
  const threshold = Number(ui.threshold.value);
  ui['threshold-value'].value = threshold + '%';
  ui.candidates.replaceChildren();
  ui.detections.hidden = true;
  ui.save.disabled = !current || current.saved;
  if (!current) {
    ui.preview.hidden = true;
    ui.findings.textContent = 'Здесь появятся результаты проверки.';
    return;
  }

  const items = visibleCandidates(current.predictions, threshold / 100);
  ui.detections.hidden = items.length === 0;
  items.forEach((item, index) => {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = current.confirmed.has(item);
    checkbox.disabled = current.saved;
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) current.confirmed.add(item);
      else current.confirmed.delete(item);
      draw(items);
    });
    label.append(checkbox, (index + 1) + '. ' + classes.get(item.class) +
      ' · ' + Math.round(item.score * 100) + '%');
    ui.candidates.append(label);
  });
  ui.findings.textContent = items.length
    ? 'Кандидатов на фото: ' + items.length + '. Отметьте фактический мусор.'
    : 'При выбранном пороге бутылки и стаканы не обнаружены.';
  draw(items);
}

function makeEntry(analysis, threshold) {
  const items = visibleCandidates(analysis.predictions, threshold / 100);
  const confirmed = items.filter(item => analysis.confirmed.has(item));
  const bottles = confirmed.filter(item => item.class === 'bottle').length;
  const cups = confirmed.filter(item => item.class === 'cup').length;
  return {
    time: new Date().toISOString(),
    zone: analysis.zone,
    file: analysis.file,
    threshold,
    candidates: items.length,
    bottles,
    cups,
    decision: bottles + cups > 0 ? 'Требуется уборка' : 'Мусор не подтверждён',
  };
}

function renderJournal() {
  ui.entries.replaceChildren();
  for (const entry of [...entries].reverse()) {
    const row = document.createElement('tr');
    const date = new Date(entry.time).toLocaleString('ru-RU');
    for (const value of [date, entry.zone, entry.file, entry.candidates,
      entry.bottles, entry.cups, entry.decision]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    ui.entries.append(row);
  }
  const alerts = entries.filter(entry => entry.decision === 'Требуется уборка').length;
  ui['journal-summary'].textContent = entries.length
    ? 'Проверок: ' + entries.length + ' · Требуется уборка: ' + alerts
    : 'Проверок пока нет.';
  ui.export.disabled = entries.length === 0;
}

// Сохраняем текстовые поля как текст при открытии CSV в таблице.
function csvField(value) {
  let cell = String(value);
  if (typeof value === 'string' && /^[\s]*[=+\-@]/u.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

function journalCsv(rows) {
  return '\ufeff' + [
    csvColumns.map(([label]) => csvField(label)).join(';'),
    ...rows.map(row => csvColumns.map(([, key]) => csvField(row[key])).join(';')),
  ].join('\r\n');
}

ui['analysis-form'].addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const file = ui.photo.files[0];
  const zone = ui.zone.value.trim();
  if (!file || !zone) {
    ui.status.textContent = 'Укажите зону и выберите изображение.';
    return;
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024) {
    ui.status.textContent = 'Выберите JPEG, PNG или WebP размером до 20 МБ.';
    return;
  }

  busy = true;
  current = undefined;
  ui.analyze.disabled = true;
  ui.photo.disabled = true;
  ui.threshold.disabled = false;
  renderReview();
  try {
    ui.status.textContent = 'Подготавливаем фотографию…';
    const image = await readPhoto(file);
    ui.status.textContent = 'Загружаем модель и распознаём объекты…';
    const model = await loadDetector();
    const predictions = await model.detect(image, 40, 0.25);
    current = { file: file.name, zone, image, predictions, confirmed: new Set(), saved: false };
    renderReview();
    ui.status.textContent = 'Фото проверено. Сохраните результат в журнал.';
  } catch (error) {
    console.error(error);
    ui.status.textContent = 'Проверка не выполнена. Проверьте формат фото и доступ к сети, затем повторите.';
  } finally {
    busy = false;
    ui.analyze.disabled = false;
    ui.photo.disabled = false;
  }
});

ui.photo.addEventListener('change', () => {
  current = undefined;
  ui.threshold.disabled = false;
  renderReview();
  ui.status.textContent = ui.photo.files.length ? 'Фото выбрано.' : 'Выберите фотографию.';
});
ui.threshold.addEventListener('input', renderReview);

ui.save.addEventListener('click', () => {
  if (!current || current.saved) return;
  const entry = makeEntry(current, Number(ui.threshold.value));
  entries.push(entry);
  current.saved = true;
  ui.threshold.disabled = true;
  renderReview();
  renderJournal();
  try {
    localStorage.setItem(storageKey, JSON.stringify(entries));
    ui.status.textContent = 'Проверка сохранена. ' + entry.decision + '.';
  } catch {
    ui.status.textContent = 'Проверка добавлена на текущей странице. Скачайте CSV перед закрытием.';
  }
});

ui.export.addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([journalCsv(entries)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'inspection-journal.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

renderJournal();
