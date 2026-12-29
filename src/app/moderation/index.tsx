import {useCallback, useEffect, useMemo, useState} from 'react'
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import {Link, Stack, router, useLocalSearchParams} from 'expo-router'
import {Image} from 'expo-image'

import type {
  Booking,
  CommentReport,
  MonthlyRevenue,
  Property,
  Translations
} from '@birklik/core/types'

import {useAuth} from '@/auth/auth-provider'
import {useLanguage} from '@/i18n/language-provider'
import {
  closeReport,
  decideProperty,
  deleteBookingAsModerator,
  deleteComment,
  deleteProperty,
  getAllBookings,
  commentsFrom,
  getAllProperties,
  getAllUsers,
  getEmailVerifiedMap,
  pendingFrom,
  getReports,
  getRevenueMonths,
  setPropertyActive,
  setUserBlocked,
  type CommentWithProperty,
  type ModeratedUser
} from '@/services/moderation-service'
import {colors, fontSize, radius, shadow, spacing} from '@/theme/theme'

import {RevenueView} from './revenue-view'
import {pickLocalized} from '@birklik/core/utils/localized'

type Tab = 'pending' | 'listings' | 'bookings' | 'comments' | 'reports' | 'people' | 'revenue'

type StatusFilter = 'all' | 'active' | 'pending' | 'inactive' | 'draft'

const STATUS_FILTERS: StatusFilter[] = ['all', 'active', 'pending', 'inactive', 'draft']

/** Разделы, на которые можно привести ссылкой: `/moderation?tab=bookings`. */
const TABS: Tab[] = ['pending', 'listings', 'bookings', 'comments', 'reports', 'people', 'revenue']

function tabFromParam(value: unknown): Tab | undefined {
  return typeof value === 'string' && (TABS as string[]).includes(value) ? (value as Tab) : undefined
}

/** Подписи состояний — те же, что на сайте, из общего пакета. */
function statusLabel(t: Translations, value: StatusFilter): string {
  if (value === 'all') return t.moderation.filterAll
  if (value === 'active') return t.moderation.filterActive
  if (value === 'pending') return t.moderation.filterPending
  if (value === 'inactive') return t.moderation.filterHidden
  return t.moderation.filterDrafts
}

/**
 * Модераторка.
 *
 * Работает прямо из приложения, без сервера: правила дают модератору полный
 * доступ на запись, потому что право живёт в заявке токена и подделать его с
 * телефона нельзя.
 *
 * Разделы те же, что на сайте, включая «Люди».
 *
 * ⚠️ Раньше «Люди» здесь намеренно НЕ было: список учётных записей на телефоне
 * считался бесполезным, а действий над ними не было вовсе. Второе перестало
 * быть правдой с появлением блокировки (правило Apple 1.2 требует её от
 * приложений с чужим контентом).
 *
 * ⚠️ Первое держалось дольше: до 2026-12-02 без поиска здесь показывались
 * ТОЛЬКО заблокированные. Владелец прочитал это как поломку раздела — и был
 * прав, список людей обязан быть списком. Теперь полный список,
 * «только заблокированные» — фильтр, который он выбирает сам.
 *
 * ⚠️ Поэтому же «Люди» рисуются `FlatList`, а не общим `ScrollView`: учётных
 * записей под триста и число растёт, а `ScrollView` держит в памяти ВСЕ строки
 * сразу, то есть и триста сетевых снимков. Два прокручиваемых списка один в другом
 * ставить нельзя — виртуализация в них отключается, — поэтому раздел и
 * возвращается отдельной ветвью.
 */
