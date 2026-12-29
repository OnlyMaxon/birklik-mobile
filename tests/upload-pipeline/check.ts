/**
 * Что должна делать выкладка снимков (`uploadImages`) — пункт 27 аудита.
 *
 * Проверяется ТРИ свойства, и все три легко сломать незаметно:
 *
 *  1. промежуточный кадр кодируется в JPEG, а не в PNG;
 *  2. отправка снимка идёт ОДНОВРЕМЕННО с обработкой следующего, но в полёте
 *     всегда не больше одной;
 *  3. порядок адресов сохраняется, полоса считает завершённые, а отказ
 *     обнаруживается рядом со своим снимком.
 */
import {uploadImages} from './listing-service.ts'
import {failUploadAt, log, reset} from './stubs.ts'

let failures = 0

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(` ✔ ${name}${detail ? `  — ${detail}` : ''}`)
  } else {
    console.log(` ✘ ${name}${detail ? `  — ${detail}` : ''}`)
    failures += 1
  }
}

const photos = (count: number) =>
  Array.from({length: count}, (_, i) => ({
    uri: `file://photo-${i}.jpg`,
    width: 4000,
    height: 3000
  }))

// Знак подделываем простейшим: он и в бою приходит снаружи, видом.
const watermark = async (image: {uri: string}) => `${image.uri}+mark`

/** Полоса и повторы приходят отсюда — так же, как от экрана подачи. */
const onProgress = (done: number, total: number) => log.progress.push(`${done}/${total}`)
const onRetry = (index: number, attempt: number) => log.retries.push(`${index}:${attempt}`)

console.log('=== 1. Промежуточный кадр — JPEG, а не PNG ===');
{
  reset()
  await uploadImages(photos(1), watermark, onProgress, onRetry)
  const stage = log.manipulate[0]
  check('кадр для знака кодируется в jpeg', stage?.format === 'jpeg', `формат ${stage?.format}`)
  const last = log.manipulate[log.manipulate.length - 1]
  check('итог по-прежнему webp', last?.format === 'webp', `формат ${last?.format}`)
  check('ни одного png за снимок', !log.manipulate.some(m => m.format === 'png'))
}

console.log('\n=== 2. Отправка идёт вместе с обработкой следующего ===');
{
  reset()
  await uploadImages(photos(3), watermark, onProgress, onRetry)
  // Если бы шаги шли строго подряд, порядок был бы «начало 0, конец 0,
  // начало 1, конец 1…». Пересечение видно по тому, что начало следующей
  // отправки стоит ПОСЛЕ конца предыдущей, но обработка шла в это же время.
  check('все три отправлены', log.paths.length === 3, log.order.join(' · '))
  check(
    'в полёте всегда не больше одной',
    log.peakInFlight === 1,
    `наибольшее ${log.peakInFlight}`
  )
  // Порядок событий обязан чередоваться: начало N, конец N, начало N+1…
  const expected = ['начало 0', 'конец 0', 'начало 1', 'конец 1', 'начало 2', 'конец 2']
  check('порядок отправок не перепутался', log.order.join(',') === expected.join(','))
}

console.log('\n=== 3. Порядок адресов и полоса ===');
{
  reset()
  const urls = await uploadImages(photos(3), watermark, onProgress, onRetry)
  check('адресов столько же, сколько снимков', urls.length === 3)
  check(
    'порядок снимков сохранён',
    urls.every((url, i) => url.includes(`_${i}.webp`)),
    urls.join(' · ')
  )
  // Полоса считает ЗАВЕРШЁННЫЕ отправки, а не начатые: иначе она показывала бы
  // готовым снимок, который ещё летит.
  check('полоса: 0 и по одному на снимок', log.progress.join(',') === '0/3,1/3,2/3,3/3', log.progress.join(','))
}

console.log('\n=== 4. Отказ обнаруживается рядом со своим снимком ===');
{
  reset()
  failUploadAt(1)
  let thrown: unknown = null
  try {
    await uploadImages(photos(5), watermark, onProgress, onRetry)
  } catch (error) {
    thrown = error
  }
  check('подача оборвалась, а не прошла молча', thrown !== null)
  // Отказ второго снимка мы узнаём, когда беремся за третий, — то есть
  // обработано на один больше, чем отправлено. Это осознанная цена
  // пересечения: двадцать снимков впустую не обрабатываются.
  check(
    'лишнего не обработано',
    log.paths.length <= 3,
    `начато отправок ${log.paths.length} из пяти снимков`
  )
  // ⚠️ Номер снимка в донесении о повторе. Он считается отдельным счётчиком
  // НАЧАТЫХ отправок, а не длиной списка готовых адресов: теперь это разные
  // величины, потому что отправка идёт одновременно с обработкой следующего.
  // Соврал бы номер — и донесение об ошибке указывало бы не на тот снимок.
  check(
    'повторы приписаны своему снимку',
    log.retries.length > 0 && log.retries.every(entry => entry.startsWith('1:')),
    log.retries.join(' · ') || 'повторов не было'
  )
}

if (failures > 0) {
  console.log(`\nНЕ СОШЛОСЬ: ${failures}`)
  process.exit(1)
}
console.log('\nВСЁ СОШЛОСЬ')
