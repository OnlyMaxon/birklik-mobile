import {useState, type ReactNode} from 'react'
import {
  Image,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import * as ImagePicker from 'expo-image-picker'
import {Ionicons} from '@expo/vector-icons'

import {
  amenitiesList,
  cities,
  moreFilterOptions,
  nearFilterOptions,
  photoLimitForTier,
  propertyTypes
} from '@birklik/core/data'
import type {
  Amenity,
  ListingTier,
  LocationCategory,
  Property,
  PropertyType
} from '@birklik/core/types'

import {CityLocationPicker} from '@/components/city-location-picker'
import {FormField} from '@/components/form-field'
import {LocationPicker} from '@/components/location-picker'
import {PickerField} from '@/components/picker-field'
import {PrimaryButton} from '@/components/primary-button'
import {useLanguage} from '@/i18n/language-provider'
import type {PickedImage} from '@/services/listing-service'
import {colors, fontSize, radius, spacing} from '@/theme/theme'

export interface ListingFormValues {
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
  /** Метки места внутри города. По ним отбирает фильтр — см. CityLocationPicker. */
  locationTags: string[]
  locationCategory: LocationCategory
  amenities: Amenity[]
  /** «Доп. фильтры» и «Рядом» — по ним тоже отбирает сайт. */
  extraFeatures: string[]
  nearbyPlaces: string[]
  /** Уже загруженные снимки — их адреса. Порядок значим: первый идёт на карточку. */
  existingImages: string[]
  /** Только что выбранные с устройства. Загружаются при отправке. */
  newImages: PickedImage[]
  /**
   * Точка на карте. `null` — человек её не ставил и адрес не искал, значит
   * координаты, как и раньше, выясняет геокодер по адресу при отправке.
   */
  coordinates: {lat: number; lng: number} | null
  /** Поля модератора. Заполняются только в его режиме. */
  status?: string
  listingTier?: 'standard' | 'vip' | 'premium'
  expiresAt?: string
}

type Props = {
  /** Объявление для правки. Пусто — значит подача нового. */
  property?: Property
  /** Режим модератора добавляет статус, тариф и срок. */
  moderator?: boolean
  submitLabel: string
  saving: boolean
  error: string
  onSubmit: (values: ListingFormValues) => void
  /**
   * Блок над полями. Сейчас сюда подаётся выбор тарифа при подаче объявления.
   *
   * Сделано вставкой, а не полем формы: выбор тарифа требует связи с магазином —
   * цены приходят оттуда, — и тащить это в форму, общую с правкой и с
   * модераторкой, значило бы подключать магазин там, где он не нужен.
   */
  header?: ReactNode
  /**
   * Тариф, ВЫБРАННЫЙ в надстройке, но ещё не оплаченный. Нужен ровно для
   * одного — предела снимков.
   *
   * ⚠️ Без него предел брался из `property.listingTier`, а при подаче его нет
   * вовсе: тариф оставался `standard`. Человек выбирал Premium, читал прямо
   * под кнопкой «До 30 фото» из `pricing.features`, и упирался в двадцать.
   * Сайт в это же время давал тридцать (`use-listing-editor.ts`), потому что
   * там выбранный тариф лежит в самой записи редактора. Найдено владельцем
   * 2026-11-08 проверкой руками; типы молчали — предел считался из значения,
   * которое просто не менялось.
   */
  plannedTier?: ListingTier
}

const STATUSES = ['active', 'pending', 'inactive', 'draft']
const TIERS: Array<'standard' | 'vip' | 'premium'> = ['standard', 'vip', 'premium']

/**
 * Форма объявления — одна на три случая: подача, правка владельцем, правка
 * модератором.
 *
 * Держать три похожие формы нельзя: набор полей и проверки разошлись бы, и
 * объявление, поданное из одной, не прошло бы правку в другой. На сайте это
 * тоже одна форма (`listing-editor.tsx`) с разными правами.
 *
 * ⚠️ Чипов тарифа у владельца НЕТ: ступень даётся оплатой, а не выбором в форме.
 * Модератору они доступны — так на сайте выдают премиум после оплаты вне
 * Azericard. Но ВЫБРАННЫЙ при подаче тариф на форму всё же влияет — приходит
 * пропом `plannedTier` и поднимает предел снимков. Прежний текст здесь обещал,
 * что тариф формы не касается вовсе, и из-за этого предел считался по
 * неизменному `standard`.
 */
export function ListingForm({
  property,
  moderator,
  submitLabel,
  saving,
  error,
  onSubmit,
  header,
  plannedTier
}: Props) {
  const {t, language} = useLanguage()

  const [title, setTitle] = useState(property?.title?.az ?? '')
  const [description, setDescription] = useState(property?.description?.az ?? '')
  const [type, setType] = useState<PropertyType | ''>(property?.type ?? '')
  const [city, setCity] = useState(property?.city ?? '')
  const [locationTags, setLocationTags] = useState<string[]>(property?.locationTags ?? [])
  const [locationCategory, setLocationCategory] = useState<LocationCategory>(
    property?.locationCategory ?? 'rayon'
  )
  const [address, setAddress] = useState(property?.address?.az ?? '')
  const [price, setPrice] = useState(property ? String(property.price?.daily ?? '') : '')
  const [rooms, setRooms] = useState(property ? String(property.rooms ?? '') : '')
  const [area, setArea] = useState(property ? String(property.area ?? '') : '')
  const [minGuests, setMinGuests] = useState(property ? String(property.minGuests ?? '') : '')
  const [guests, setGuests] = useState(property ? String(property.maxGuests ?? '') : '')
  const [amenities, setAmenities] = useState<Amenity[]>(property?.amenities ?? [])
  const [extraFeatures, setExtraFeatures] = useState<string[]>(property?.extraFeatures ?? [])
  const [nearbyPlaces, setNearbyPlaces] = useState<string[]>(property?.nearbyPlaces ?? [])

  // У объявления в правке точка уже есть — показываем её, а не центр Баку.
  const [coordinates, setCoordinates] = useState<{lat: number; lng: number} | null>(
    property?.coordinates ?? null
  )

  const [existing, setExisting] = useState<string[]>(property?.images ?? [])
  const [picked, setPicked] = useState<PickedImage[]>([])

  const [status, setStatus] = useState<string>(property?.status ?? 'pending')
  const [tier, setTier] = useState<'standard' | 'vip' | 'premium'>(
    (property?.listingTier as 'standard' | 'vip' | 'premium') ?? 'standard'
  )
  const [expiresAt, setExpiresAt] = useState(
    (property?.premiumExpiresAt ?? property?.vipExpiresAt ?? '').slice(0, 10)
  )

  const [localError, setLocalError] = useState('')

  // ⚠️ `district` больше не вводится руками: он получается из ПЕРВОЙ метки
  // места, ровно как на сайте. Если меток нет — остаётся прежнее значение
  // объявления: у записей, заведённых до выбора места, там лежит свободный
  // текст, и затирать его при правке нельзя.
  //
  // Сайт в этом месте подставляет константу `'baku'`, никак не связанную с
  // объявлением. Здесь так не делаем — пустое честнее неверного.
  const district = locationTags[0] ?? property?.district ?? ''

  const total = existing.length + picked.length

  /**
   * Тариф, по которому считается предел снимков.
   *
   * ⚠️ `tier` — это состояние ФОРМЫ, и менять его может только модератор своими
   * чипами. При подаче объявления владельцем он навсегда остаётся `standard`:
   * выбор тарифа живёт в надстройке над формой (`add.tsx`), в другом состоянии.
   * Поэтому выбранное приходит отдельным пропом и имеет перевес. Иначе Premium
   * выбран, «До 30 фото» написано тут же под кнопкой, а предел двадцать.
   */
  const effectiveTier = plannedTier ?? tier

  /**
   * Сколько снимков разрешено — зависит от ВЫБРАННОГО тарифа.
   *
   * ⚠️ Раньше здесь стояло 15 на все тарифы, и лишние снимки отрезались молча
   * при загрузке. Человек платил за Premium, прикладывал тридцать и получал
   * пятнадцать, ничего об этом не узнав. Сайт в это же время обещал и принимал
   * 20 обычному и VIP, 30 — Premium. Теперь число общее, из пакета.
   */
  const maxImages = photoLimitForTier(effectiveTier)

  const pick = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (!permission.granted) {
      setLocalError(t.messages.error)
      return
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: maxImages - total,
      quality: 1
    })

    if (!result.canceled) {
      setPicked(current =>
        [
          ...current,
          ...result.assets.map(asset => ({
            uri: asset.uri,
            width: asset.width,
            height: asset.height
          }))
        ].slice(0, maxImages - existing.length)
      )
      setLocalError('')
    }
  }

  /**
   * Быстрое продление тарифа на N дней.
   *
   * ⚠️ Отсчёт от СЕГОДНЯ, а не от текущего окончания — так на сайте
   * (`handleRenewTier`). Разница видна на истёкшем тарифе: от старой даты
   * продление оставило бы его в прошлом.
   *
   * Заодно переводит объявление в активные: продлевают обычно как раз то, что
   * уже сняли с витрины по истечении срока.
   */
  const renew = (days: number) => {
    const until = new Date()
    until.setDate(until.getDate() + days)
    const month = String(until.getMonth() + 1).padStart(2, '0')
    const day = String(until.getDate()).padStart(2, '0')
    setExpiresAt(`${until.getFullYear()}-${month}-${day}`)
    setStatus('active')
  }

  // Границы вместимости подтягиваются друг за другом, а не ругаются. Ровно так
  // ведёт себя сайт: поставил минимум выше максимума — максимум поднялся следом.
  // Ошибкой это делать незачем, человек и так видит оба поля рядом.
  //
  // ⚠️ ПУСТОЕ значение границу не двигает, и это не придирка. На сайте здесь
  // выпадающие списки, пустыми они не бывают; тут поля ввода. Без проверки на
  // пустоту стирание максимума давало `Number('') === 0`, ноль оказывался ниже
  // минимума — и минимум стирался следом. Подача падала с «обязательное поле» на
  // минимуме, хотя человек правил максимум.
  //
  // Пределы при пустом соседе взяты у сайта: снизу 1, сверху 10.
  const changeMinGuests = (value: string) => {
    setMinGuests(value)
    if (value && Number(value) > Number(guests || 10)) setGuests(value)
  }
  const changeMaxGuests = (value: string) => {
    setGuests(value)
    if (value && Number(value) < Number(minGuests || 1)) setMinGuests(value)
  }

  /** Перестановка соседей. Первый снимок идёт на карточку, поэтому порядок важен. */
  const swap = <T,>(list: T[], from: number, to: number): T[] => {
    if (to < 0 || to >= list.length) return list
    const copy = [...list]
    ;[copy[from], copy[to]] = [copy[to], copy[from]]
    return copy
  }

  const submit = () => {
    setLocalError('')

    // ⚠️ Поле НАЗЫВАЕТСЯ. Раньше все эти проверки отдавали одно «Tələb olunur»
    // на семь полей сразу: человек видел «Требуется» и не знал, что именно.
    const missing = (label: string) =>
      setLocalError(t.listing.requiredField.replace('{field}', label))

    if (!title.trim()) return missing(t.form.title)
    if (!description.trim()) return missing(t.form.description)
    if (!type) return setLocalError(t.listing.selectType)
    if (!city) return setLocalError(t.listing.selectCity)
    if (!Number(price)) return setLocalError(t.listing.enterPrice)
    if (!Number(rooms)) return setLocalError(t.listing.enterRooms)

    // ⚠️⚠️ Вместимость и площадь спрашиваются ТОЛЬКО У НОВОГО объявления.
    //
    // На правке существующего их требовать НЕЛЬЗЯ, и это не послабление. Поля
    // `minGuests` в объявлениях попросту НЕ БЫЛО — его завели позже, а прежде
    // нижняя граница жёстко ставилась единицей. Форма подставляет
    // `String(property.minGuests ?? '')`, то есть у старого объявления получает
    // пустую строку, и сохранение отбивалось целиком: модератор не мог
    // сохранить НИЧЕГО, даже не трогая это поле. Ровно это и случилось на
    // сборке 1.0.18 — владелец менял тариф и получал «Tələb olunur».
    //
    // ⚠️ С площадью хуже: сайт пишет `area: Number(form.area) || 0`, то есть
    // НОЛЬ для него законен. Объявление, сохранённое на сайте без площади, в
    // приложении не правилось бы никогда.
    //
    // Недостающее дописывается при сохранении теми же запасными значениями, что
    // ставит сайт: `minGuests || 1`, `maxGuests || 2`, `area || 0`.
    if (!property) {
      if (!Number(area)) return missing(`${t.property.area}, ${t.property.sqm}`)
      if (!Number(guests)) return missing(t.form.maxGuests)
      if (!Number(minGuests)) return missing(t.form.minGuests)
    }
    if (total === 0) return setLocalError(t.listing.minPhotos)

    // ⚠️ Тариф можно понизить уже после того, как снимки набраны: выбрал
    // Premium, приложил тридцать, передумал и вернулся к обычному. Отрезать
    // лишнее молча нельзя — это ровно то, от чего уходим. Пусть человек сам
    // решит, какие снимки убрать.
    if (total > maxImages) {
      return setLocalError(
        effectiveTier === 'premium' ? t.listing.maxImagesPremium : t.listing.maxImagesStandard
      )
    }

    onSubmit({
      title: title.trim(),
      description: description.trim(),
      type,
      city,
      district,
      address: address.trim(),
      price: Number(price),
      rooms: Number(rooms),
      // Запасные значения — те же, что на сайте: у старого объявления этих
      // полей может не быть вовсе, а записать сюда ноль вместимости значило бы
      // сделать объявление небронируемым.
      area: Number(area) || 0,
      minGuests: Number(minGuests) || 1,
      maxGuests: Number(guests) || 2,
      locationTags,
      locationCategory,
      amenities,
      extraFeatures,
      nearbyPlaces,
      existingImages: existing,
      newImages: picked,
      coordinates,
      ...(moderator ? {status, listingTier: tier, expiresAt} : {})
    })
  }

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      // ⚠️ `padding` и на Android тоже. Раньше здесь стояло `undefined`, то есть
      // KeyboardAvoidingView на Android не делал НИЧЕГО, а поле держалось на
      // `windowSoftInputMode="adjustResize"`: система ужимала окно, и разметка
      // по центру сама уезжала вверх. С `edgeToEdgeEnabled=true` окно больше не
      // ужимается — приложение рисует под клавиатурой, и поле пароля уходило
      // под неё. RN 0.86 читает отступы клавиатуры на обеих платформах.
      behavior="padding"
    >
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {header}

        <FormField label={t.listing.createTitle} value={title} onChangeText={setTitle} />

        <View>
          <Text style={styles.label}>{t.property.description}</Text>
          <TextInput
            value={description}
            onChangeText={setDescription}
            style={styles.textarea}
            multiline
            maxLength={4000}
          />
        </View>

        <Chips
          label={t.listing.selectType}
          options={propertyTypes.map(value => ({
            value,
            label: t.propertyTypes?.[value as keyof typeof t.propertyTypes] ?? value
          }))}
          selected={type ? [type] : []}
          onToggle={value => setType(value as PropertyType)}
        />

        {/* Города списком с поиском: их около семидесяти, набором «пилюль» они
            занимали пол-экрана формы. */}
        <PickerField
          label={t.dashboard.city}
          placeholder={t.dashboard.selectCity}
          options={cities.map(option => ({value: option.value, label: option[language]}))}
          value={city}
          onChange={setCity}
        />

        {/* ⚠️ Здесь было поле свободного текста, и `locationTags` не писались
            вовсе — из-за этого объявления с телефона не попадали в отбор по
            району на сайте. Разбор — в city-location-picker.tsx. */}
        <CityLocationPicker
          city={city}
          locationTags={locationTags}
          onChange={(tags, category) => {
            setLocationTags(tags)
            setLocationCategory(category)
          }}
        />

        <FormField label={t.property.address} value={address} onChangeText={setAddress} />

        {/* Карта идёт сразу под адресом, как на сайте: кнопка ищет точку по
            написанному, касание карты — наоборот, уточняет адрес по точке.
            Стоит в общей форме, а не в подаче, поэтому есть и при правке, и у
            модератора.

            ⚠️ В запрос идут ТОЛЬКО адрес и город. `district` класть нельзя: с
            появлением выбора места он стал КЛЮЧОМ метки (`port_baku`, `28_may`),
            а не текстом. Геокодер таких слов не знает, не находит ничего и
            отдаёт центр Баку — карта показывает «поиск локации не удался».
            Сайт шлёт один адрес; город добавлен, чтобы сузить поиск. */}
        <LocationPicker
          value={coordinates}
          onChange={setCoordinates}
          // ⚠️⚠️ ТОЛЬКО АДРЕС. Город сюда приклеивать НЕЛЬЗЯ.
          //
          // Здесь стояло `[address, city].join(', ')`, и геокодер цеплялся за
          // ЗАВЕДЕНИЕ, в названии которого есть слово города. Замерено по
          // живому Nominatim 2026-12-29:
          //
          //   «Mərdəkan»        → посёлок Mərdəkan      40.4935, 50.1495
          //   «Mərdəkan, Baku»  → магазин Baku Electronics  40.4870, 50.1654
          //   «Qəbələ»          → город Qəbələ          40.9785, 47.8489
          //   «Qəbələ, Baku»    → ресторан «Qədim Qəbələ» в Баку  40.4204, 49.8002
          //
          // Последняя строка — ровно та беда, от которой предупреждает шапка
          // `geocode` в `listing-service`: объявление уезжало в Баку за 250 км,
          // ответ при этом успешный и правдоподобный. Приклеенный город её и
          // воскресил.
          //
          // Сайт ищет по одному адресу (`handleSearchLocation` в
          // `use-listing-editor`), официальное написание города подставляет
          // `resolveCityQuery` уже внутри геокодера. Расхождение нашёл владелец
          // на сборке 1.0.19: «на сайте сразу находит, в приложении нет».
          query={address}
          onAddressFound={setAddress}
        />

        <View style={styles.row}>
          <View style={styles.cell}>
            <FormField
              label={`${t.form.price}, ₼ / ${t.property.perNight}`}
              value={price}
              onChangeText={setPrice}
              keyboardType="numeric"
            />
          </View>
          <View style={styles.cell}>
            <FormField
              label={t.search.rooms}
              value={rooms}
              onChangeText={setRooms}
              keyboardType="numeric"
            />
          </View>
        </View>

        <FormField
          label={`${t.property.area}, ${t.property.sqm}`}
          value={area}
          onChangeText={setArea}
          keyboardType="numeric"
        />

        {/* Нижняя и верхняя границы вместимости стоят парой: они осмысленны
            только вместе, и на сайте они тоже рядом. Раньше спрашивалась одна
            верхняя, а нижняя жёстко ставилась единицей. */}
        <View style={styles.row}>
          <View style={styles.cell}>
            <FormField
              label={t.form.minGuests}
              value={minGuests}
              onChangeText={changeMinGuests}
              keyboardType="numeric"
            />
          </View>
          <View style={styles.cell}>
            <FormField
              label={t.form.maxGuests}
              value={guests}
              onChangeText={changeMaxGuests}
              keyboardType="numeric"
            />
          </View>
        </View>

        <Chips
          label={t.property.amenities}
          options={amenitiesList.map(value => ({
            value,
            label: t.amenities?.[value as keyof typeof t.amenities] ?? value
          }))}
          selected={amenities}
          onToggle={value =>
            setAmenities(current =>
              current.includes(value as Amenity)
                ? current.filter(item => item !== value)
                : [...current, value as Amenity]
            )
          }
        />

        {/* ⚠️ «Доп. фильтры» и «Рядом» — не украшение: по ним тоже отбирает
            сайт (`extraFeatures` и `nearbyPlaces` в filterProperties).
            Приложение их не спрашивало и не писало, и объявление с телефона в
            эти два отбора не попадало — ровно как было с районом. */}
        <Chips
          label={t.search.moreFilters}
          options={moreFilterOptions.map(option => ({
            value: option.key,
            label: t.amenities?.[option.key as keyof typeof t.amenities] ?? option.key
          }))}
          selected={extraFeatures}
          onToggle={value =>
            setExtraFeatures(current =>
              current.includes(value) ? current.filter(item => item !== value) : [...current, value]
            )
          }
        />

        <Chips
          label={t.search.near}
          options={nearFilterOptions.map(option => ({
            value: option.key,
            label: t.amenities?.[option.key as keyof typeof t.amenities] ?? option.key
          }))}
          selected={nearbyPlaces}
          onToggle={value =>
            setNearbyPlaces(current =>
              current.includes(value) ? current.filter(item => item !== value) : [...current, value]
            )
          }
        />

        <View>
          <Text style={styles.label}>
            {t.buttons.uploadPhotos} · {total}/{maxImages}
          </Text>
          {/* Порядок правится стрелками: первый снимок попадает на карточку в
              выдаче, и владельцы это замечают. На сайте так же — стрелками, а
              не перетаскиванием. */}
          <View style={styles.photos}>
            {existing.map((uri, index) => (
              <Photo
                key={`${uri}-${index}`}
                uri={uri}
                first={index === 0}
                onUp={() => setExisting(current => swap(current, index, index - 1))}
                onDown={() => setExisting(current => swap(current, index, index + 1))}
                onRemove={() => setExisting(current => current.filter((_, i) => i !== index))}
              />
            ))}

            {picked.map((image, index) => (
              <Photo
                key={`${image.uri}-${index}`}
                uri={image.uri}
                first={existing.length === 0 && index === 0}
                onUp={() => setPicked(current => swap(current, index, index - 1))}
                onDown={() => setPicked(current => swap(current, index, index + 1))}
                onRemove={() => setPicked(current => current.filter((_, i) => i !== index))}
              />
            ))}

            {total < maxImages ? (
              <Pressable style={styles.photoAdd} onPress={pick}>
                <Ionicons name="add" size={26} color={colors.gray400} />
              </Pressable>
            ) : null}
          </View>
        </View>

        {moderator ? (
          <View style={styles.moderatorBox}>
            <Chips
              label={t.dashboard.bookingStatus}
              options={STATUSES.map(value => ({value, label: value}))}
              selected={[status]}
              onToggle={setStatus}
            />

            <Chips
              label={t.dashboard.premiumStatus}
              // Имена ступеней берём по ключу тарифа напрямую. Приведение к
              // `keyof typeof t.pricing` было лишним и стало вредным: в
              // `pricing` появился `features` — не строка, а три списка, — и
              // подписью чипа мог оказаться объект.
              options={TIERS.map(value => ({value, label: t.pricing[value]}))}
              selected={[tier]}
              onToggle={value => setTier(value as 'standard' | 'vip' | 'premium')}
            />

            {/* Срок нужен только платному тарифу: у обычного его нет, и пустое
                поле рядом с ним сбивало бы с толку. */}
            {tier !== 'standard' ? (
              <>
                <FormField
                  label={t.dashboard.planExpires}
                  value={expiresAt}
                  onChangeText={setExpiresAt}
                  placeholder="2026-12-31"
                />

                {/* Быстрое продление — как на сайте: срок отсчитывается от
                    СЕГОДНЯ, а не от текущего окончания, и объявление сразу
                    становится активным. Так там выдают тариф после оплаты вне
                    Azericard, и продление истёкшего не оставляет его скрытым. */}
                <View style={styles.renewRow}>
                  {[14, 30].map(days => (
                    <Pressable key={days} style={styles.renew} onPress={() => renew(days)}>
                      <Text style={styles.renewText}>
                        +{days} {t.moderation.renewDays}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </>
            ) : null}
          </View>
        ) : null}

        {error || localError ? (
          <Text style={styles.error}>{error || localError}</Text>
        ) : null}

        <PrimaryButton title={submitLabel} onPress={submit} loading={saving} disabled={saving} />
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

function Photo({
  uri,
  first,
  onUp,
  onDown,
  onRemove
}: {
  uri: string
  first: boolean
  onUp: () => void
  onDown: () => void
  onRemove: () => void
}) {
  return (
    <View style={styles.photo}>
      <Image source={{uri}} style={styles.photoImage} />

      {first ? (
        <View style={styles.photoBadge}>
          <Ionicons name="star" size={10} color={colors.white} />
        </View>
      ) : null}

      <Pressable style={styles.photoRemove} onPress={onRemove} hitSlop={6}>
        <Ionicons name="close" size={14} color={colors.white} />
      </Pressable>

      <View style={styles.photoMove}>
        <Pressable onPress={onUp} hitSlop={6} style={styles.photoArrow}>
          <Ionicons name="chevron-back" size={14} color={colors.white} />
        </Pressable>
        <Pressable onPress={onDown} hitSlop={6} style={styles.photoArrow}>
          <Ionicons name="chevron-forward" size={14} color={colors.white} />
        </Pressable>
      </View>
    </View>
  )
}

function Chips({
  label,
  options,
  selected,
  onToggle
}: {
  label: string
  options: Array<{value: string; label: string}>
  selected: string[]
  onToggle: (value: string) => void
}) {
  return (
    <View>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.chips}>
        {options.map(option => {
          const active = selected.includes(option.value)
          return (
            <Pressable
              key={option.value}
              onPress={() => onToggle(option.value)}
              style={[styles.chip, active && styles.chipActive]}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{option.label}</Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: {flex: 1, backgroundColor: colors.white},
  content: {padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.base},
  label: {
    fontSize: fontSize.sm,
    fontWeight: '600',
    color: colors.gray700,
    marginBottom: spacing.xs
  },
  textarea: {
    borderWidth: 1,
    borderColor: colors.gray200,
    borderRadius: radius.sm,
    padding: spacing.sm,
    minHeight: 110,
    fontSize: fontSize.sm,
    color: colors.text,
    textAlignVertical: 'top'
  },
  row: {flexDirection: 'row', gap: spacing.sm},
  cell: {flex: 1},
  chips: {flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs},
  chip: {
    paddingHorizontal: spacing.base,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: colors.gray50,
    borderWidth: 1,
    borderColor: colors.gray200
  },
  chipActive: {backgroundColor: colors.primary, borderColor: colors.primary},
  chipText: {fontSize: fontSize.xs, color: colors.gray700},
  chipTextActive: {color: colors.white, fontWeight: '600'},
  photos: {flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm},
  photo: {width: 96, height: 96, borderRadius: radius.sm, overflow: 'hidden'},
  photoImage: {width: '100%', height: '100%'},
  photoBadge: {
    position: 'absolute',
    top: 4,
    left: 4,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center'
  },
  photoRemove: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center'
  },
  photoMove: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: 'rgba(0,0,0,0.45)'
  },
  photoArrow: {paddingHorizontal: 8, paddingVertical: 4},
  photoAdd: {
    width: 96,
    height: 96,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.gray300,
    alignItems: 'center',
    justifyContent: 'center'
  },
  renewRow: {flexDirection: 'row', gap: spacing.sm},
  renew: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.primary
  },
  renewText: {fontSize: fontSize.sm, color: colors.primary, fontWeight: '700'},
  moderatorBox: {
    gap: spacing.base,
    padding: spacing.base,
    borderRadius: radius.base,
    backgroundColor: colors.gray50,
    borderWidth: 1,
    borderColor: colors.gray200
  },
  error: {fontSize: fontSize.sm, color: colors.error}
})
