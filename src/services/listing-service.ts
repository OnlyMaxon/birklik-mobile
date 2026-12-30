import {PixelRatio} from 'react-native'
import {addDoc, collection, doc, updateDoc} from '@react-native-firebase/firestore'
import {deleteObject, getDownloadURL, ref, putFile} from '@react-native-firebase/storage'
import * as ImageManipulator from 'expo-image-manipulator'

import type {Amenity, LocationCategory, Property, PropertyType} from '@birklik/core/types'
import {pricesFromDaily, resolveCityQuery, TIER_PHOTO_LIMITS} from '@birklik/core/data'
import {storagePathFromImageSource} from '@birklik/core/utils/images'
import {localizedText} from '@birklik/core/utils/localized'
import {reverseAddressFrom, type ReverseGeocodeResponse} from '@birklik/core/utils/geocode'

import {retryUpload} from '@/lib/upload-retry'
import {auth, db, storage} from '@/lib/firebase'

/**
 * Создание объявления.
 *
 * ⚠️ Только обычный тариф. Платные (`vip`, `premium`) на сайте создаются
 * черновиком и активируются подтверждённым ответом Azericard — то есть требуют
 * оплаты, а её в приложении нет и в первой версии не будет: правило Apple 3.1.1
 * запрещает вести из приложения на внешнюю оплату. Продвижение остаётся на
 * сайте, и правила Firestore за этим следят сами: платный тариф разрешено
 * создавать только со статусом `draft`.
 *
 * Объявление уходит со статусом `pending` — как и с сайта, его смотрит
 * модератор. Правила требуют именно этой пары: `standard` + `pending`.
 */

// ⚠️ Ровно те же числа, что у сайта в `compressPropertyImage`
// (`compressImage(file, 900, 675, 0.75, true)`). Снимки из приложения и из
// браузера обязаны получаться одинаковыми: иначе одна и та же площадка отдаёт
// объявления разного веса и качества, а прокси картинок кэширует их вперемешку.
const MAX_IMAGE_WIDTH = 900
const MAX_IMAGE_HEIGHT = 675
const IMAGE_QUALITY = 0.75

/**
 * Последний предохранитель на число снимков.
 *
 * ⚠️ Здесь стояло 15 — число, взятое ниоткуда: сайт всё это время принимал 20
 * у обычного и VIP, 30 у Premium. Лишние отрезались молча, и человек, купивший
 * Premium ради тридцати снимков, получал пятнадцать без единого слова.
 *
 * Предел ПО ТАРИФУ проверяет форма (`listing-form.tsx`) — там его видно в
 * счётчике и там же он объясняется ошибкой. Сюда попадает уже отобранное, и
 * этот потолок — страховка от пути в обход формы, а не рабочее ограничение.
 * Поэтому он равен наибольшему из возможных.
 */
const MAX_IMAGES = TIER_PHOTO_LIMITS.premium

/**
 * Загрузка ОДНОГО снимка: сколько попыток и сколько ждать между ними.
 *
 * ⚠️ Повтор здесь появился по донесению ELAN-9K66 от 2026-11-23 — первому, что
 * прислала функция `reportClientError`. Устройство Galaxy S23 FE, Android 16,
 * сборка 21: водяной знак прошёл (прошлая беда вылечена), девять снимков уехали
 * ровно по 5,3 секунды каждый, а десятый отказал
 * `[storage/unknown] The server has terminated the upload session`. Одна осечка
 * одного снимка роняла ВСЮ подачу: двадцать минут работы — и ничего, кроме
 * осиротевших файлов в хранилище.
 *
 * Отсюда и числа. Четыре попытки с ожиданием 1 / 3 / 7 секунд: сорванная сессия
 * загрузки лечится повтором с нуля, а не упорством в той же. Повторяется ТОЛЬКО
 * отправка — знак и сжатие уже сделаны и переделывать их незачем.
 */
const UPLOAD_ATTEMPTS = 4
const UPLOAD_BACKOFF = [1000, 3000, 7000]