export default function ModerationScreen() {
  // ⚠️ `language` понадобился потому, что заголовок объявления здесь выбирался
  // БЕЗ УЧЁТА ЯЗЫКА вовсе: `title?.az || title?.en || id`. Модератор видел
  // азербайджанский даже с русским языком приложения. Пункт 34 аудита
  // 2026-12-24.
  const {t, language} = useLanguage()
  const {isModerator, loading: authLoading} = useAuth()

  // Раздел можно задать ссылкой — этим пользуется уведомление модератора о
  // новой брони: без параметра оно привело бы его на «Ожидают проверки», и
  // саму бронь пришлось бы искать руками.
  const params = useLocalSearchParams<{tab?: string}>()
  const [tab, setTab] = useState<Tab>(tabFromParam(params.tab) ?? 'pending')
  const [pending, setPending] = useState<Property[]>([])
  const [allListings, setAllListings] = useState<Property[]>([])
  const [bookings, setBookings] = useState<Booking[]>([])
  const [comments, setComments] = useState<CommentWithProperty[]>([])
  const [reports, setReports] = useState<CommentReport[]>([])
  const [users, setUsers] = useState<ModeratedUser[]>([])
  const [revenue, setRevenue] = useState<MonthlyRevenue[]>([])
  /**
   * Кто подтвердил почту. В Firestore этого признака нет — его знает сама
   * Firebase Auth, и отдаёт её сервер сайта. Разбор в шапке
   * `getEmailVerifiedMap`.
   *
   * ⚠️ Отказ держим отдельным состоянием: пометка стоит только у
   * неподтверждённых, то есть её отсутствие читается как «подтверждён», и
   * молчаливый отказ показал бы подтверждёнными всех разом.
   */
  const [emailVerified, setEmailVerified] = useState<Record<string, boolean>>({})
  const [emailCheckFailed, setEmailCheckFailed] = useState(false)
  /**
   * Разделы, выборка которых ОТКАЗАЛА.
   *
   * ⚠️ Заведено 2026-11-12. До этого отказ любой из выборок глотался
   * `Promise.allSettled` без следа, и раздел выглядел просто пустым: «нет
   * права читать» и «ничего нет» рисовались одинаково. Владелец на этом
   * споткнулся на «Людях» и решил, что раздел сломан.
   */
  const [failed, setFailed] = useState<Set<Tab>>(new Set())
  // Человек, открытый в окне. Отдельно от `blockTarget`: сначала смотрим
  // данные, и только потом подтверждаем блокировку — два разных вопроса.
  const [openUser, setOpenUser] = useState<ModeratedUser | null>(null)
  const [blockTarget, setBlockTarget] = useState<ModeratedUser | null>(null)
  const [blockReason, setBlockReason] = useState('')
  const [blocking, setBlocking] = useState(false)
  const [userQuery, setUserQuery] = useState('')
  // Все или только заблокированные. Выбор владельца 2026-12-02: раздел обязан
  // показывать всех, но возвращаться к заблокированным нужно часто.
  const [peopleFilter, setPeopleFilter] = useState<'all' | 'blocked'>('all')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  // Набор состояний тот же, что на сайте. `draft` включён намеренно: это
  // неоплаченные платные объявления, и модератору надо видеть, что они висят.
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'active' | 'pending' | 'inactive' | 'draft'
  >('all')
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest')

  const load = useCallback(async () => {
    // allSettled: отказ одной выборки не должен оставлять экран пустым целиком.
    // ⚠️ `properties` читается РОВНО ОДИН РАЗ. Раньше к той же коллекции шло три
    // запроса: ожидающие, все подряд и ещё раз ради массивов отзывов — и так на
    // каждое открытие модераторки и каждое «потянуть для обновления». Ожидающие
    // и отзывы выводятся из полного списка ниже. Пункт 26 аудита 2026-12-24.
    const [l, b, r, u, v, e] = await Promise.allSettled([
      getAllProperties(),
      getAllBookings(),
      getReports(),
      getAllUsers(),
      getRevenueMonths(),
      getEmailVerifiedMap()
    ])
    if (l.status === 'fulfilled') {
      setAllListings(l.value)
      // Ожидающие и отзывы — из того же списка, без своих запросов.
      setPending(pendingFrom(l.value))
      setComments(commentsFrom(l.value))
    }
    if (b.status === 'fulfilled') setBookings(b.value)
    if (r.status === 'fulfilled') setReports(r.value)
    if (u.status === 'fulfilled') setUsers(u.value)
    if (v.status === 'fulfilled') setRevenue(v.value)
    // ⚠️ Отказ самого обещания здесь не ждём: `getEmailVerifiedMap` не бросает
    // никогда и сам возвращает `failed`. Но если он всё же упадёт, считаем
    // проверку несостоявшейся — врать «все подтверждены» нельзя.
    setEmailVerified(e.status === 'fulfilled' ? e.value.map : {})
    setEmailCheckFailed(e.status === 'fulfilled' ? e.value.failed : true)

    // ⚠️ Отказы ЗАПОМИНАЕМ и показываем. Проглоченный отказ рисуется как
    // пустой раздел, и отличить «читать не дали» от «ничего нет» нельзя
    // ничем — ни на экране, ни в журнале, потому что причина выброшена.
    const broken = new Set<Tab>()
    const mark = (tab: Tab, result: PromiseSettledResult<unknown>) => {
      if (result.status === 'rejected') {
        broken.add(tab)
        console.warn(`[Модераторка] раздел «${tab}» не загрузился:`, result.reason)
      }
    }
    // ⚠️ Три раздела теперь живут одним чтением, поэтому и отказ у них ОДИН:
    // не загрузились объявления — пусты и «Ожидают», и «Отзывы». Отмечаем все
    // три, иначе пустой раздел выглядел бы как «ничего нет».
    mark('pending', l)
    mark('listings', l)
    mark('comments', l)
    mark('bookings', b)
    mark('reports', r)
    mark('people', u)
    mark('revenue', v)
    setFailed(broken)
  }, [])

  useEffect(() => {
    // Ждём, пока провайдер выяснит заявку из токена: до этого `isModerator`
    // ложен у всех, и настоящего модератора выбросило бы с экрана.
    if (authLoading) return
    if (!isModerator) {
      router.replace('/')
      return
    }
    load().finally(() => setLoading(false))
  }, [authLoading, isModerator, load])

  const onRefresh = useCallback(async () => {
    setRefreshing(true)
    await load()
    setRefreshing(false)
  }, [load])

  /**
   * Отбор в списке всех объявлений — как на сайте: поиск, состояние, порядок.
   *
   * Ищем шире, чем там: сайт смотрит название и владельца, здесь добавлены
   * город, район, телефон и КОД объявления. Модератор чаще всего приходит
   * именно с кодом — из жалобы или письма.
   */
  const foundListings = useMemo(() => {
    const query = search.trim().toLowerCase()

    return allListings
      .filter(property => {
        const matchStatus = statusFilter === 'all' || property.status === statusFilter
        if (!matchStatus) return false
        if (!query) return true

        return [
          property.title?.az,
          property.title?.en,
          property.title?.ru,
          property.city,
          property.district,
          property.id,
          property.owner?.name,
          property.owner?.phone
        ]
          .filter(Boolean)
          .some(value => String(value).toLowerCase().includes(query))
      })
      .sort((a, b) => {
        const first = a.createdAt ? new Date(a.createdAt).getTime() : 0
        const second = b.createdAt ? new Date(b.createdAt).getTime() : 0
        return sortOrder === 'newest' ? second - first : first - second
      })
  }, [allListings, search, statusFilter, sortOrder])

  /**
   * Объявление по его номеру — для карточек броней.
   *
   * Берётся из уже загруженного `allListings`, а не отдельным запросом: раздел
   * объявлений грузится всегда, вместе с остальными, и лишний обход к базе
   * ради названия был бы платой ни за что.
   */
  const listingById = useMemo(
    () => new Map(allListings.map(property => [property.id, property])),
    [allListings]
  )

  /** Сколько человек заблокировано — число на вкладке и на фильтре. */
  const blockedCount = useMemo(() => users.filter(person => person.blocked).length, [users])

  /**
   * Кого показать в разделе «Люди».
   *
   * Порядок — СВЕЖИЕ СВЕРХУ, по дате регистрации. Решение владельца
   * 2026-12-22: по алфавиту список открывался на людях, заведённых когда
   * угодно, а нужен всегда один и тот же ответ — кто пришёл последним. Выбора
   * порядка на экране нарочно нет: второй такой переключатель (он уже есть у
   * объявлений) занял бы место ради вопроса, который задают раз в год.
   *
   * ⚠️ Безымянные при этом НЕ уходят в конец, как раньше: по дате им место
   * среди ровесников. Имя у свежей записи может не успеть записаться —
   * регистрация заводит учётку и профиль двумя шагами, — и вытеснять такого
   * человека вниз значило бы прятать ровно то, за чем сюда заходят.
   *
   * ⚠️ Записи без `createdAt` уходят в конец: в боевой базе такие есть, и
   * пустая строка в сравнении дат читается как «раньше всех». Сама выборка
   * `getAllUsers` сортирует так же — здесь порядок повторён явно, чтобы
   * фильтр и поиск его не разворачивали молча.
   *
   * ⚠️ Поиск идёт ВНУТРИ выбранного фильтра: при «Заблокированных» он ищет
   * среди заблокированных, а не отменяет фильтр молча.
   */
  const foundUsers = useMemo(() => {
    const query = userQuery.trim().toLowerCase()
    const base = peopleFilter === 'blocked' ? users.filter(person => person.blocked) : users

    const matched = query
      ? base.filter(person =>
          [person.name, person.email, person.phone]
            .filter(Boolean)
            .some(value => String(value).toLowerCase().includes(query))
        )
      : base

    return [...matched].sort((a, b) => {
      const left = a.createdAt || ''
      const right = b.createdAt || ''
      if (!left && !right) return 0
      if (!left) return 1
      if (!right) return -1
      return right.localeCompare(left)
    })
  }, [users, userQuery, peopleFilter])

  /**
   * Что написать вместо пустого раздела.
   *
   * Отказ выборки обязан выглядеть иначе, чем «ничего нет»: первое чинят, со
   * вторым живут. Раньше оба случая рисовались одной подписью `noResults`.
   */
  const emptyText = (section: Tab, nothing: string): string =>
    failed.has(section) ? t.moderation.loadFailed : nothing

  /** Подтверждённая блокировка или разблокировка. */
  const applyBlock = async () => {
    if (!blockTarget) return
    const blockingNow = blockTarget.blocked !== true

    setBlocking(true)
    try {
      await setUserBlocked(blockTarget.id, blockingNow, blockingNow ? blockReason.trim() : '')
      setBlockTarget(null)
      setBlockReason('')
      // Окно профиля закрываем: данные в нём уже устарели.
      setOpenUser(null)
      await load()
    } catch {
      Alert.alert(t.moderation.blockFailed)
    } finally {
      setBlocking(false)
    }
  }

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key)
    try {
      await action()
      await load()
    } catch {
      Alert.alert(t.messages.error)
    } finally {
      setBusy(null)
    }
  }

  if (authLoading || loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    )
  }

  const tabs: Array<{key: Tab; label: string; count: number}> = [
    {key: 'pending', label: t.dashboard.pending, count: pending.length},
    {key: 'listings', label: t.moderation.allListings, count: allListings.length},
    {key: 'bookings', label: t.dashboard.bookings, count: bookings.length},
    {key: 'comments', label: t.property.comments, count: comments.length},
    {key: 'reports', label: t.moderation.viewReports, count: reports.filter(r => r.status !== 'closed').length},
    // В счётчике — заблокированные, а не все: число «140» рядом с подписью
    // ничего модератору не говорит, а «2» говорит сразу.
    {key: 'people', label: t.moderation.peopleTab, count: blockedCount},
    // У выручки счётчика НЕТ намеренно: число рядом с подписью читалось бы как
    // сумма, а это было бы количество месяцев.
    {key: 'revenue', label: t.moderation.revenueTab, count: 0}
  ]

  // Полоса разделов и потягивание-обновление нужны ОБЕИМ ветвям ниже: «Люди»
  // рисуются `FlatList`, всё остальное — общим `ScrollView`.
  const tabsRow = (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
      {tabs.map(item => (
        <Pressable
          key={item.key}
          onPress={() => setTab(item.key)}
          style={[styles.tab, tab === item.key && styles.tabActive]}
        >
          <Text style={[styles.tabText, tab === item.key && styles.tabTextActive]}>
            {item.label}
            {item.count > 0 ? ` · ${item.count}` : ''}
          </Text>
        </Pressable>
      ))}
    </ScrollView>
  )

  const refresh = (
    <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.primary} />
  )

  /** Фильтр и поиск над списком людей. */
  const peopleControls = (
    <>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.filters}
      >
        {(['all', 'blocked'] as const).map(value => {
          const active = peopleFilter === value
          const count = value === 'blocked' ? blockedCount : users.length

          return (
            <Pressable
              key={value}
              onPress={() => setPeopleFilter(value)}
              style={[styles.filter, active && styles.filterActive]}
            >
              <Text style={[styles.filterText, active && styles.filterTextActive]}>
                {value === 'blocked' ? t.moderation.filterBlocked : t.moderation.filterAll}
                {count > 0 ? ` · ${count}` : ''}
              </Text>
            </Pressable>
          )
        })}
      </ScrollView>

      {/* ⚠️ Своя подпись, а не `t.search.placeholder`. Та — от поиска ЖИЛЬЯ:
          «Введите местность, район или адрес». Над списком людей она читалась
          как поломка раздела, и владелец так её и прочитал 2026-11-12. */}
      <TextInput
        style={styles.search}
        placeholder={t.moderation.searchPeople}
        placeholderTextColor={colors.gray400}
        value={userQuery}
        onChangeText={setUserQuery}
        autoCorrect={false}
        autoCapitalize="none"
      />
    </>
  )

  /**
   * Что написать, когда людей не видно.
   *
   * Три случая и три разных ответа: отказ выборки чинят, «никто не найден»
   * уточняют запросом, «никто не заблокирован» — хорошая новость. Раньше все
   * три рисовались одной подписью, и раздел выглядел сломанным.
   */
  const peopleEmpty = failed.has('people')
    ? t.moderation.loadFailed
    : userQuery.trim()
      ? t.messages.noResults
      : peopleFilter === 'blocked'
        ? t.moderation.peopleNoneBlocked
        : t.messages.noResults

  /** Один человек в списке. */
  const personRow = (person: ModeratedUser) => (
    <Pressable style={styles.person} onPress={() => setOpenUser(person)}>
      <View style={styles.personAvatar}>
        {person.avatar ? (
          <Image source={{uri: person.avatar}} style={styles.personAvatarImage} />
        ) : (
          <Text style={styles.personInitial}>
            {(person.name?.charAt(0) || '?').toUpperCase()}
          </Text>
        )}
      </View>

      <View style={styles.personText}>
        <View style={styles.personNameRow}>
          {/* ⚠️ `personName` даёт имени сжиматься. Без него длинное имя не
              уступает места, и пометка «Заблокирован» справа выдавливается до
              круглого красного огрызка — ни прочитать, ни понять. */}
          <Text style={[styles.cardTitle, styles.personName]} numberOfLines={1}>
            {person.name || '—'}
          </Text>
          {person.blocked ? (
            <Text style={styles.blockedBadge}>{t.moderation.blockedBadge}</Text>
          ) : null}
          {/* ⚠️ Пометка только у НЕподтверждённых, зелёной «подтверждён» нет:
              из 296 учёток подтверждены 199, и пометка на каждой второй
              строке перестала бы читаться как пометка.
              ⚠️ Отсутствие человека в карте — тоже «не подтверждён»: учётной
              записи у него нет вовсе (в базе остались профили от удалённых
              аккаунтов), а вовсе не «всё в порядке».
              ⚠️ При отказе проверки не рисуем НИЧЕГО, иначе показали бы
              неподтверждёнными всех разом. Об отказе говорит подпись над
              списком. */}
          {!emailCheckFailed && emailVerified[person.id] !== true ? (
            <Text style={styles.unverifiedBadge}>{t.moderation.emailUnverifiedBadge}</Text>
          ) : null}
        </View>
        <Text style={styles.small} numberOfLines={1}>
          {person.email || '—'}
        </Text>
      </View>
    </Pressable>
  )

  /**
   * Оба окна — и у списка людей, и у остальных разделов они одни и те же.
   *
   * ⚙️ Вынесены сюда, чтобы не держать две копии в двух ветвях `return`:
   * расхождение между ними типы не поймали бы вовсе.
   */
  const sheets = (
    <>
      {/* Окно человека — то же, что на сайте: кто это, как с ним связаться,
          когда зарегистрировался, и одна кнопка действия. */}
      <Modal
        visible={openUser !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setOpenUser(null)}
      >
        <Pressable style={styles.overlay} onPress={() => setOpenUser(null)}>
          <Pressable style={styles.sheet} onPress={() => {}}>
            {openUser ? (
              <>
                <View style={styles.sheetAvatar}>
                  {openUser.avatar ? (
                    <Image source={{uri: openUser.avatar}} style={styles.sheetAvatarImage} />
                  ) : (
                    <Text style={styles.sheetInitial}>
                      {(openUser.name?.charAt(0) || '?').toUpperCase()}
                    </Text>
                  )}
                </View>

                <Text style={styles.sheetName}>{openUser.name || '—'}</Text>
                <Text style={styles.meta}>{openUser.email || '—'}</Text>
                {openUser.phone ? <Text style={styles.meta}>{openUser.phone}</Text> : null}
                {openUser.createdAt ? (
                  <Text style={styles.small}>{openUser.createdAt.slice(0, 10)}</Text>
                ) : null}

                {openUser.blocked && openUser.blockedReason ? (
                  <View style={styles.reasonBox}>
                    <Text style={styles.reasonLabel}>{t.moderation.blockReason}</Text>
                    <Text style={styles.reasonText}>{openUser.blockedReason}</Text>
                  </View>
                ) : null}

                {/* Кнопка одна и меняется по состоянию: показывать рядом обе
                    значило бы предлагать бессмысленное в половине случаев. */}
                <Pressable
                  style={[styles.buttonWide, openUser.blocked ? styles.accept : styles.danger]}
                  onPress={() => {
                    setBlockReason('')
                    setBlockTarget(openUser)
                  }}
                >
                  <Text style={openUser.blocked ? styles.acceptText : styles.dangerText}>
                    {openUser.blocked ? t.moderation.unblockUser : t.moderation.blockUser}
                  </Text>
                </Pressable>
              </>
            ) : null}
          </Pressable>
        </Pressable>
      </Modal>

      {/* Подтверждение с обязательной причиной. Отдельным окном поверх
          предыдущего: человека надо выбрать, прочитать последствия и только
          потом нажать. */}
      <Modal
        visible={blockTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => !blocking && setBlockTarget(null)}
      >
        <Pressable style={styles.overlay} onPress={() => !blocking && setBlockTarget(null)}>
          <Pressable style={styles.sheet} onPress={() => {}}>
            {blockTarget ? (
              <>
                <Text style={styles.sheetName}>
                  {blockTarget.blocked ? t.moderation.unblockTitle : t.moderation.blockTitle}
                </Text>
                <Text style={styles.meta}>
                  {blockTarget.name || '—'} · {blockTarget.email || '—'}
                </Text>

                <Text style={styles.hint}>
                  {blockTarget.blocked ? t.moderation.unblockHint : t.moderation.blockReasonHint}
                </Text>

                {!blockTarget.blocked ? (
                  <TextInput
                    style={styles.reasonInput}
                    placeholder={t.moderation.blockReasonPlaceholder}
                    placeholderTextColor={colors.gray400}
                    value={blockReason}
                    onChangeText={setBlockReason}
                    multiline
                    maxLength={500}
                    editable={!blocking}
                  />
                ) : null}

                <View style={styles.actions}>
                  <Pressable
                    style={[styles.button, styles.reject]}
                    disabled={blocking}
                    onPress={() => setBlockTarget(null)}
                  >
                    <Text style={styles.rejectText}>{t.buttons.cancel}</Text>
                  </Pressable>

                  <Pressable
                    style={[
                      styles.button,
                      blockTarget.blocked ? styles.accept : styles.danger,
                      // Причина обязательна: её увидит человек. Сервер
                      // отказывает по той же причине — кнопка лишь не даёт
                      // дойти до отказа.
                      (blocking || (!blockTarget.blocked && !blockReason.trim())) && styles.buttonOff
                    ]}
                    disabled={blocking || (!blockTarget.blocked && !blockReason.trim())}
                    onPress={() => void applyBlock()}
                  >
                    {blocking ? (
                      <ActivityIndicator size="small" color={colors.white} />
                    ) : (
                      <Text style={blockTarget.blocked ? styles.acceptText : styles.dangerText}>
                        {blockTarget.blocked
                          ? t.moderation.confirmUnblock
                          : t.moderation.confirmBlock}
                      </Text>
                    )}
                  </Pressable>
                </View>
              </>
            ) : null}
          </Pressable>
        </Pressable>
      </Modal>
    </>
  )

  if (tab === 'people') {
    return (
      <>
        <Stack.Screen options={{title: t.dashboard.moderation}} />
        <FlatList
          style={styles.screen}
          contentContainerStyle={styles.content}
          refreshControl={refresh}
          data={foundUsers}
          keyExtractor={person => person.id}
          // Нажатие по человеку не должно уходить на закрытие клавиатуры.
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            <>
              {tabsRow}
              {peopleControls}
              {emailCheckFailed ? (
                <Text style={styles.checkFailed}>{t.moderation.emailCheckFailed}</Text>
              ) : null}
            </>
          }
          ListEmptyComponent={<Text style={styles.empty}>{peopleEmpty}</Text>}
          renderItem={({item}) => personRow(item)}
        />
        {sheets}
      </>
    )
  }

  return (
    <>
      <Stack.Screen options={{title: t.dashboard.moderation}} />
      <ScrollView
        style={styles.screen}
        contentContainerStyle={styles.content}
        refreshControl={refresh}
      >
        {tabsRow}

        {tab === 'pending' &&
          (pending.length === 0 ? (
            // Не `dashboard.noListings`: та подпись — «вы ещё не добавили
            // объявления», про свои. Модератор смотрит чужие, и пустота здесь
            // значит «проверять нечего».
            <Text style={styles.empty}>{emptyText('pending', t.messages.noResults)}</Text>
          ) : (
            pending.map(property => (
              <View key={property.id} style={styles.card}>
                <Link href={`/property/${property.id}`} asChild>
                  <Pressable>
                    <Text style={styles.cardTitle}>
                      {pickLocalized(property.title, language) || property.id}
                    </Text>
                  </Pressable>
                </Link>
                <Text style={styles.meta}>
                  {[property.city, property.type].filter(Boolean).join(' · ')} ·{' '}
                  {property.price?.daily} ₼
                </Text>

                <View style={styles.actions}>
                  <Pressable
                    style={[styles.button, styles.accept]}
                    disabled={busy === property.id}
                    onPress={() => void run(property.id, () => decideProperty(property.id, true))}
                  >
                    <Text style={styles.acceptText}>{t.buttons.approve}</Text>
                  </Pressable>
                  <Pressable
                    style={[styles.button, styles.reject]}
                    disabled={busy === property.id}
                    onPress={() => void run(property.id, () => decideProperty(property.id, false))}
                  >
                    <Text style={styles.rejectText}>{t.buttons.reject}</Text>
                  </Pressable>
                </View>
              </View>
            ))
          ))}

        {tab === 'listings' && (
          <>
            <TextInput
              value={search}
              onChangeText={setSearch}
              placeholder={t.moderation.searchListings}
              placeholderTextColor={colors.gray400}
              style={styles.search}
              autoCorrect={false}
            />

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filters}
            >
              {STATUS_FILTERS.map(value => {
                const active = statusFilter === value
                // Количество рядом с каждым состоянием, кроме «все»: там оно
                // повторяло бы число на самой вкладке.
                const count =
                  value === 'all' ? 0 : allListings.filter(item => item.status === value).length
                return (
                  <Pressable
                    key={value}
                    onPress={() => setStatusFilter(value)}
                    style={[styles.filter, active && styles.filterActive]}
                  >
                    <Text style={[styles.filterText, active && styles.filterTextActive]}>
                      {statusLabel(t, value)}
                      {count > 0 ? ` · ${count}` : ''}
                    </Text>
                  </Pressable>
                )
              })}

              <Pressable
                onPress={() => setSortOrder(prev => (prev === 'newest' ? 'oldest' : 'newest'))}
                style={styles.filter}
              >
                <Text style={styles.filterText}>
                  {sortOrder === 'newest'
                    ? `↓ ${t.moderation.sortNewest}`
                    : `↑ ${t.moderation.sortOldest}`}
                </Text>
              </Pressable>
            </ScrollView>
          </>
        )}

        {tab === 'listings' &&
          (foundListings.length === 0 ? (
            <Text style={styles.empty}>{emptyText('listings', t.messages.noResults)}</Text>
          ) : (
            foundListings.map(property => {
              const active = property.status === 'active'
              return (
                <View key={property.id} style={styles.card}>
                  <Link href={`/property/${property.id}`} asChild>
                    <Pressable style={styles.listingHead}>
                      {/* Главный снимок рядом с названием: по одному заголовку
                          объявление не узнать, а модератор проходит их подряд. */}
                      {property.images?.[0] ? (
                        <Image
                          source={{uri: property.images[0]}}
                          style={styles.thumb}
                          contentFit="cover"
                        />
                      ) : (
                        <View style={[styles.thumb, styles.thumbEmpty]} />
                      )}

                      <View style={styles.listingText}>
                        <Text style={styles.cardTitle} numberOfLines={2}>
                          {pickLocalized(property.title, language) || property.id}
                        </Text>
                        {/* Статус пишем как есть: в базе попадаются значения,
                            которых нет в типе, и подменять их «неизвестно» —
                            терять сведения. */}
                        <Text style={styles.meta}>
                          {property.status} · {property.listingTier} ·{' '}
                          {[property.city, property.type].filter(Boolean).join(' · ')}
                        </Text>
                        <Text style={styles.small}>#{property.id}</Text>
                      </View>
                    </Pressable>
                  </Link>

                  <View style={styles.actions}>
                    {/* Правка любого объявления — то же, что редактор модератора
                        на сайте: содержимое, статус, тариф и срок. */}
                    <Pressable
                      style={[styles.button, styles.accept]}
                      onPress={() =>
                        router.push({pathname: '/moderation/edit/[id]', params: {id: property.id}})
                      }
                    >
                      <Text style={styles.acceptText}>{t.dashboard.edit}</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.button, active ? styles.reject : styles.accept]}
                      disabled={busy === property.id}
                      onPress={() =>
                        void run(property.id, () => setPropertyActive(property.id, !active))
                      }
                    >
                      <Text style={active ? styles.rejectText : styles.acceptText}>
                        {active ? t.buttons.hide : t.buttons.show}
                      </Text>
                    </Pressable>
                    <Pressable
                      style={[styles.button, styles.danger]}
                      disabled={busy === property.id}
                      onPress={() =>
                        Alert.alert(t.buttons.delete, undefined, [
                          {
                            text: t.buttons.delete,
                            style: 'destructive',
                            onPress: () => void run(property.id, () => deleteProperty(property.id))
                          },
                          {text: t.buttons.cancel, style: 'cancel'}
                        ])
                      }
                    >
                      <Text style={styles.dangerText}>{t.buttons.delete}</Text>
                    </Pressable>
                  </View>
                </View>
              )
            })
          ))}

        {tab === 'bookings' &&
          (bookings.length === 0 ? (
            <Text style={styles.empty}>{emptyText('bookings', t.dashboard.bookingNoBookings)}</Text>
          ) : (
            bookings.map(booking => {
              const property = listingById.get(booking.propertyId)
              return (
              <View key={booking.id} style={styles.card}>
                {/* ⚠️ Нажатие ведёт на ОБЪЯВЛЕНИЕ, по которому подана заявка.
                    Решение владельца 2026-12-22: модератор разбирает чужие
                    брони, а по срокам и имени гостя понять, о каком доме речь,
                    нельзя — номер объявления в карточке даже не показывался.
                    Найти его приходилось поиском в соседнем разделе.

                    Название берём из уже загруженных объявлений. Объявления
                    может не быть вовсе — его удалили, а бронь осталась; тогда
                    показываем номер, как в «Моих бронях» кабинета. Ссылка
                    остаётся живой и в этом случае: экран объявления сам
                    скажет «не найдено», и это честный ответ на вопрос «куда
                    делся дом». */}
                <Link href={`/property/${booking.propertyId}`} asChild>
                  <Pressable>
                    <Text style={styles.cardTitle}>
                      {property
                        ? pickLocalized(property.title, language) || property.id
                        : `#${booking.propertyId}`}
                    </Text>
                    <Text style={styles.meta}>
                      {booking.checkInDate} → {booking.checkOutDate}
                    </Text>
                    <Text style={styles.meta}>
                      {booking.userName} · {booking.userPhone} · {booking.status}
                    </Text>
                    <Text style={styles.meta}>
                      {booking.nights} {t.booking.nights} · {booking.totalPrice} ₼
                    </Text>
                  </Pressable>
                </Link>

                <Pressable
                  style={[styles.buttonWide, styles.danger]}
                  disabled={busy === booking.id}
                  onPress={() =>
                    Alert.alert(t.buttons.delete, undefined, [
                      {
                        text: t.buttons.delete,
                        style: 'destructive',
                        onPress: () =>
                          void run(booking.id, () => deleteBookingAsModerator(booking.id))
                      },
                      {text: t.buttons.cancel, style: 'cancel'}
                    ])
                  }
                >
                  <Text style={styles.dangerText}>{t.buttons.delete}</Text>
                </Pressable>
              </View>
              )
            })
          ))}

        {tab === 'comments' &&
          (comments.length === 0 ? (
            <Text style={styles.empty}>{emptyText('comments', t.property.noComments)}</Text>
          ) : (
            comments.map(comment => (
              <View key={`${comment.propertyId}-${comment.id}`} style={styles.card}>
                <Text style={styles.cardTitle}>{comment.userName}</Text>
                <Text style={styles.meta}>{comment.text}</Text>
                <Text style={styles.small}>
                  {comment.propertyTitle} · {comment.createdAt?.slice(0, 10)}
                </Text>

                <Pressable
                  style={[styles.buttonWide, styles.danger]}
                  disabled={busy === comment.id}
                  onPress={() =>
                    void run(comment.id, () => deleteComment(comment.propertyId, comment.id))
                  }
                >
                  <Text style={styles.dangerText}>{t.buttons.delete}</Text>
                </Pressable>
              </View>
            ))
          ))}

        {tab === 'reports' &&
          (reports.length === 0 ? (
            <Text style={styles.empty}>{emptyText('reports', t.messages.noResults)}</Text>
          ) : (
            reports.map(report => (
              <View key={report.id} style={styles.card}>
                <Text style={styles.cardTitle}>{report.reason}</Text>
                <Text style={styles.meta}>{report.reportedByName}</Text>
                <Text style={styles.small}>
                  {report.status} · {report.createdAt?.slice(0, 10)}
                </Text>

                {report.status !== 'closed' ? (
                  <Pressable
                    style={[styles.buttonWide, styles.accept]}
                    disabled={busy === report.id}
                    onPress={() => void run(report.id, () => closeReport(report.id))}
                  >
                    <Text style={styles.acceptText}>{t.buttons.approve}</Text>
                  </Pressable>
                ) : null}
              </View>
            ))
          ))}

        {tab === 'revenue' && (
          <RevenueView months={revenue} failed={failed.has('revenue')} t={t} />
        )}

      </ScrollView>

      {sheets}
    </>
  )
}

