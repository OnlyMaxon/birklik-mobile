import {useCallback, useEffect, useState} from 'react'
import {AppState, Pressable, StyleSheet, Text, View} from 'react-native'
import {router, useFocusEffect} from 'expo-router'
// Набор иконок, а не react-native-svg: последний тянет нативный модуль и
// потребовал бы пересборки. Этот подгружает шрифт через expo-font, который
// в проекте уже есть, — обходится обычной установкой пакета.
import {Ionicons} from '@expo/vector-icons'

import {useAuth} from '@/auth/auth-provider'
import {getUnreadCount} from '@/services/notifications-service'
import {colors, fontSize} from '@/theme/theme'

// Как в шапке сайта: счётчик обновляется раз в полминуты. Чаще незачем —
// уведомления приходят редко, а каждый обход это запрос к Firestore.
const REFRESH_MS = 30_000

/**
 * Колокольчик с числом непрочитанных.
 *
 * Гостю не показывается вовсе: уведомления привязаны к учётной записи, и
 * пустой колокольчик у невошедшего только сбивает с толку.
 *
 * Счётчик пересчитывается ещё и при каждом возврате на экран: человек
 * заходит в список, читает всё и возвращается — значок обязан погаснуть
 * сразу, а не через полминуты.
 */
export function NotificationsButton() {
  const {user, loading} = useAuth()
  const [count, setCount] = useState(0)

  const refresh = useCallback(async () => {
    if (!user) {
      setCount(0)
      return
    }
    setCount(await getUnreadCount(user.uid))
  }, [user])

  /**
   * ⚠️ Опрос идёт ТОЛЬКО на переднем плане.
   *
   * Раньше таймер не смотрел на состояние приложения вовсе, и на Android опрос
   * продолжался в свёрнутом виде: запросы к Firestore за значком, который никто
   * не видит. Полагаться на то, что система заморозит таймер, нельзя — она
   * делает это не всегда и не сразу, и в этом проекте на такую надежду уже
   * наступали: загрузка снимков вставала посреди подачи именно потому, что
   * страховочный таймер то срабатывал, то нет. Состояние надо СПРАШИВАТЬ.
   * Разбор — в шапке `use-watermark`. Пункт 25 аудита 2026-12-24.
   *
   * Возврат на передний план пересчитывает сразу: иначе человек, вернувшийся
   * после часа в другом приложении, полминуты смотрел бы на старое число.
   */
  useEffect(() => {
    void refresh()
    if (!user) return

    let timer: ReturnType<typeof setInterval> | undefined

    const start = () => {
      if (timer) return
      timer = setInterval(() => void refresh(), REFRESH_MS)
    }
    const stop = () => {
      if (!timer) return
      clearInterval(timer)
      timer = undefined
    }

    if (AppState.currentState === 'active') start()

    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') {
        void refresh()
        start()
      } else {
        stop()
      }
    })

    return () => {
      stop()
      subscription.remove()
    }
  }, [user, refresh])

  useFocusEffect(
    useCallback(() => {
      void refresh()
    }, [refresh])
  )

  if (loading || !user) return null

  return (
    <Pressable
      onPress={() => router.push('/notifications')}
      style={styles.button}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel="Notifications"
    >
      <Ionicons name="notifications-outline" size={23} color={colors.gray700} />

      {count > 0 && (
        <View style={styles.badge}>
          {/* Больше девяти показываем как 9+: трёхзначное число не помещается
              в кружок и растягивает шапку. */}
          <Text style={styles.badgeText}>{count > 9 ? '9+' : count}</Text>
        </View>
      )}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  button: {
    padding: 4
  },
  badge: {
    position: 'absolute',
    top: -2,
    right: -2,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 3,
    borderRadius: 8,
    backgroundColor: colors.error,
    alignItems: 'center',
    justifyContent: 'center'
  },
  badgeText: {
    color: colors.white,
    fontSize: 10,
    fontWeight: '700',
    lineHeight: fontSize.xs
  }
})
