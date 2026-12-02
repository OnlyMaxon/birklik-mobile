/**
 * Свой звук уведомления на iOS: кладёт файлы ВНУТРЬ сборки.
 *
 * Зачем плагин. На iOS звук уведомления — это файл в самом приложении; посылка
 * с сервера может только назвать его по имени (`aps.sound`). Папки `ios/` в
 * репозитории нет: её создаёт `expo prebuild` на стороне EAS при каждой сборке,
 * поэтому положить файл руками, как это сделано для Android в
 * `android/app/src/main/res/raw/`, здесь нельзя — он исчез бы вместе с папкой.
 * Плагин выполняется внутри prebuild и добавляет файл в сам проект Xcode.
 *
 * ⚠️ Файл обязан попасть не просто в папку, а в фазу сборки Copy Bundle
 * Resources — иначе он не окажется в собранном приложении, и это НЕ ошибка
 * сборки: она пройдёт, а звука не будет. Поэтому `isBuildFile: true`.
 *
 * ⚠️ Имена файлов значимы и совпадают с идентификаторами каналов Android
 * (`booking`, `moderation`): сервер подставляет `<канал>.wav` для iOS и тот же
 * `channelId` для Android, то есть одно имя отвечает за обе платформы. Отсюда и
 * ограничение `res/raw` на строчные буквы и подчёркивание — оно тут главнее.
 *
 * ⚠️ Отдельного плагина для Android не делаем намеренно: `prebuild` для него у
 * нас не запускается вовсе (папка правится руками и живёт вне гита), и звуки там
 * уже лежат. Разбор — в `native-android/README.md`.
 */

const fs = require('fs')
const path = require('path')
const {withXcodeProject, IOSConfig} = require('@expo/config-plugins')

module.exports = function withIosNotificationSounds(config, {sounds} = {}) {
  if (!Array.isArray(sounds) || sounds.length === 0) {
    throw new Error(
      'with-ios-notification-sounds: не передан список `sounds`. Пустой список — ' +
        'это молчаливая сборка без звука, поэтому считаем его ошибкой настройки.'
    )
  }

  return withXcodeProject(config, (cfg) => {
    const {projectRoot, projectName} = cfg.modRequest
    if (!projectName) {
      throw new Error('with-ios-notification-sounds: prebuild не сообщил имя проекта iOS.')
    }

    // Папка с `AppDelegate`, то есть каталог самого приложения внутри `ios/`.
    const sourceRoot = IOSConfig.Paths.getSourceRoot(projectRoot)

    for (const relativePath of sounds) {
      const from = path.resolve(projectRoot, relativePath)
      if (!fs.existsSync(from)) {
        // Пропустить молча было бы худшим из решений: сборка прошла бы, имя
        // звука на сервере осталось, а файла в приложении нет.
        throw new Error(`with-ios-notification-sounds: файла нет — ${from}`)
      }

      const fileName = path.basename(relativePath)
      fs.copyFileSync(from, path.join(sourceRoot, fileName))

      const inProject = `${projectName}/${fileName}`
      if (!cfg.modResults.hasFile(inProject)) {
        cfg.modResults = IOSConfig.XcodeUtils.addResourceFileToGroup({
          filepath: inProject,
          groupName: projectName,
          project: cfg.modResults,
          isBuildFile: true,
        })
      }
    }

    return cfg
  })
}