const styles = StyleSheet.create({
  screen: {flex: 1, backgroundColor: colors.gray50},
  content: {padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.sm},
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.gray50
  },
  tabs: {gap: spacing.xs, paddingVertical: 2},
  tab: {
    paddingHorizontal: spacing.base,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray200
  },
  tabActive: {backgroundColor: colors.primary, borderColor: colors.primary},
  tabText: {fontSize: fontSize.sm, fontWeight: '600', color: colors.gray600},
  tabTextActive: {color: colors.white},
  empty: {fontSize: fontSize.sm, color: colors.neutral, paddingVertical: spacing.lg},
  card: {
    backgroundColor: colors.white,
    borderRadius: radius.base,
    padding: spacing.base,
    gap: spacing.xs,
    ...shadow.sm
  },
  cardTitle: {fontSize: fontSize.base, fontWeight: '700', color: colors.text},
  search: {
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.sm,
    backgroundColor: colors.white,
    paddingHorizontal: spacing.sm,
    paddingVertical: 10,
    fontSize: fontSize.sm,
    color: colors.text
  },
  listingHead: {flexDirection: 'row', gap: spacing.sm},
  listingText: {flex: 1, gap: 2},
  thumb: {width: 84, height: 63, borderRadius: radius.sm},
  thumbEmpty: {backgroundColor: colors.gray100},
  filters: {gap: spacing.xs, paddingVertical: 2},
  filter: {
    paddingHorizontal: spacing.base,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.gray200
  },
  filterActive: {backgroundColor: colors.gray700, borderColor: colors.gray700},
  filterText: {fontSize: fontSize.xs, color: colors.gray600, fontWeight: '600'},
  filterTextActive: {color: colors.white},
  meta: {fontSize: fontSize.sm, color: colors.gray600, lineHeight: 20},
  small: {fontSize: fontSize.xs, color: colors.gray400},
  actions: {flexDirection: 'row', gap: spacing.sm, paddingTop: spacing.xs},
  button: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    marginTop: spacing.xs
  },
  /**
   * Одиночная кнопка во весь ряд.
   *
   * ⚠️ Нарочно БЕЗ `flex: 1`. У `button` он есть, потому что там кнопки стоят
   * по две-три в ряд (`actions`) и делят его поровну. Но в СТОЛБЦЕ — в карточке
   * и в окне человека — `flex` управляет уже высотой, а не шириной: кнопка
   * получает нулевую основу и остаётся высотой в одни отступы. В окне, где ещё
   * и `alignItems: 'center'`, она вдобавок сжимается по ширине до своего текста
   * — и выглядит красным огрызком, по которому вроде бы нажимаешь, а он не
   * нажимается, потому что настоящая его площадь в несколько точек.
   *
   * Так владелец и нашёл это 2026-12-02: «не вижу кнопки Блок, просто какой-то
   * красный кружочек, нажимаю — ничего».
   */
  buttonWide: {
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.base,
    borderRadius: radius.sm,
    marginTop: spacing.xs
  },
  accept: {backgroundColor: colors.primary},
  acceptText: {color: colors.white, fontSize: fontSize.sm, fontWeight: '700'},
  reject: {backgroundColor: colors.gray100},
  rejectText: {color: colors.gray700, fontSize: fontSize.sm, fontWeight: '600'},
  danger: {backgroundColor: '#fdecea'},
  dangerText: {color: colors.error, fontSize: fontSize.sm, fontWeight: '600'},
  buttonOff: {opacity: 0.45},

  // ─────────────── Люди и блокировка ───────────────

  person: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.white,
    borderRadius: radius.base,
    padding: spacing.base,
    ...shadow.sm
  },
  personAvatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.gray100,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden'
  },
  personAvatarImage: {width: 42, height: 42},
  personInitial: {fontSize: fontSize.base, fontWeight: '700', color: colors.gray600},
  personText: {flex: 1, gap: 2},
  personNameRow: {flexDirection: 'row', alignItems: 'center', gap: spacing.xs},
  /**
   * Имени разрешено сжиматься, пометке — нет.
   *
   * ⚠️ По умолчанию в React Native дети НЕ сжимаются, и длинное имя забирало
   * всю ширину ряда: пометка «Заблокирован» оставалась без места и, поскольку
   * у неё `overflow: 'hidden'` и радиус 999, превращалась в круглый красный
   * огрызок. `numberOfLines` тут не спасает — он обрезает ТЕКСТ, когда место
   * уже отдано, а не делит место.
   */
  personName: {flexShrink: 1},
  // Янтарный, а не красный: это не нарушение, а незаконченная регистрация.
  // Красным помечен только заблокированный, и спутать их на одной строке
  // нельзя.
  unverifiedBadge: {
    flexShrink: 0,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: '#fef3c7',
    color: '#92400e',
    fontSize: fontSize.xs,
    fontWeight: '700',
    overflow: 'hidden'
  },
  // Проверка почты не доехала. Без тревожного цвета: это про нас, а не про
  // людей в списке.
  checkFailed: {
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.base,
    backgroundColor: colors.gray100,
    color: colors.neutral,
    fontSize: fontSize.xs
  },
  blockedBadge: {
    flexShrink: 0,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: '#fee2e2',
    color: '#b91c1c',
    fontSize: fontSize.xs,
    fontWeight: '700',
    overflow: 'hidden'
  },

  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg
  },
  sheet: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: colors.white,
    borderRadius: radius.lg,
    padding: spacing.lg,
    gap: spacing.xs,
    alignItems: 'center'
  },
  sheetAvatar: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: colors.gray100,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    marginBottom: spacing.xs
  },
  sheetAvatarImage: {width: 64, height: 64},
  sheetInitial: {fontSize: fontSize.xl, fontWeight: '700', color: colors.gray600},
  sheetName: {
    fontSize: fontSize.lg,
    fontWeight: '700',
    color: colors.text,
    textAlign: 'center'
  },

  // Объяснение последствий. Намеренно не мелкое и не серое: это единственное
  // место, где модератор читает, что произойдёт, до нажатия.
  hint: {
    fontSize: fontSize.sm,
    color: colors.gray600,
    lineHeight: 20,
    textAlign: 'center',
    paddingVertical: spacing.sm
  },
  reasonBox: {
    width: '100%',
    backgroundColor: '#fef2f2',
    borderRadius: radius.sm,
    padding: spacing.sm,
    gap: 2,
    marginTop: spacing.sm
  },
  reasonLabel: {fontSize: fontSize.xs, fontWeight: '700', color: '#7f1d1d'},
  reasonText: {fontSize: fontSize.sm, color: '#7f1d1d', lineHeight: 19},
  reasonInput: {
    width: '100%',
    minHeight: 84,
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.sm,
    padding: spacing.sm,
    fontSize: fontSize.sm,
    color: colors.text,
    textAlignVertical: 'top'
  }
})