/**
 * Сколько ВИДИМОГО времени даётся одному снимку, прежде чем считать загрузку
 * зависшей, отменить её и начать заново.
 *
 * ⚠️ Это второй отказ из того же вечера, и он опаснее первого: вторая попытка
 * того же человека не отказала вовсе. Одиннадцать снимков уехали, а двенадцатый
 * повис — ни ошибки, ни продвижения, ни донесения, потому что `putFile` просто
 * никогда не ответил. Экран остался с полосой загрузки навсегда. Молчащий отказ
 * не лечится повтором: повторять нечего, пока обещание не отказало.
 *
 * Сорок пять секунд — с большим запасом: в том же разборе снимок уезжал за 5,3
 * секунды, самый тяжёлый за 7. Считается время ТОЛЬКО с открытым приложением
 * (`activeDelay`): в фоне загрузка законно висит долго и доезжает — там же
 * измерено 88 секунд с успешным продолжением. Отменить такую было бы вредом.
 */
const UPLOAD_STALL = 45000

/** Баку — запасной вариант, если геокодер не ответил. Тот же, что на сайте. */
export const DEFAULT_COORDINATES = {lat: 40.4093, lng: 49.8671}

/**
 * Заголовки для Nominatim.
 *
 * ⚠️ `User-Agent` тут обязателен, и без него геокодер в приложении НЕ РАБОТАЛ
 * ВООБЩЕ — ни для одного запроса. Политика OSM требует опознавательной строки,
 * а Android по умолчанию представляется `okhttp/4.x`, и на неё Nominatim
 * отвечает `403 Access denied`. Код возвращал запасные координаты, экран писал
 * «не нашлось», и выглядело это как будто OSM не знает ни Баку, ни Yasamal.
 *
 * Измерено 2026-09-25:
 * ```
 * okhttp/4.12.0                     403
 * пустой User-Agent                 403
 * Mozilla/5.0 (обобщённый)          403
 * Birklik.az/1.0 (info@birklik.az)  200
 * ```
 *
 * На сайте этой беды нет: там запрос идёт из браузера с его настоящей строкой,
 * а подменить `User-Agent` из `fetch` браузер всё равно не даёт — заголовок
 * запрещённый. Поэтому правка только здесь.
 */
const NOMINATIM_HEADERS = {
  'User-Agent': 'Birklik.az/1.0 (info@birklik.az)',
  'Accept-Language': 'az'
}

/**
 * Координаты по названию места — тем же геокодером, что и сайт
 * (`geocodeCity` в `use-listing-editor.ts`): OpenStreetMap Nominatim с
 * ограничением по Азербайджану.
 *
 * Без координат объявление не попадёт ни на карту витрины, ни в раздел
 * «похожие». Поэтому при отказе геокодера возвращаем Баку, а не ничего: метка
 * не на месте хуже точной, но лучше отсутствующей.
 */
export async function geocode(query: string): Promise<{lat: number; lng: number}> {
  try {
    // ⚠️ Запрос приводится к официальному написанию, и это НЕ мелочь. Сайт так
    // делал с самого начала, приложение — нет, и разницу видно на ответах
    // геокодера: на «Gebele» он отдаёт улицу «Qədim Qəbələ» в Xətai районе
    // БАКУ, а не город Qəbələ. Ответ успешный и правдоподобный, поймать нечем —
    // объявление молча получало метку в другом городе.
    const url =
      'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=az&q=' +
      encodeURIComponent(resolveCityQuery(query))
    const response = await fetch(url, {headers: NOMINATIM_HEADERS})
    if (!response.ok) return DEFAULT_COORDINATES

    const results = (await response.json()) as Array<{lat: string; lon: string}>
    const lat = Number(results?.[0]?.lat)
    const lng = Number(results?.[0]?.lon)

    return Number.isFinite(lat) && Number.isFinite(lng)
      ? {lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6))}
      : DEFAULT_COORDINATES
  } catch {
    return DEFAULT_COORDINATES
  }
}

/**
 * Адрес по координатам — для точки, поставленной пальцем на карте.
 *
 * Тем же Nominatim, что и прямой поиск, и ровно для того же, для чего это
 * делает сайт (`onAddressReverse` у `LocationMap`): человек ткнул в карту, а
 * поле адреса осталось от прежнего места — объявление ушло бы с меткой в одном
 * районе и подписью о другом.
 *
 * Пустая строка означает «не вышло». Вызывающий обязан в этом случае оставить
 * то, что человек написал сам: затирать введённое молчаливой неудачей нельзя.
 */
