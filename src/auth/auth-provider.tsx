import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react'
import {AppState} from 'react-native'
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
  updateProfile,
  type User
} from '@react-native-firebase/auth'
import {doc, getDoc, setDoc} from '@react-native-firebase/firestore'

import {isPlaceholderAvatar} from '@birklik/core/utils/images'
import {auth, db} from '@/lib/firebase'
import {removePushToken} from '@/services/push-service'

/**
 * Вход в приложении.
 *
 * Устроен проще, чем на сайте, и намеренно. Там после входа клиент меняет
 * idToken на сессионную куку — она нужна серверному рендеру, чтобы страницы
 * под защитой знали пользователя ещё до отрисовки. Здесь сервера нет: SDK сам
 * хранит вход между запусками и обновляет токен, менять его не на что.
 *
 * Отсюда же исчезает целый класс граблей сайта: там кука и клиентский SDK
 * могли разойтись во мнении, кто вошёл, и страницы перекидывали друг на друга
 * по кругу. Двух источников истины здесь нет.
 */

export interface Profile {
  id: string
  name: string
  email: string
  phone: string
  avatar?: string
  /**
   * Блокировка модератором.
   *
   * ⚠️ Запрет держится НЕ на этом поле: его делают правила Firestore (по заявке
   * `blocked` в токене) и проверка на сервере в комментариях и оценках. Поле
   * нужно одной полосе в кабинете — чтобы человек прочитал причину, а не
   * решил, что приложение сломалось. Подправить его из приложения нельзя:
   * правила держат поля `blocked*` закрытыми даже владельцу профиля.
   */
  blocked?: boolean
  blockedReason?: string
}

interface AuthValue {
  user: User | null
  profile: Profile | null
  /** null пока неизвестно — первая проверка входа асинхронна. */
  loading: boolean
  emailVerified: boolean
  /**
   * Перечитывает учётку у Firebase и возвращает свежий признак подтверждения.
   *
   * Нужна потому, что `emailVerified` не приходит сам: человек подтверждает
   * почту в браузере, а приложение об этом никак не узнаёт — ни события, ни
   * обновления токена не происходит.
   */
  refreshUser: () => Promise<boolean>
  /** Право модератора живёт в заявке токена, а не в документе профиля. */
  isModerator: boolean
  signIn: (email: string, password: string) => Promise<void>
  signUp: (email: string, password: string, name: string, phone: string) => Promise<void>
  signOut: () => Promise<void>
  resetPassword: (email: string) => Promise<void>
  resendVerification: () => Promise<void>
  /** Правка своего профиля: имя и телефон. Почта не меняется — она и есть учётная запись. */
  updateProfile: (payload: {name: string; phone: string}) => Promise<void>
}

const AuthContext = createContext<AuthValue | null>(null)

