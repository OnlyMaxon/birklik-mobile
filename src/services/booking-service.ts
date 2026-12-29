import {
  addDoc,
  collection,
  doc,
  getDocs,
  query,
  updateDoc,
  where
} from '@react-native-firebase/firestore'

import type {Booking, Property} from '@birklik/core/types'

import {auth, db} from '@/lib/firebase'

/** Тот же адрес, что у отзывов и оценок (`interactions-service.ts`). */
const API_ORIGIN = 'https://birklik.az'

/**
 * Бронирование.
 *
 * ⚠️⚠️ **Создание брони переехало на СЕРВЕР 27.12.2026.** Здесь остались только
 * чтение своих броней и ответы на них.
 *
 * Прежде бронь писалась прямо в Firestore с телефона, и в шапке этого файла
 * честно стояло: «сначала запрос, потом запись, и между ними есть щель».
 * Аудит 2026-12-24 показал, что щель была не единственной бедой:
 *
 * - `nights` и `totalPrice` считались ЗДЕСЬ и уезжали в базу готовыми. Правила
 *   Firestore сверяют только наличие ключей — арифметики с датами и чтения цены
 *   объявления они не умеют. Заявка могла объявить себя однодневной за один
 *   манат и закрыть календарь на семьдесят три года (пункты 10 и 11);
 * - верхней границы срока не было вовсе, а ожидающая заявка ЗАНИМАЕТ даты;
 * - чтобы показать занятые даты, приходилось читать ЧУЖИЕ брони целиком —
 *   из-за этого `bookings` и открыты на чтение любому вошедшему, вместе с
 *   именем, почтой и телефоном каждого гостя (пункт 12).
 *
 * Теперь бронь создаёт `/api/property/book` — та же реализация, что у сайта
 * (`lib/booking.ts` в веб-репозитории), с пересчётом цены, пределом срока,
 * проверкой статуса объявления и пересечением дат ВНУТРИ транзакции. Тем же
 * приёмом, что отзывы и оценки, и по той же причине.
 *
 * ⚠️ Занятые даты тоже спрашиваются у сервера (`occupiedDates`), а не читаются
 * из Firestore. Пока правила разрешают чтение всей коллекции — это ещё и
 * подготовка: сузить их можно будет только когда эта сборка выйдет в магазины,
 * иначе у людей на прежней сборке календарь опустеет.
 */

// BookingConflictError удалён 27.12.2026 вместе с переездом брони на сервер:
// отказ по пересечению дат приходит теперь кодом в теле ответа, а не
// исключением. Отдельный класс ошибки стал не нужен — и вводил бы в
// заблуждение, что пересечение проверяется здесь.

const COLLECTION = 'bookings'


/**
 * Бронь, которой в списке больше не место: отклонённая, отменённая или уже
 * прошедшая.
 *
 * ⚠️ Отбор повторяет сайт (`bookings-tab.tsx`) дословно. Без него приложение
 * показывало ВСЁ подряд: отменённая гостем бронь и отклонённая владельцем
 * заявка висели в списках навсегда, хотя на сайте исчезали. Сами документы
 * никуда не деваются — отмена меняет статус, а не удаляет запись, — поэтому
 * скрывать их приходится на чтении.
 */
function isArchived(booking: Booking): boolean {
  if (booking.status === 'rejected' || booking.status === 'cancelled') return true

  // Дата выезда — строка 'YYYY-MM-DD'. Сравниваем по началу суток, как сайт:
  // бронь, которая кончается сегодня, ещё не прошедшая.
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const checkOut = new Date(booking.checkOutDate)
  checkOut.setHours(0, 0, 0, 0)
  return checkOut < today
}

/**
 * Брони человека — те, что он оформил сам.
 *
 * Сортировка в памяти, а не запросом: `orderBy('createdAt')` молча выбрасывает
 * записи без этого поля, а в боевой базе такие есть. На сайте на этом уже
 * горели — часть броней просто не показывалась.
 */