export async function reverseGeocode(lat: number, lng: number): Promise<string> {
  try {
    // ⚠️ `addressdetails=1` обязателен: без него в ответе нет разбора по полям,
    // и подставить короткое имя места неоткуда.
    const url =
      'https://nominatim.openstreetmap.org/reverse?format=json&zoom=18&addressdetails=1&' +
      `lat=${lat}&lon=${lng}`
    const response = await fetch(url, {headers: NOMINATIM_HEADERS})
    if (!response.ok) return ''

    // ⚠️ Разбор — ОБЩИЙ с сайтом (`reverseAddressFrom` в ядре). Здесь
    // возвращался `display_name` ЦЕЛИКОМ, и в поле адреса уезжал блок вида
    // «Baku Electronics, Almas İldırım küç., Mərdəkan, 1044, Azərbaycan», тогда
    // как сайт подставлял «Mərdəkan». Там же проверка, что точка в
    // Азербайджане, и очистка ответа — их тут не было вовсе.
    return reverseAddressFrom((await response.json()) as ReverseGeocodeResponse)
  } catch {
    return ''
  }
}

export interface NewListing {
  title: string
  description: string
  type: PropertyType
  city: string
  district: string
  address: string
  price: number
  rooms: number
  area: number
  minGuests: number
  maxGuests: number
  /** Метки места внутри города. По ним отбирает фильтр сайта. */
  locationTags: string[]
  locationCategory: LocationCategory
  /** «Доп. фильтры» и «Рядом» — по ним тоже отбирает сайт. */
  extraFeatures: string[]
  nearbyPlaces: string[]
  amenities: Amenity[]
  coordinates: {lat: number; lng: number}
  images: string[]
  /**
   * ⚠️ Без почты. Она лежала в `owner.email` самого объявления, а `properties`
   * читаются ВСЕМИ: почты всех арендодателей выгружались одним запросом без
   * входа. Показывается она при этом нигде — и здесь, и на сайте на странице
   * объявления видны только имя и телефон. Модератору её отдаёт профиль
   * (`users/{uid}`), куда у него есть право. Пункт 21 аудита 2026-12-24.
   */
  owner: {name: string; phone: string}
  /**
   * Тариф, выбранный при подаче. По умолчанию бесплатный.
   *
   * ⚠️ От него зависит СТАТУС, и это требование правил, а не удобство:
   * `standard` обязан создаваться со `pending`, платный — с `draft`. Правила
   * проверяют эту пару дословно и отклоняют любое другое сочетание. Платное
   * объявление выходит из `draft` только когда сервер подтвердит оплату.
   */
  tier?: 'standard' | 'vip' | 'premium'
}

export interface PickedImage {
  uri: string
  width: number
  height: number
}

/**
 * Отправка одного готового снимка в хранилище.
 *
 * Сама по себе `putFile` — одна попытка без срока: она либо ответит, либо нет.
 * Правила повтора живут отдельно, в `retryUpload`, и там же проверяются
 * прогоном — здесь остаётся только то, что знает про Firebase.
 *
 * ⚠️ Имя файла между попытками НЕ меняется намеренно. Незавершённая загрузка
 * объекта в хранилище не создаёт, так что повтор не плодит мусор и не множит
 * осиротевшие снимки, по которым мы такие отказы и читаем.
 */
function uploadOne(
  reference: ReturnType<typeof ref>,
  uri: string,
  onRetry?: (attempt: number, code: string) => void
): Promise<void> {
  return retryUpload({
    attempts: UPLOAD_ATTEMPTS,
    backoff: UPLOAD_BACKOFF,
    stall: UPLOAD_STALL,
    onRetry,
    start: () => {
      const task = putFile(reference, uri)
      return {
        done: (async () => {
          await task
        })(),
        cancel: () => {
          task.cancel()
        }
      }
    }
  })
}

/**
 * Загружает выбранные фотографии в Storage и возвращает их адреса.
 *
 * ⚠️ Папка — по ЗАГРУЖАЮЩЕМУ, а не по владельцу объявления: этого требуют
 * правила Storage (`request.auth.uid == userId` в пути). На сайте так же, и
 * чистка осиротевших файлов на это опирается.
 *
 * Сжатие повторяет сайт один в один: вписать в 900×675 с сохранением пропорций,
 * качество 0.75, формат webp. Снимок с телефона бывает и на двадцать мегабайт,
 * а правила Storage не пускают тяжелее десяти — но дело не только в пределе:
 * несжатые снимки из приложения испортили бы скорость витрины, ради которой
 * фотографии на сайте однажды уже пережимали с 308 МБ до 78.
 *
 * Уменьшаем ТОЛЬКО если снимок больше рамки: растягивать маленький незачем.
 */