export function AuthProvider({children}: {children: ReactNode}) {
  const [user, setUser] = useState<User | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)
  const [isModerator, setIsModerator] = useState(false)
  // ⚠️ Подтверждение почты держим ОТДЕЛЬНЫМ состоянием, а не читаем из
  // `user.emailVerified`.
  //
  // `reload()` обновляет объект учётки НА МЕСТЕ: поле внутри меняется, а ссылка
  // остаётся прежней. React такого не замечает, перерисовки нет — и приложение
  // считало человека неподтверждённым даже после успешной проверки. Ровно на
  // это и наткнулись: почту подтвердили, а приложение не подхватило.
  const [emailVerified, setEmailVerified] = useState(false)

  const refreshUser = useCallback(async () => {
    const current = auth.currentUser
    if (!current) return false
    try {
      await current.reload()

      // ⚠️ `reload()` обновляет ЗАПИСЬ учётки, но НЕ ТОКЕН. А заявка
      // `email_verified` живёт именно в токене, и правила Firestore с
      // 2026-12-22 читают её при создании брони и объявления. Без
      // принудительного обновления человек видел бы на экране «почта
      // подтверждена», а база отказывала бы ему ещё до часа — ровно до
      // следующего продления токена. Снаружи это выглядит как поломка.
      //
      // На сайте в ту же яму уже падали: там после подтверждения заново
      // выписывают сессионную куку свежим токеном, иначе кабинет отбрасывал
      // обратно на экран подтверждения по кругу. Разбор — в
      // `verify-email/components/email-verification-client.tsx`.
      if (current.emailVerified) {
        try {
          await current.getIdToken(true)
        } catch {
          // Не вышло обновить токен — подтверждение всё равно состоялось, и
          // врать про него нельзя. Заявка догонит при обычном продлении.
        }
      }

      setEmailVerified(current.emailVerified)
      return current.emailVerified
    } catch {
      // Нет сети — оставляем как есть, врать в обе стороны нельзя.
      return emailVerified
    }
  }, [emailVerified])

  // Проверяем при каждом возврате в приложение. Это и есть боевой случай:
  // человек уходит в почту, жмёт ссылку и возвращается — событий от Firebase
  // при этом не приходит, узнать можно только спросив.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active' && auth.currentUser && !auth.currentUser.emailVerified) {
        void refreshUser()
      }
    })
    return () => subscription.remove()
  }, [refreshUser])

  useEffect(() => {
    return onAuthStateChanged(auth, async current => {
      setUser(current)
      setEmailVerified(current?.emailVerified ?? false)

      if (!current) {
        setProfile(null)
        setIsModerator(false)
        setLoading(false)
        return
      }

      // Заявка приезжает в токене. Поле isModerator в документе профиля
      // существует, но им пользуется только серверная рассылка жалоб — правом
      // оно не является, и доверять ему нельзя.
      try {
        const token = await current.getIdTokenResult()
        setIsModerator(token.claims?.moderator === true)
      } catch {
        setIsModerator(false)
      }

      // Профиль лежит отдельным документом: имя и телефон в учётке Firebase не
      // хранятся. Правила пускают к нему только его владельца и модератора.
      try {
        const snapshot = await getDoc(doc(db, 'users', current.uid))
        const data = snapshot.data() ?? {}
        setProfile({
          id: current.uid,
          name: (data.name as string) || current.displayName || '',
          email: current.email ?? '',
          phone: (data.phone as string) || '',
          // ⚠️ Заглушка с ui-avatars.com считается ОТСУТСТВИЕМ аватара: в её
          // адресе ехало настоящее имя человека на чужой сервер. У всех, кто
          // зарегистрировался раньше, такой адрес остался в базе.
          avatar: isPlaceholderAvatar(data.avatar as string | undefined)
            ? undefined
            : (data.avatar as string | undefined),
          // ⚠️ Профиль собирается по полям, и всё неперечисленное здесь
          // теряется. Признак блокировки надо провести явно, иначе полоса с
          // причиной не покажется никогда.
          blocked: data.blocked === true,
          blockedReason: (data.blockedReason as string) || ''
        })
      } catch {
        // Документа может не быть, если регистрация оборвалась между созданием
        // учётки и записью профиля. Вход при этом действителен — показываем
        // то, что знаем из учётки, вместо того чтобы выкидывать человека.
        setProfile({
          id: current.uid,
          name: current.displayName || '',
          email: current.email ?? '',
          phone: ''
        })
      }

      setLoading(false)
    })
  }, [])

  const value = useMemo<AuthValue>(
    () => ({
      user,
      profile,
      loading,
      emailVerified,
      refreshUser,
      isModerator,

      signIn: async (email, password) => {
        await signInWithEmailAndPassword(auth, email.trim(), password)
      },

      signUp: async (email, password, name, phone) => {
        const credential = await createUserWithEmailAndPassword(auth, email.trim(), password)
        const displayName = name.trim()

        await updateProfile(credential.user, {displayName})
        await sendEmailVerification(credential.user)

        // Профиль пишет сам клиент — на сайте это делает сервер под
        // сервис-аккаунтом, здесь сервера нет. Правила такую запись разрешают:
        // идентификатор документа обязан совпадать с вошедшим, а признаки
        // модератора в теле запрещены.
        await setDoc(doc(db, 'users', credential.user.uid), {
          name: displayName,
          // Почту берём из учётки, а не из формы: там она уже приведена
          // Firebase к каноническому виду.
          email: credential.user.email ?? '',
          phone: phone.trim(),
          // Пусто — значит аватара нет, инициалы рисует сам экран.
          avatar: '',
          createdAt: new Date().toISOString()
        })
      },

      signOut: async () => {
        // Токен пушей снимается ДО выхода, иначе его уже не снять: правила
        // разрешают писать в профиль только самому владельцу, а после выхода
        // `request.auth` пуст. Оставленный токен означает, что уведомления
        // прежнего человека продолжат приходить на это устройство — и следующий
        // прочтёт чужое на заблокированном экране.
        //
        // Берём `auth.currentUser`, а не `user` из состояния: здесь важен тот,
        // кто вошёл на самом деле, а не то, что успел увидеть React.
        const current = auth.currentUser
        if (current) await removePushToken(current.uid)

        await firebaseSignOut(auth)
      },

      resetPassword: async email => {
        await sendPasswordResetEmail(auth, email.trim())
      },

      resendVerification: async () => {
        if (auth.currentUser) await sendEmailVerification(auth.currentUser)
      },

      updateProfile: async ({name, phone}) => {
        const current = auth.currentUser
        if (!current) throw new Error('not-authenticated')

        // merge, а не перезапись: в документе профиля лежит ещё аватар, а у
        // части людей — признак isModerator, которым пользуется серверная
        // рассылка жалоб. Перезапись стёрла бы и то и другое.
        await setDoc(doc(db, 'users', current.uid), {name, phone}, {merge: true})

        // Имя дублируется в саму учётку Firebase: оттуда его берут места, где
        // документа профиля под рукой нет.
        await updateProfile(current, {displayName: name})

        setProfile(previous =>
          previous ? {...previous, name, phone} : {id: current.uid, name, email: current.email ?? '', phone}
        )
      }
    }),
    [user, profile, loading, emailVerified, refreshUser, isModerator]
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext)
  if (!value) throw new Error('useAuth вызван вне AuthProvider')
  return value
}