export async function getUserBookings(userId: string): Promise<Booking[]> {
  const snapshot = await getDocs(
    query(collection(db, COLLECTION), where('userId', '==', userId))
  )
  return snapshot.docs
    .map(d => ({id: d.id, ...d.data()}) as Booking)
    .filter(booking => !isArchived(booking))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

/**
 * Заявки на брони объявлений владельца — то, на что ему отвечать.
 *
 * Отбор по `ownerId`, а не по списку своих объявлений: так один запрос вместо
 * двух, и поле в брони проставляется при создании.
 */
export async function getOwnerBookings(ownerId: string): Promise<Booking[]> {
  const snapshot = await getDocs(
    query(collection(db, COLLECTION), where('ownerId', '==', ownerId))
  )
  return snapshot.docs
    .map(d => ({id: d.id, ...d.data()}) as Booking)
    .filter(booking => !isArchived(booking))
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

/**
 * Занятый промежуток — ровно то, что нужно календарю.
 *
 * ⚠️ Четыре поля и ни одного личного. Прежде сюда приезжали брони ЦЕЛИКОМ, с
 * именем, почтой и телефоном гостя: приложение читало чужие брони напрямую,
 * потому что иначе занятость было не узнать. Теперь их отдаёт сервер.
 */
export interface OccupiedRange {
  status: Booking['status']
  checkInDate: string
  checkOutDate: string
  createdAt: string
}

/**
 * Занятые даты объявления — с сервера.
 *
 * ⚠️ Вход не требуется: человек должен видеть занятость ДО того, как заведёт
 * учётную запись. Личного в ответе нет.
 *
 * ⚠️ Отказ бросается, а не превращается в пустой список. Пустой означал бы
 * «свободно всё», и человек упёрся бы в отказ уже при отправке заявки, выбрав
 * занятые даты.
 */
export async function occupiedDates(propertyId: string): Promise<OccupiedRange[]> {
  const response = await fetch(
    `${API_ORIGIN}/api/property/book?propertyId=${encodeURIComponent(propertyId)}`
  )
  const data = (await response.json().catch(() => ({success: false}))) as {
    success: boolean
    occupied?: OccupiedRange[]
  }
  if (!data.success || !data.occupied) throw new Error('occupied-lookup-failed')
  return data.occupied
}

/** Даты хранятся как 'YYYY-MM-DD', поэтому сравниваются строками напрямую. */
export function overlaps(
  checkIn: string,
  checkOut: string,
  other: {checkInDate: string; checkOutDate: string}
): boolean {
  return checkIn < other.checkOutDate && checkOut > other.checkInDate
}

export interface NewBooking {
  property: Property
  checkInDate: string
  checkOutDate: string
}

/**
 * Создаёт заявку на бронь — через сервер сайта.
 *
 * ⚠️ Проверки живут ТАМ и только там: срок, прошедшие даты, статус объявления,
 * пересчёт цены и пересечение дат внутри транзакции. Повторять их здесь нельзя
 * — разъедутся; а полагаться на здешние было нельзя тем более: всё, что считает
 * телефон, он же и может подменить.
 *
 * @returns код отказа или `null` при успехе. Коды разбирает экран: `booking-conflict`,
 *   `too-many-nights`, `past-dates`, `not-on-display`, `too-many-pending`.
 */
export async function createBooking({
  property,
  checkInDate,
  checkOutDate
}: NewBooking): Promise<string | null> {
  const user = auth.currentUser
  if (!user) throw new Error('not-authenticated')

  const token = await user.getIdToken()
  const response = await fetch(`${API_ORIGIN}/api/property/book`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({propertyId: property.id, checkInDate, checkOutDate})
  })

  // Тело читаем и на отказ: в нём причина, по которой экран объяснит человеку,
  // что не так. Общее «не удалось» отправило бы его в поддержку.
  const data = (await response.json().catch(() => ({success: false, error: 'unknown'}))) as {
    success: boolean
    error?: string
  }
  return data.success ? null : data.error || 'unknown'
}

/**
 * Ответ владельца на заявку.
 *
 * Правила разрешают это только владельцу объявления и только для брони в
 * статусе `pending` — проверять роль здесь не нужно, откажет Firestore.
 * Отдельного поля даты ответа для отказа и согласия два, как на сайте.
 */
export async function respondToBooking(
  bookingId: string,
  approve: boolean,
  reason?: string
): Promise<void> {
  const now = new Date().toISOString()
  await updateDoc(
    doc(db, COLLECTION, bookingId),
    approve
      ? {status: 'approved', approvedAt: now}
      : {status: 'rejected', rejectedAt: now, rejectionReason: reason || 'No reason provided'}
  )
}

/**
 * Отмена гостем.
 *
 * Ожидающую заявку гость снимает сам. Подтверждённую — только просит отменить:
 * правила разрешают ему перевести `approved` в `cancellation_requested` и не
 * дают отменить напрямую, потому что владелец уже держит под неё даты.
 */
export async function cancelBooking(booking: Booking): Promise<void> {
  await updateDoc(doc(db, COLLECTION, booking.id), {
    status: booking.status === 'approved' ? 'cancellation_requested' : 'cancelled'
  })
}