export async function uploadImages(
  images: PickedImage[],
  /**
   * Наложение водяного знака. Передаётся сверху, потому что рисуется видом:
   * чистой функцией совместить две картинки в React Native нельзя — см.
   * `useWatermark`. Без него снимки уйдут без знака и станут заметно отличаться
   * от загруженных с сайта.
   */
  watermark?: (image: PickedImage) => Promise<string>,
  /**
   * Сколько снимков готово из скольких. Зовётся после каждого — по этим числам
   * экран подачи рисует полосу загрузки.
   *
   * ⚠️ Доля настоящая намеренно. Снимок с водяным знаком на небыстром телефоне
   * обрабатывается секунды, двадцать снимков — десятки секунд, и всё это время
   * системный кружок не отличим от зависшего приложения. Бегунок «по таймеру»
   * был бы хуже: он обещает срок, которого никто не обещал.
   */
  onProgress?: (done: number, total: number) => void,
  /**
   * Зовётся, когда отправка снимка сорвалась и начинается новая попытка.
   *
   * ⚠️ Нужен не экрану, а донесению об ошибке: по числу повторов видно, лечит
   * ли повтор то, что отказывало 23.11, или беда глубже. Без этого счётчика
   * успешная подача с тремя повторами и успешная подача с первого раза выглядят
   * одинаково — и мы снова ничего не узнаем.
   */
  onRetry?: (index: number, attempt: number, code: string) => void
): Promise<string[]> {
  const userId = auth.currentUser?.uid
  if (!userId) throw new Error('not-authenticated')

  const urls: string[] = []
  /** Отправка, идущая прямо сейчас. Ровно одна — см. разбор в цикле. */
  let pending: Promise<string> | null = null
  /**
   * Сколько отправок НАЧАТО. Считается отдельно от `urls.length`: та растёт
   * только на завершённых, а имя файла и номер для донесения нужны в тот миг,
   * когда отправка лишь начинается.
   */
  let started = 0
  // Лишние снимки отрезаются ниже, поэтому считаем по тому же срезу: иначе
  // полоса встала бы на 15 из 20 и не доехала никогда.
  const queue = images.slice(0, MAX_IMAGES)
  onProgress?.(0, queue.length)

  for (const image of queue) {
    const ratio = Math.min(
      MAX_IMAGE_WIDTH / image.width,
      MAX_IMAGE_HEIGHT / image.height,
      1
    )
    const width = Math.round(image.width * ratio)
    const height = Math.round(image.height * ratio)

    // ⚠️ Кадр для наложения знака готовится в ФИЗИЧЕСКИХ пикселях экрана, а не
    // в итоговом размере.
    //
    // Знак наносится снимком вида (`useWatermark`), а вид снимается в пикселях
    // устройства: его размер в точках умножается на плотность экрана. Отдай мы
    // сюда кадр уже в итоговом размере — вид растянул бы его на плотность и снял
    // бы интерполированную размазню. Так и было: на телефоне с 420 dpi кадр
    // 328×675 превращался в 861×1772, деталей не прибавлялось, а резкость
    // пропадала совсем. Снимки из приложения весили 9–18 КБ против 105–213 КБ у
    // того же сайта — в разы меньше данных на пиксель.
    //
    // Поэтому в вид отдаём кадр ровно той ширины, которую вид займёт в пикселях:
    // отрисовка выходит один в один, без растягивания. Больше оригинала не
    // просим — `Math.min(…, 1)` не даёт увеличить маленький снимок.
    const stageRatio = Math.min(ratio * PixelRatio.get(), 1)
    const stage =
      stageRatio < 1
        ? await ImageManipulator.manipulateAsync(
            image.uri,
            [
              {
                resize: {
                  width: Math.round(image.width * stageRatio),
                  height: Math.round(image.height * stageRatio)
                }
              }
            ],
            // ⚠️ JPEG, а НЕ PNG — и это главная правка пункта 27 аудита
            // 2026-12-24. Здесь готовится промежуточный кадр, который дальше
            // всё равно перекодируется в WEBP с потерями, то есть хранить его
            // без потерь незачем. А стоило это дорого: PNG сжимает фотографию
            // deflate-ом по всей площади, и на телефоне с плотностью 2,625
            // кадр выходил 2362×1772 — 4,2 мегапикселя лишней работы, плюс
            // запись и чтение файла втрое большего размера.
            //
            // ⚠️ `compress: 1`, то есть наивысшее качество JPEG: меняем КОДЕК,
            // а не качество. Пояснение «снимаем без потерь» относится к снимку
            // ВИДА ниже, где важна резкость краёв знака; к фотографии на этом
            // шаге — нет.
            //
            // ⚠️ Размер кадра не трогаем. Он обязан считаться в физических
            // пикселях экрана — иначе вид снимет растянутую размазню, это уже
            // было и разобрано выше.
            {compress: 1, format: ImageManipulator.SaveFormat.JPEG}
          )
        : {uri: image.uri}

    // Размер ВИДА задаётся в точках и равен итоговому кадру: от него считается
    // логотип (35% ширины), и на сайте он считается от той же величины.
    const marked = watermark ? await watermark({uri: stage.uri, width, height}) : stage.uri

    // Снимок вида пришёл в пикселях устройства — приводим к итоговому размеру и
    // кодируем один раз, как холст на сайте. Уменьшение здесь обязательно: без
    // него размер файла зависел бы от плотности экрана того, кто подаёт
    // объявление, и снимки из приложения перестали бы совпадать с сайтом.
    const compressed = await ImageManipulator.manipulateAsync(marked, [{resize: {width, height}}], {
      compress: IMAGE_QUALITY,
      format: ImageManipulator.SaveFormat.WEBP
    })

    const index = started++
    const name = `${Date.now()}_${index}.webp`
    const reference = ref(storage, `properties/${userId}/${name}`)

    // ⚠️ Отправка ПРЕДЫДУЩЕГО снимка дожидается здесь, а не сразу после её
    // начала. Пока телефон уменьшал, помечал знаком и кодировал этот снимок —
    // предыдущий всё это время уходил по сети. Раньше шаги шли строго подряд:
    // отправили, дождались, только потом взялись за следующий, и время сети
    // целиком прибавлялось ко времени обработки. Пункт 27 аудита 2026-12-24.
    //
    // ⚠️ В полёте ВСЕГДА не больше одной отправки, и это не осторожность ради
    // осторожности: порядок снимков важен (первый идёт на карточку), а отказ
    // должен обнаруживаться рядом с тем снимком, на котором случился, — иначе
    // подача рушилась бы в конце, после всей работы.
    if (pending) {
      urls.push(await pending)
      onProgress?.(urls.length, queue.length)
    }

    // putFile, а не putString: файл лежит на устройстве, и читать его в память
    // целиком ради загрузки незачем. Повтор и срок на зависание — в `uploadOne`.
    //
    // Полный адрес с токеном, а не путь через прокси: база общая с сайтом, а
    // Storage без токена отбивает App Check. На чтении адрес всё равно
    // переписывается — см. `withImageUrls`.
    pending = uploadOne(reference, compressed.uri, (attempt, code) =>
      onRetry?.(index, attempt, code)
    ).then(() => getDownloadURL(reference))

    // ⚠️ Отдельный «поглотитель» отказа. Отправка теперь живёт своей жизнью,
    // пока мы готовим следующий снимок, и если цикл оборвётся раньше, чем мы
    // до неё доберёмся — например, не удастся уменьшить картинку, — её отказ
    // остался бы НЕОБРАБОТАННЫМ. В React Native это не роняет приложение, но
    // сыплет в журнал предупреждением, за которым потом ищут несуществующую
    // беду. Настоящую ошибку мы всё равно получим: `await pending` ниже ждёт
    // ИСХОДНОЕ обещание, а не это.
    void pending.catch(() => {})

  }

  // Последняя отправка — за пределами цикла: обрабатывать больше нечего, и
  // дожидаться её теперь некому.
  if (pending) {
    urls.push(await pending)
    onProgress?.(urls.length, queue.length)
  }

  return urls
}

