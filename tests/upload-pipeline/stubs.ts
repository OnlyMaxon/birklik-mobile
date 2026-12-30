/**
 * Подделки родных модулей для прогона `uploadImages`.
 *
 * ⚠️ Подменяется ТОЛЬКО то, чего в Node не бывает: обработка картинок, Storage,
 * Firestore и готовые объекты Firebase. Проверяемая логика подлинная — файл
 * `src/services/listing-service.ts` копируется как есть, правятся лишь строки
 * ввоза, и каждая такая правка печатается при запуске.
 */

/** Что произошло за прогон — по этому и судим. */
export const log = {
  /** Каждое обращение к обработчику картинок: по нему видно формат кадра. */
  manipulate: [] as {uri: string; format: string}[],
  /** Начала и концы отправок в порядке событий. */
  order: [] as string[],
  /** Пути, по которым легли файлы, в порядке начала отправки. */
  paths: [] as string[],
  /** Наибольшее число одновременных отправок за прогон. */
  peakInFlight: 0,
  /** Как звали `onProgress`. */
  progress: [] as string[],
  /** Как звали `onRetry`: номер снимка, попытка. */
  retries: [] as string[]
}

export function reset(): void {
  log.manipulate = []
  log.order = []
  log.paths = []
  log.peakInFlight = 0
  log.progress = []
  log.retries = []
  inFlight = 0
  failAt = -1
}

let inFlight = 0
let failAt = -1

/** На каком по счёту снимке отправка сорвётся насовсем. */
export function failUploadAt(index: number): void {
  failAt = index
}

export const PixelRatio = {get: () => 2}

export const ImageManipulator = {
  SaveFormat: {PNG: 'png', JPEG: 'jpeg', WEBP: 'webp'},
  async manipulateAsync(
    uri: string,
    _actions: unknown[],
    options: {format: string}
  ): Promise<{uri: string}> {
    log.manipulate.push({uri, format: options.format})
    // Обработка обязана ЗАНИМАТЬ ВРЕМЯ: без паузы отправка и обработка не
    // пересекались бы вовсе, и проверка «пересекаются» ничего бы не значила.
    await new Promise(resolve => setTimeout(resolve, 5))
    return {uri: `${uri}#${options.format}`}
  }
}

export function ref(_storage: unknown, path: string): {path: string} {
  return {path}
}

export async function getDownloadURL(reference: {path: string}): Promise<string> {
  return `https://example/${reference.path}`
}

export async function deleteObject(): Promise<void> {}

export function putFile(reference: {path: string}, _uri: string) {
  // ⚠️ Номер снимка берётся ИЗ ИМЕНИ ФАЙЛА, а не из числа обращений. Сначала
  // здесь стоял счётчик вызовов — и проверка «отказ обрывает подачу» прошла
  // мимо беды: при отказе `retryUpload` зовёт `putFile` заново, повторы
  // посчитались новыми снимками, назначенный на отказ номер достался чужому
  // повтору, и подача доехала до конца. Счётчик вызовов и номер снимка — разные
  // величины, как только появились повторы.
  const index = Number(/_(\d+)\.webp$/.exec(reference.path)?.[1] ?? -1)
  if (!log.paths.includes(reference.path)) log.paths.push(reference.path)
  log.order.push(`начало ${index}`)
  inFlight += 1
  if (inFlight > log.peakInFlight) log.peakInFlight = inFlight

  const task = new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      inFlight -= 1
      log.order.push(`конец ${index}`)
      if (index === failAt) {
        const error = new Error('сеть отвалилась') as Error & {code: string}
        error.code = 'storage/unknown'
        reject(error)
      } else {
        resolve()
      }
    }, 12)
  }) as Promise<void> & {cancel: () => void}
  task.cancel = () => {}
  return task
}

// --- Firestore и прочее, чего этот прогон не трогает ------------------------

export function collection(): unknown {
  return {}
}
export function doc(): unknown {
  return {}
}
export async function addDoc(): Promise<{id: string}> {
  return {id: 'new-listing'}
}
export async function updateDoc(): Promise<void> {}

export const auth = {currentUser: {uid: 'owner-uid'}}
export const db = {}
export const storage = {}

// --- Ядро ------------------------------------------------------------------
//
// ⚠️ Ядро здесь ПОДДЕЛАНО, в отличие от правил повтора, которые берутся
// подлинными. Причина не в лени: внутри ядра ввозы типов написаны без слова
// `type`, а Node, снимая типы, строку ввоза оставляет — и падает, не найдя
// `Amenity` среди настоящих вывозов. Переписывать ядро ради прогона нельзя.
//
// Потери от этого нет: у ядра СВОЙ прогон (`core`, 123 проверки), и предел
// снимков по тарифу проверяется именно там. Здесь важно одно — что предел
// вообще есть и очередь по нему режется.
export const TIER_PHOTO_LIMITS = {standard: 20, vip: 20, premium: 30}
export const resolveCityQuery = (query: string) => query
export const pricesFromDaily = (daily: number) => ({
  daily,
  weekly: daily * 6,
  monthly: daily * 24,
  currency: 'AZN'
})
export const storagePathFromImageSource = (source: string) => source
export const localizedText = (value: string) => ({az: value, en: value, ru: value})

/** Разбор ответа обратного геокодера. Своя проверка у него в ядре. */
export type ReverseGeocodeResponse = {display_name?: unknown; address?: Record<string, unknown>}
export const reverseAddressFrom = (data: ReverseGeocodeResponse | null | undefined) =>
  typeof data?.display_name === 'string' ? data.display_name : ''
