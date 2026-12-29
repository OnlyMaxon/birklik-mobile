import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  updateDoc,
  where
} from '@react-native-firebase/firestore'
import {deleteObject, ref} from '@react-native-firebase/storage'

import type {
  Booking,
  Comment,
  CommentReport,
  MonthlyRevenue,
  Property
} from '@birklik/core/types'
import {storagePathFromImageSource} from '@birklik/core/utils/images'

import {auth, db, storage} from '@/lib/firebase'
import {toFullImageUrl, withImageUrls} from '@/lib/images'
import {pickLocalized} from '@birklik/core/utils/localized'

/**
 * Модераторка.
 *
 * ⚠️ В отличие от комментариев и оценок, ЭТО работает прямо из приложения, без
 * сервера. Правила Firestore дают модератору полный доступ на запись
 * (`|| isModerator()` в ветке обновления), потому что право живёт в заявке
 * токена — подделать его с клиента нельзя, а сервер для проверки не нужен.
 *
 * Заявка приезжает в токене и ставится скриптом под сервис-аккаунтом. Поле
 * `isModerator` в документе профиля правом НЕ является: им пользуется только
 * серверная рассылка жалоб.
 */

/**
 * Объявления, ожидающие проверки.
 *
 * ⚠️ `withImageUrls` обязателен — см. разбор в `getAllProperties` ниже.
 */
export function pendingFrom(properties: Property[]): Property[] {
  return properties.filter(property => property.status === 'pending')
}

/**
 * Все объявления площадки — в любом статусе.
 *
 * ⚠️ Именно ВСЕ, а не только активные: модератору нужно видеть и снятые, и
 * черновики, и отклонённые. Витрина такого не покажет — она отсеивает по
 * `isOnDisplay`, — и без этого раздела найти отключённое объявление в
 * приложении было нечем. На сайте такой раздел есть.
 *
 * Сортировка в памяти: `orderBy('createdAt')` молча выбрасывает записи без
 * этого поля, а в боевой базе такие есть.
 *
 * ⚠️ **`withImageUrls` здесь обязателен, и его тут не было до 2026-11-12.**
 * В базе часть снимков записана ОТНОСИТЕЛЬНЫМ путём `/api/images/...` — сайту
 * этого хватает, он живёт на одном домене с прокси, а приложению достраивать
 * его нечем. Без обёртки такие карточки показывали белую пустоту, а соседние —
 * те, что записаны полной ссылкой Storage, — грузились как ни в чём не бывало.
 * Снаружи это выглядело как плохая связь: половина фотографий есть, половины
 * нет, перезаход не помогает. Ровно об этом и предупреждает комментарий в
 * `src/lib/images.ts`: «забытый экран молча покажет пустые прямоугольники».
 * Модераторка и была забытым экраном — витрина ходит через `property-service`,
 * где обёртка стоит, а модераторка читает Firestore своей выборкой.
 */