/**
 * Убирает снимки, загруженные сорвавшейся подачей.
 *
 * ⚠️⚠️ Снимки грузятся ДО создания объявления, значит отказ записи оставляет их
 * ничьими. Повтор грузит новый комплект — имя файла строится из `Date.now()`, —
 * и при настойчивом человеке их набираются десятки. По донесениям 10.12 и
 * 23.11 подача обрывалась на 10-м и 8-м снимке из 20: восемнадцать файлов уже
 * лежат в хранилище и никому не принадлежат.
 *
 * Пока они там, они ОТКРЫТЫ НА ЧТЕНИЕ по прямой ссылке — правила хранилища
 * разрешают читать `properties/**` всем. Недельная уборка подберёт их только
 * через 30 дней. Аудит 2026-12-24, пункт 14.
 *
 * ⚠️ Никогда не бросает: это уборка, а не действие человека. Её отказ не должен
 * подменить настоящую причину, по которой подача не удалась.
 */
export async function removeUploadedImages(urls: string[]): Promise<number> {
  let removed = 0
  for (const url of urls) {
    const path = storagePathFromImageSource(url)
    if (!path) {
      console.warn('[Подача] адрес снимка не разобрался, файл остался:', url)
      continue
    }
    try {
      await deleteObject(ref(storage, path))
      removed += 1
    } catch (error) {
      console.warn('[Подача] не удалось убрать снимок', path, error)
    }
  }
  return removed
}

export async function createListing(listing: NewListing): Promise<string> {
  const userId = auth.currentUser?.uid
  if (!userId) throw new Error('not-authenticated')

  const tier = listing.tier ?? 'standard'

  const now = new Date().toISOString()

  // Заголовок и описание кладутся во все три языка одинаковыми — так же
  // поступает сайт. Отдельного перевода при подаче никто не пишет, а пустой
  // язык означал бы пустую карточку для части посетителей.

  const document: Omit<Property, 'id'> = {
    title: localizedText(listing.title),
    description: localizedText(listing.description),
    address: localizedText(listing.address),
    type: listing.type,
    city: listing.city,
    district: listing.district,
    // ⚠️ Множители БЕРУТСЯ ИЗ ЯДРА, а не умножаются здесь. Неделя по цене шести
    // ночей, месяц по цене двадцати четырёх — это скидка за длительность, а не
    // простое умножение, и в приложении когда-то стояло 7 и 30: те же сутки
    // давали разную недельную цену в зависимости от того, откуда подали
    // объявление. Задвоено это было в пяти местах — пункт 33 аудита
    // 2026-12-24.
    price: pricesFromDaily(listing.price),
    rooms: listing.rooms,
    area: listing.area,
    // Обе границы вместимости спрашиваются в форме, как на сайте. Раньше
    // нижняя жёстко ставилась единицей — форма её не спрашивала вовсе.
    minGuests: listing.minGuests,
    maxGuests: listing.maxGuests,
    // ⚠️ Без этих двух полей объявление не попадает в отбор по району на
    // сайте: фильтр смотрит именно `locationTags`. Приложение их не писало
    // вовсе — см. CityLocationPicker.
    locationTags: listing.locationTags,
    locationCategory: listing.locationCategory,
    extraFeatures: listing.extraFeatures,
    nearbyPlaces: listing.nearbyPlaces,
    amenities: listing.amenities,
    coordinates: listing.coordinates,
    images: listing.images,
    owner: listing.owner,
    ownerId: userId,
    // Ниже — то, что правила проверяют дословно, парой. `isFeatured` и сроки
    // платных тарифов клиенту не отдаются ни при каком тарифе: их ставит только
    // сервер после подтверждённой оплаты (`applyPaidTier`).
    //
    // Платное объявление создаётся ЧЕРНОВИКОМ и на витрину не попадает, пока
    // оплата не подтверждена. Так же устроен сайт: иначе неоплаченный премиум
    // висел бы наверху выдачи.
    listingTier: tier,
    status: tier === 'standard' ? 'pending' : 'draft',
    isFeatured: false,
    isActive: true,
    views: 0,
    likes: [],
    favorites: [],
    comments: [],
    createdAt: now,
    updatedAt: now
  } as Omit<Property, 'id'>

  const created = await addDoc(collection(db, 'properties'), document)
  return created.id
}

/**
 * Правка объявления владельцем.
 *
 * ⚠️ Список полей закрытый и повторяет то, что разрешают правила. Владельцу
 * запрещены `status`, `listingTier`, сроки платных тарифов, `isFeatured`, а
 * также репутация: оценки, отзывы, комментарии, просмотры и отметки. Передай мы
 * их сюда «на всякий случай» — Firestore отклонил бы запись целиком, и правка
 * описания перестала бы работать из-за поля, которого человек не трогал.
 */