export async function getAllProperties(): Promise<Property[]> {
  const snapshot = await getDocs(collection(db, 'properties'))
  return snapshot.docs
    .map(d => withImageUrls({id: d.id, ...d.data()} as Property))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

/**
 * Снять объявление с витрины или вернуть обратно.
 *
 * Модератору правила разрешают менять статус напрямую — право живёт в заявке
 * токена. Владельцу такое запрещено: `status` стоит в списке полей, которые
 * ему трогать нельзя.
 */
export async function setPropertyActive(propertyId: string, active: boolean): Promise<void> {
  await updateDoc(doc(db, 'properties', propertyId), {
    status: active ? 'active' : 'inactive',
    updatedAt: new Date().toISOString()
  })
}

/**
 * Удаление объявления модератором — вместе с фотографиями и бронями.
 *
 * ⚠️ Раньше удалялся ОДИН документ. Фотографии оставались в хранилище навсегда:
 * после удаления документа их адреса брать неоткуда, а лежат они в папке по
 * ЗАГРУЗИВШЕМУ, а не по объявлению — то есть «папку объявления» не удалить, её
 * не существует. Брони тоже оставались и начинали ссылаться в пустоту. На сайте
 * `deleteProperty` делает всё это с самого начала, здесь не делал никто.
 *
 * Порядок тот же, что на сайте: сперва снимки, потом брони, документ последним.
 * Иначе первая же ошибка оставила бы объявление без фотографий, но на витрине.
 */
export async function deleteProperty(propertyId: string): Promise<void> {
  try {
    const snapshot = await getDoc(doc(db, 'properties', propertyId))
    const images = (snapshot.data() as Property | undefined)?.images ?? []

    // ⚠️ Отказы СЧИТАЮТСЯ и уходят в журнал. Пустой `catch` скрывал сразу две
    // ошибки, и обе нашлись только ручной сверкой хранилища.
    const failed: string[] = []

    for (const url of images) {
      // Адрес в базе бывает ЧЕТЫРЁХ видов: относительный путь сайта
      // `/api/images/...`, ПОЛНЫЙ адрес прокси `https://birklik.az/api/images/...`
      // (его строит приложение и сохраняет при правке объявления), полная ссылка
      // Storage с токеном и старый `gs://`. Разбирает их общая с сайтом
      // `storagePathFromImageSource`; полный адрес прокси она понимает с
      // 2026-09-26 — до этого снимки правленных объявлений оставались навсегда.
      const path = storagePathFromImageSource(url)
      if (!path) {
        failed.push(`${url} — адрес не разобрался`)
        continue
      }

      try {
        await deleteObject(ref(storage, path))
      } catch (error) {
        // Правила Storage пускают к удалению владельца файла ИЛИ модератора
        // (метка `moderator` в токене, добавлено 2026-09-26). Падать нельзя:
        // объявление убрать надо в любом случае.
        failed.push(`${url} — ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (failed.length > 0) {
      console.warn(`[deleteProperty] не убрано ${failed.length} из ${images.length}:`, failed)
    }
  } catch {
    // Не прочитали документ — значит и снимков не знаем. Удаление самого
    // объявления это отменять не должно.
  }

  try {
    const bookings = await getDocs(
      query(collection(db, 'bookings'), where('propertyId', '==', propertyId))
    )
    // Через `deleteBookingAsModerator`, а не напрямую: он заодно уносит запросы
    // на отмену, которые иначе копятся — на сайте их так накопилось 52.
    for (const booking of bookings.docs) await deleteBookingAsModerator(booking.id)
  } catch {
    // Та же причина: уборка не отменяет главного действия.
  }

  await deleteDoc(doc(db, 'properties', propertyId))
}

/**
 * Решение по объявлению.
 *
 * Отклонённое переводится в `inactive`, а не удаляется: у владельца остаётся
 * возможность поправить и подать снова, а у модератора — понять, что уже
 * смотрели. Так же поступает сайт.
 */
export async function decideProperty(
  propertyId: string,
  approve: boolean,
  reason?: string
): Promise<void> {
  await updateDoc(
    doc(db, 'properties', propertyId),
    approve
      ? {status: 'active', updatedAt: new Date().toISOString()}
      : {
          status: 'inactive',
          rejectionReason: reason || '',
          updatedAt: new Date().toISOString()
        }
  )
}

/**
 * Все брони — для разбора.
 *
 * Сортировка в памяти: `orderBy('createdAt')` молча выбрасывает записи без
 * этого поля, а в боевой базе такие есть.
 */
export async function getAllBookings(): Promise<Booking[]> {
  const snapshot = await getDocs(collection(db, 'bookings'))
  return snapshot.docs
    .map(d => ({id: d.id, ...d.data()}) as Booking)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

/**
 * Удаление брони модератором.
 *
 * ⚠️ Раньше отсюда же подчищались связанные запросы отмены из коллекции
 * `cancellationRequests`. Коллекция упразднена — состояние отмены и прежде жило
 * в самой брони, а читателей у неё не было ни на одной площадке; на сайте так
 * осело 52 висящих документа. Пункт 23 аудита 2026-12-24.
 *
 * ⚠️ Правила оставляют чтение и удаление открытыми НАРОЧНО — ради сборок
 * 1.0.15–1.0.17, которые сюда ещё ходят. Но этой сборке ходить уже некуда.
 */
export async function deleteBookingAsModerator(bookingId: string): Promise<void> {
  await deleteDoc(doc(db, 'bookings', bookingId))
}

export interface CommentWithProperty extends Comment {
  propertyId: string
  propertyTitle: string
}

/**
 * Все комментарии площадки.
 *
 * Комментарии лежат массивом внутри объявления, отдельной коллекции нет —
 * поэтому собираются обходом объявлений. При семидесяти записях это один
 * запрос; появятся тысячи — переносить в отдельную коллекцию, а не наращивать
 * этот обход.
 */
export function commentsFrom(properties: Property[]): CommentWithProperty[] {
  const result: CommentWithProperty[] = []
  for (const property of properties) {
    // ⚠️ Только объявления НА ВИТРИНЕ — как на сайте. Здесь отзывы собирались со
    // ВСЕХ подряд, включая снятые, отклонённые и черновики: модератор на
    // телефоне и на сайте видел разный набор, и расхождение было молчаливым.
    // Решение владельца 29.12.2026 — свести к сайту. Довод сайта: отзывы
    // разбирают там, где их видят люди, иначе очередь тонет в записях с
    // невидимых объявлений.
    if (property.status !== 'active') continue

    for (const comment of property.comments ?? []) {
      result.push({
        ...comment,
        propertyId: property.id,
        // ⚠️ Язык сюда не передаётся: это служба, а не экран. Но цепочка
        // отступления берётся общая (`az → en → ru`), а не пишется руками — так
        // она не разойдётся с остальными одиннадцатью местами. Пункт 34 аудита
        // 2026-12-24.
        propertyTitle: pickLocalized(property.title, 'az') || property.id
      })
    }
  }

  return result.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

/**
 * Удаление комментария.
 *
 * Массив перезаписывается целиком без нужного элемента: `arrayRemove` требует
 * точного совпадения объекта, а комментарии содержат вложенные ответы —
 * собрать точную копию для сравнения ненадёжно.
 */
export async function deleteComment(propertyId: string, commentId: string): Promise<void> {
  const reference = doc(db, 'properties', propertyId)
  const snapshot = await getDoc(reference)
  if (!snapshot.exists()) return

  const property = snapshot.data() as Property
  const comments = (property.comments ?? []).filter(comment => comment.id !== commentId)

  await updateDoc(reference, {comments, updatedAt: new Date().toISOString()})
}

/** Жалобы на комментарии. Читать их правила разрешают только модератору. */
export async function getReports(): Promise<CommentReport[]> {
  const snapshot = await getDocs(collection(db, 'commentReports'))
  return snapshot.docs
    .map(d => ({id: d.id, ...d.data()}) as CommentReport)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

export async function closeReport(reportId: string): Promise<void> {
  await updateDoc(doc(db, 'commentReports', reportId), {
    status: 'closed',
    resolvedAt: new Date().toISOString()
  })
}

/**
 * Человек в разделе «Люди» модераторки.
 *
 * Своим типом, а не общим `User` из пакета: тому не нужна дата регистрации, а
 * здесь она единственный способ отличить двух Расимов друг от друга.
 */
export interface ModeratedUser {
  id: string
  name: string
  email: string
  phone: string
  avatar?: string
  createdAt: string
  blocked?: boolean
  blockedReason?: string
  blockedAt?: string
}

/**
 * Все люди, свежие сверху.
 *
 * ⚠️ Порядок считается в памяти, а не запросом. `orderBy('createdAt')` молча
 * ВЫБРАСЫВАЕТ документы, у которых поля нет вовсе, — на сайте так один профиль
 * из ста тридцати четырёх не показывался в списке совсем. Тот же капкан уже
 * обойдён в `getAllBookings`.
 */
export async function getAllUsers(): Promise<ModeratedUser[]> {
  const snapshot = await getDocs(collection(db, 'users'))
  return snapshot.docs
    .map(document => {
      const person = {id: document.id, ...document.data()} as ModeratedUser
      // ⚠️ Аватар — та же беда, что у снимков объявлений: записанный
      // относительным путём, он в приложении не показывается вовсе. Сайт
      // пропускает его через `toImageApiUrl` в своём `getAllUsers`, здесь
      // этого не делал никто.
      return {...person, avatar: toFullImageUrl(person.avatar)}
    })
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

/**
 * Выручка площадки по месяцам — для вкладки модераторки.
 *
 * Документы собирает триггер `recordRevenue` в функциях, по журналу платежей.
 * Отсюда коллекция ТОЛЬКО читается: правила Firestore запрещают запись в неё
 * всем, включая модератора, — месячный итог, который можно выставить рукой,
 * ничего не доказывает.
 *
 * Порядок в памяти: месяцев за всю жизнь площадки десятки, а имя документа
 * (`2026-11`) само сортируется как дата.
 */
export async function getRevenueMonths(): Promise<MonthlyRevenue[]> {
  const snapshot = await getDocs(collection(db, 'revenue'))
  return snapshot.docs
    .map(document => ({month: document.id, ...document.data()}) as MonthlyRevenue)
    .sort((a, b) => b.month.localeCompare(a.month))
}

const BLOCK_CALLABLE = 'https://europe-west1-birklik-65289.cloudfunctions.net/setUserBlocked'

/**
 * Блокировка и разблокировка человека.
 *
 * ⚠️ Единственное действие модераторки, которое НЕ делается записью в Firestore.
 * Блокировка ставит заявку `blocked` в токен, отзывает выданные токены и
 * снимает объявления с витрины — это умеет только Admin SDK. Правила и вовсе
 * запрещают клиенту писать поля `blocked*` кому угодно, включая себя.
 *
 * Та же функция зовётся с сайта: логика живёт на сервере в одном экземпляре,
 * и разъехаться двум клиентам не на чем.
 *
 * Обращение прямым POST, как в `account-service.ts` и `billing-service.ts`:
 * вызываемая функция — обычный запрос с токеном входа в заголовке, и ещё один
 * нативный модуль ради неё не нужен.
 */
export async function setUserBlocked(
  userId: string,
  blocked: boolean,
  reason: string
): Promise<{listings: number}> {
  const user = auth.currentUser
  if (!user) throw new Error('not-authenticated')

  const token = await user.getIdToken()

  const response = await fetch(BLOCK_CALLABLE, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
    body: JSON.stringify({data: {userId, blocked, reason}})
  })

  const body = (await response.json().catch(() => null)) as
    | {result?: {listings?: number}; error?: {status?: string}}
    | null

  if (!response.ok || !body?.result) {
    throw new Error(body?.error?.status ?? `block-failed-${response.status}`)
  }

  return {listings: body.result.listings ?? 0}
}

/**
 * Кто подтвердил почту: uid → признак, плюс отметка об отказе.
 *
 * ⚠️ Признака НЕТ в Firestore, и это решение, а не недосмотр: его знает сама
 * Firebase Auth, у всех учётных записей до единой. Список учёток отдаёт только
 * Identity Toolkit под сервис-аккаунтом — из приложения туда ходить нечем,
 * поэтому обращаемся к серверу сайта. Тот же приём, что у комментариев и
 * оценок (`interactions-service.ts`): клиенту недоступное делает сервер. Разбор
 * решения — в шапке обработчика `/api/moderation/email-verified` на сайте.
 *
 * ⚠️ Отказ возвращается ОТМЕТКОЙ, а не пустой картой. Пометку экран ставит
 * только неподтверждённым, то есть её отсутствие читается как «подтверждён», и
 * молчаливый отказ показал бы подтверждёнными всех разом — враньё в самую
 * удобную сторону. Тот же приём, что у `getRevenueMonths` на сайте.
 */
export interface EmailVerifiedLookup {
  map: Record<string, boolean>
  failed: boolean
}

const VERIFIED_LOOKUP = 'https://birklik.az/api/moderation/email-verified'

export async function getEmailVerifiedMap(): Promise<EmailVerifiedLookup> {
  const current = auth.currentUser
  if (!current) return {map: {}, failed: true}

  try {
    // Токен без принудительного обновления: SDK держит его свежим сам, а
    // `getIdToken(true)` — лишний обход к Firebase на каждое открытие раздела.
    const token = await current.getIdToken()

    const response = await fetch(VERIFIED_LOOKUP, {
      headers: {Authorization: `Bearer ${token}`}
    })
    if (!response.ok) return {map: {}, failed: true}

    const body = (await response.json()) as {
      success?: boolean
      verified?: Record<string, boolean>
    }
    if (!body.success || !body.verified) return {map: {}, failed: true}

    return {map: body.verified, failed: false}
  } catch {
    return {map: {}, failed: true}
  }
}