export interface ListingEdit {
  title: string
  description: string
  type: PropertyType
  city: string
  district: string
  address: string
  price: number
  rooms: number
  area: number
  minGuests: number
  maxGuests: number
  locationTags: string[]
  locationCategory: LocationCategory
  /** «Доп. фильтры» и «Рядом» — по ним тоже отбирает сайт. */
  extraFeatures: string[]
  nearbyPlaces: string[]
  amenities: Amenity[]
  coordinates: {lat: number; lng: number}
  images: string[]
}

export async function updateListing(propertyId: string, edit: ListingEdit): Promise<void> {

  await updateDoc(doc(db, 'properties', propertyId), {
    title: localizedText(edit.title),
    description: localizedText(edit.description),
    address: localizedText(edit.address),
    type: edit.type,
    city: edit.city,
    district: edit.district,
    // Те же множители из ядра, что при создании и на сайте.
    price: pricesFromDaily(edit.price),
    rooms: edit.rooms,
    area: edit.area,
    minGuests: edit.minGuests,
    maxGuests: edit.maxGuests,
    locationTags: edit.locationTags,
    locationCategory: edit.locationCategory,
    extraFeatures: edit.extraFeatures,
    nearbyPlaces: edit.nearbyPlaces,
    amenities: edit.amenities,
    coordinates: edit.coordinates,
    images: edit.images,
    updatedAt: new Date().toISOString()
  })
}

/**
 * Правка модератором — то же содержимое плюс то, что владельцу недоступно.
 *
 * Статус, тариф и срок платного тарифа модератор ставит вручную: так на сайте
 * выдают премиум после оплаты вне Azericard. Право живёт в заявке токена,
 * правила его признают.
 *
 * `isFeatured` выводится из тарифа, а не спрашивается отдельно — так же, как в
 * редакторе модератора на сайте.
 */
export interface ModeratorEdit extends ListingEdit {
  status: string
  listingTier: 'standard' | 'vip' | 'premium'
  /** 'YYYY-MM-DD' или пусто. Пустое означает «без срока», то есть обычный тариф. */
  expiresAt: string
}

export async function updateListingAsModerator(
  propertyId: string,
  edit: ModeratorEdit
): Promise<void> {

  // ⚠️ Срок пишется в поле СВОЕГО тарифа, а поле чужого обязательно чистится.
  // У премиума и VIP они разные, и без очистки переключение VIP → премиум
  // оставило бы `vipExpiresAt` от прошлого тарифа: `isTierActive` увидела бы
  // действующий VIP, и объявление показывалось бы с обоими значками. На сайте
  // это сделано так же — там оба поля переписываются на каждом сохранении.
  const expiry =
    edit.listingTier === 'premium'
      ? {
          premiumExpiresAt: edit.expiresAt ? new Date(edit.expiresAt).toISOString() : '',
          vipExpiresAt: ''
        }
      : edit.listingTier === 'vip'
        ? {
            vipExpiresAt: edit.expiresAt ? new Date(edit.expiresAt).toISOString() : '',
            premiumExpiresAt: ''
          }
        : {premiumExpiresAt: '', vipExpiresAt: ''}

  await updateDoc(doc(db, 'properties', propertyId), {
    title: localizedText(edit.title),
    description: localizedText(edit.description),
    address: localizedText(edit.address),
    type: edit.type,
    city: edit.city,
    district: edit.district,
    // Те же множители из ядра, что при создании и на сайте.
    price: pricesFromDaily(edit.price),
    rooms: edit.rooms,
    area: edit.area,
    minGuests: edit.minGuests,
    maxGuests: edit.maxGuests,
    locationTags: edit.locationTags,
    locationCategory: edit.locationCategory,
    extraFeatures: edit.extraFeatures,
    nearbyPlaces: edit.nearbyPlaces,
    amenities: edit.amenities,
    coordinates: edit.coordinates,
    images: edit.images,
    status: edit.status,
    listingTier: edit.listingTier,
    isFeatured: edit.listingTier === 'premium',
    ...expiry,
    // Кто правил. Нужно журналу изменений тарифа на сервере: триггер
    // `auditTierChanges` видит, что ступень или дата поменялись, но вошедшего у
    // него нет — автор приходит только отсюда.
    //
    // ⚠️ Этот экран правит тариф и даты РУКАМИ, наравне с редактором модератора
    // на сайте, и без этого поля правка из приложения попадала бы в журнал с
    // «автор неизвестен» — как будто её сделали через консоль Firebase.
    updatedBy: auth.currentUser?.uid ?? '',
    updatedAt: new Date().toISOString()
  })
}
